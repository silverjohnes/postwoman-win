'use strict';
// Secret variables: AES-256-GCM with a random data key. The data key itself is wrapped with the
// OS user-bound protector (Windows DPAPI via Electron safeStorage) and kept in userData/secret.key.
// Values in globals.json look like "pwenc:1:<iv>.<tag>.<ciphertext>" (base64) - file format unchanged.
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { execFile } = require('child_process');
const PREFIX = 'pwenc:1:';
const KDF = { N: 1 << 15, r: 8, p: 1 };
const kdf = (password, salt, o = KDF) => crypto.scryptSync(String(password), salt, 32, { N: o.N, r: o.r, p: o.p, maxmem: 128 * o.N * o.r * 2 });
// password protection: scrypt -> AES-256-GCM. Returns { salt, iv, tag, ct } (base64) / opens it (throws on a wrong password)
function sealWithPassword(buf, password) {
  const salt = crypto.randomBytes(16), iv = crypto.randomBytes(12), c = crypto.createCipheriv('aes-256-gcm', kdf(password, salt), iv);
  const ct = Buffer.concat([c.update(buf), c.final()]);
  return { kdf: 'scrypt', ...KDF, salt: salt.toString('base64'), iv: iv.toString('base64'), tag: c.getAuthTag().toString('base64'), ct: ct.toString('base64') };
}
function openWithPassword(o, password) {
  try {
    const d = crypto.createDecipheriv('aes-256-gcm', kdf(password, Buffer.from(o.salt, 'base64'), { N: o.N, r: o.r, p: o.p }), Buffer.from(o.iv, 'base64'), { authTagLength: 16 });
    d.setAuthTag(Buffer.from(o.tag, 'base64')); return Buffer.concat([d.update(Buffer.from(o.ct, 'base64')), d.final()]);
  } catch { const e = new Error('wrong password or damaged data'); e.code = 'BADPASS'; throw e; }
}
const PROT = 'LOCKP';   // header of a local key file protected with a password: LOCKP + JSON(sealWithPassword(key))

class Secrets {
  // account: key wrapped by the OS user protector (DPAPI via safeStorage), file secret.key
  // local:   key stored as a plain file in userData (secret.local.key); not tied to the OS account, never travels with the data folder
  constructor({ dir, account, mode, log }) { this.dir = dir; this.account = account; this.mode = mode || (() => 'account'); this.log = log || (() => {}); this.keys = {}; }
  _file(m) { return path.join(this.dir, m === 'local' ? 'secret.local.key' : 'secret.key'); }
  builtinAvailable() { try { return !!this.account.available(); } catch { return false; } }
  _fail(code, msg) { const e = new Error(msg); e.code = code; return e; }
  _loadKey(m = this.mode(), create = true) {
    if (this.keys[m]) return this.keys[m];
    const f = this._file(m); let key, raw = null;
    // read directly instead of "exists, then read" (no check-then-use race); a missing file means "no key yet"
    // nosemgrep -- reviewed: the key file lives in the app data folder chosen in Settings
    try { raw = fs.readFileSync(f); } catch (e) { if (e.code !== 'ENOENT') throw this._fail('DECRYPT', 'cannot read the key: ' + e.message); }
    if (raw) {
      if (m === 'local' && raw.slice(0, 5).toString() === PROT) throw this._fail('LOCKED', 'the local key is protected with a password');
      try { key = m === 'local' ? raw.slice(5) : this.account.unwrap(raw); } catch (e) { throw this._fail('DECRYPT', 'cannot read the key: ' + e.message); }
      if (!key || key.length !== 32) throw this._fail('DECRYPT', 'bad key file');
    } else {
      if (!create) throw this._fail('DECRYPT', 'no key');
      if (m === 'account' && !this.builtinAvailable()) throw this._fail('NOBUILTIN', 'built-in (account) encryption is unavailable');
      key = crypto.randomBytes(32); fs.mkdirSync(this.dir, { recursive: true });
      // nosemgrep -- reviewed: the key file lives in the app data folder chosen in Settings
      try { fs.writeFileSync(f, m === 'local' ? this._localFile(key) : this.account.wrap(key), { mode: 0o600, flag: 'wx' }); } catch (e) { throw this._fail(m === 'account' ? 'NOBUILTIN' : 'IO', e.message); }
      this.log('info', 'secrets', `created new data key (${m})`);
    }
    return (this.keys[m] = key);
  }
  _localFile(key, password = this._newPass) { return password ? Buffer.concat([Buffer.from(PROT), Buffer.from(JSON.stringify(sealWithPassword(key, password)))]) : Buffer.concat([Buffer.from('LOCAL'), key]); }
  // password protection of the local key (the data key itself and the encrypted values do not change)
  isProtected() { try { return fs.readFileSync(this._file('local')).slice(0, 5).toString() === PROT; } catch { return false; } }
  isLocked() { return this.mode() === 'local' && this.isProtected() && !this.keys.local; }
  unlock(password) {
    const raw = fs.readFileSync(this._file('local'));
    if (raw.slice(0, 5).toString() !== PROT) return true;
    const key = openWithPassword(JSON.parse(raw.slice(5).toString()), password); if (key.length !== 32) throw this._fail('DECRYPT', 'bad key file'); this.keys.local = key; return true;
  }
  lock() { if (this.isProtected()) delete this.keys.local; }
  // set (password) or remove (null) the password; the key must be unlocked
  setPassword(password) {
    const key = this._loadKey('local', false), f = this._file('local'), tmp = f + '.tmp';
    // nosemgrep -- reviewed: the key file lives in the app data folder chosen in Settings
    fs.writeFileSync(tmp, this._localFile(key, password || null), { mode: 0o600 });
    // nosemgrep -- reviewed: the key file lives in the app data folder chosen in Settings
    fs.renameSync(tmp, f);
  }
  // portable export of the secret variables: [{key, value}] encrypted with a password (works on any computer)
  exportSecrets(list, password) { return JSON.stringify({ format: 'postwoman-secrets', v: 1, ...sealWithPassword(Buffer.from(JSON.stringify(list.map(x => ({ key: x.key, value: x.value }))), 'utf8'), password) }, null, 2); }
  importSecrets(text, password) {
    let o; try { o = JSON.parse(text); } catch { throw this._fail('FORMAT', 'not a Postwoman secrets file'); }
    if (!o || o.format !== 'postwoman-secrets' || o.v !== 1) throw this._fail('FORMAT', 'not a Postwoman secrets file');
    const arr = JSON.parse(openWithPassword(o, password).toString('utf8')); if (!Array.isArray(arr)) throw this._fail('FORMAT', 'bad content'); return arr.filter(x => x && typeof x.key === 'string');
  }
  isEncrypted(v) { return typeof v === 'string' && v.startsWith(PREFIX); }
  encrypt(plain, m) {
    const key = this._loadKey(m), iv = crypto.randomBytes(12);
    const c = crypto.createCipheriv('aes-256-gcm', key, iv);
    const ct = Buffer.concat([c.update(String(plain), 'utf8'), c.final()]);
    return PREFIX + [iv, c.getAuthTag(), ct].map(b => b.toString('base64')).join('.');
  }
  decrypt(enc, m) {
    if (!this.isEncrypted(enc)) return enc;
    const key = this._loadKey(m, false);
    try {
      const [iv, tag, ct] = enc.slice(PREFIX.length).split('.').map(s => Buffer.from(s, 'base64'));
      if (tag.length !== 16) throw new Error('bad tag');
      const d = crypto.createDecipheriv('aes-256-gcm', key, iv, { authTagLength: 16 }); d.setAuthTag(tag);
      return Buffer.concat([d.update(ct), d.final()]).toString('utf8');
    } catch (e) { throw this._fail('DECRYPT', 'cannot decrypt (the key belongs to another account or computer)'); }
  }
  // re-encrypt every secret value from one mode to the other; returns { list, converted, failed }
  migrate(list, from, to, force, password) {
    this._newPass = to === 'local' && password ? password : null;
    try { return this._migrate(list, from, to, force); } finally { this._newPass = null; }
  }
  _migrate(list, from, to, force) {
    this._loadKey(to);                                   // throws NOBUILTIN early when the target is unavailable
    const out = [], res = { converted: 0, failed: 0 };
    for (const g of list) {
      if (!g.secret || !g.value) { out.push(g); continue; }
      try { const plain = this.isEncrypted(g.value) ? this.decrypt(g.value, from) : g.value; out.push({ ...g, value: this.encrypt(plain, to) }); res.converted++; }
      catch (e) { res.failed++; out.push(force ? { ...g, value: '' } : g); }
    }
    res.list = out; return res;
  }
  // nosemgrep -- reviewed: storage paths are chosen by the person in Settings (a desktop app that reads and writes the folder they pick)
  dropKey(m) { try { fs.unlinkSync(this._file(m)); } catch {} delete this.keys[m]; }
}

// Windows Hello / biometric / PIN prompt through WinRT UserConsentVerifier
function windowsHello(message) {
  return new Promise(resolve => {
    if (process.platform !== 'win32') return resolve({ ok: true, unavailable: true, reason: 'not-windows' });
    const msg = String(message || 'Postwoman').replace(/'/g, "''");
    const ps = `
$ErrorActionPreference='Stop'
Add-Type -AssemblyName System.Runtime.WindowsRuntime
$null=[Windows.Security.Credentials.UI.UserConsentVerifier,Windows.Security.Credentials.UI,ContentType=WindowsRuntime]
$as=([System.WindowsRuntimeSystemExtensions].GetMethods()|Where-Object{$_.Name -eq 'AsTask' -and $_.GetParameters().Count -eq 1 -and $_.GetParameters()[0].ParameterType.Name -eq 'IAsyncOperation\`1'})[0]
function Await($op,$t){$task=$as.MakeGenericMethod($t).Invoke($null,@($op));$task.Wait(-1)|Out-Null;$task.Result}
$a=Await ([Windows.Security.Credentials.UI.UserConsentVerifier]::CheckAvailabilityAsync()) ([Windows.Security.Credentials.UI.UserConsentVerifierAvailability])
if($a -ne 'Available'){Write-Output "UNAVAILABLE:$a";exit 0}
$r=Await ([Windows.Security.Credentials.UI.UserConsentVerifier]::RequestVerificationAsync('${msg}')) ([Windows.Security.Credentials.UI.UserConsentVerificationResult])
Write-Output "RESULT:$r"`;
    execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', ps], { timeout: 120000, windowsHide: false }, (err, out) => {
      const o = String(out || '').trim();
      if (err && !o) return resolve({ ok: false, error: err.message });
      if (o.startsWith('UNAVAILABLE')) return resolve({ ok: true, unavailable: true, reason: o.slice(12) });
      resolve({ ok: o === 'RESULT:Verified', result: o.slice(7) });
    });
  });
}
module.exports = { Secrets, windowsHello, PREFIX, sealWithPassword, openWithPassword };
