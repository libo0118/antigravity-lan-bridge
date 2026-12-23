/**
 * security.js —— Antigravity LAN Bridge 后端安全核心模块
 * 包含：
 *   - RFC 4648 Base32 编解码 & RFC 6238 TOTP（HMAC-SHA1，6 位，30s，±1 步，防重放）
 *   - Access Key 生命周期管理（SHA-256 + timingSafeEqual，0o600 落盘）
 *   - 可信代理识别、真实客户端 IP 提取、双前缀剥离与回源密钥校验
 *   - 文件预览/下载路径安全白名单（realpath 防逃逸、敏感文件/系统目录黑名单）
 *   - 滑动窗口速率限制器
 */
'use strict';

const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');

const BASE32_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
const BASE32_MAP = (() => {
  const m = Object.create(null);
  for (let i = 0; i < BASE32_ALPHABET.length; i++) m[BASE32_ALPHABET[i]] = i;
  return m;
})();

function safeEqualBuf(a, b) {
  if (!Buffer.isBuffer(a) || !Buffer.isBuffer(b) || a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

function safeEqualStr(a, b) {
  const ba = Buffer.from(String(a == null ? '' : a), 'utf8');
  const bb = Buffer.from(String(b == null ? '' : b), 'utf8');
  if (ba.length !== bb.length) return false;
  return crypto.timingSafeEqual(ba, bb);
}

function readJsonFile(file, fallback) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return fallback; }
}

function writeJsonFile(file, obj, mode = 0o600) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(obj, null, 2) + '\n', { encoding: 'utf8', mode });
  try { if (mode) fs.chmodSync(tmp, mode); } catch {}
  fs.renameSync(tmp, file);
}

function base32Encode(input) {
  const buf = Buffer.isBuffer(input) ? input : Buffer.from(input);
  let bits = 0;
  let value = 0;
  let out = '';
  for (let i = 0; i < buf.length; i++) {
    value = (value << 8) | buf[i];
    bits += 8;
    while (bits >= 5) {
      out += BASE32_ALPHABET[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) out += BASE32_ALPHABET[(value << (5 - bits)) & 31];
  return out;
}

function base32Decode(str) {
  const clean = String(str || '').toUpperCase().replace(/[\s=-]+/g, '');
  if (!clean) return Buffer.alloc(0);
  let bits = 0;
  let value = 0;
  const out = [];
  for (let i = 0; i < clean.length; i++) {
    const v = BASE32_MAP[clean[i]];
    if (v === undefined) throw new Error(`非法 Base32 字符: ${clean[i]}`);
    value = (value << 5) | v;
    bits += 5;
    if (bits >= 8) {
      out.push((value >>> (bits - 8)) & 0xff);
      bits -= 8;
    }
  }
  return Buffer.from(out);
}

// ─────────────────────────────── RFC 6238 TOTP ───────────────────────────────

function generateTotpSecret(bytes = 20) {
  return base32Encode(crypto.randomBytes(bytes));
}

function hotp(secretBase32, counter, digits = 6) {
  const key = base32Decode(secretBase32);
  if (!key.length) throw new Error('TOTP 密钥为空');
  const buf = Buffer.alloc(8);
  buf.writeBigUInt64BE(BigInt(counter), 0);
  const hmac = crypto.createHmac('sha1', key).update(buf).digest();
  const offset = hmac[hmac.length - 1] & 0x0f;
  const code = (
    ((hmac[offset] & 0x7f) << 24) |
    ((hmac[offset + 1] & 0xff) << 16) |
    ((hmac[offset + 2] & 0xff) << 8) |
    (hmac[offset + 3] & 0xff)
  ) % (10 ** digits);
  return String(code).padStart(digits, '0');
}

function totpAt(secretBase32, timeMs = Date.now(), stepSec = 30, digits = 6) {
  const step = Math.floor(timeMs / 1000 / stepSec);
  return { code: hotp(secretBase32, step, digits), step };
}

function verifyTotpCode(secretBase32, inputCode, opts = {}) {
  const window = Number.isInteger(opts.window) ? opts.window : 1;
  const stepSec = Number(opts.stepSec) || 30;
  const digits = Number(opts.digits) || 6;
  const now = Number(opts.now) || Date.now();
  const lastUsedStep = opts.lastUsedStep == null ? null : Number(opts.lastUsedStep);
  const clean = String(inputCode == null ? '' : inputCode).replace(/[\s-]+/g, '');
  if (!new RegExp(`^\\d{${digits}}$`).test(clean)) return { ok: false, reason: 'format' };
  let key;
  try { key = base32Decode(secretBase32); } catch { return { ok: false, reason: 'secret' }; }
  if (!key.length) return { ok: false, reason: 'secret' };

  const curStep = Math.floor(now / 1000 / stepSec);
  let matchedStep = null;
  for (let delta = -window; delta <= window; delta++) {
    const step = curStep + delta;
    if (step < 0) continue;
    const expected = hotp(secretBase32, step, digits);
    if (safeEqualStr(expected, clean) && matchedStep === null) matchedStep = step;
  }
  if (matchedStep === null) return { ok: false, reason: 'mismatch' };
  if (lastUsedStep !== null && Number.isFinite(lastUsedStep) && matchedStep <= lastUsedStep) {
    return { ok: false, reason: 'replay', step: matchedStep };
  }
  return { ok: true, step: matchedStep };
}

function otpauthUri(issuer, account, secret, opts = {}) {
  const iss = String(issuer || 'Antigravity Bridge');
  const acc = String(account || 'user');
  const digits = Number(opts.digits) || 6;
  const period = Number(opts.period) || 30;
  const label = `${encodeURIComponent(iss)}:${encodeURIComponent(acc)}`;
  return `otpauth://totp/${label}?secret=${encodeURIComponent(secret)}&issuer=${encodeURIComponent(iss)}&algorithm=SHA1&digits=${digits}&period=${period}`;
}

function totpFile(dataDir) { return path.join(dataDir, 'totp.json'); }

function loadTotp(dataDir) {
  const raw = readJsonFile(totpFile(dataDir), null) || {};
  return {
    enabled: Boolean(raw.enabled && raw.secret),
    secret: typeof raw.secret === 'string' ? raw.secret : '',
    pendingSecret: typeof raw.pendingSecret === 'string' && raw.pendingSecret ? raw.pendingSecret : null,
    issuer: typeof raw.issuer === 'string' && raw.issuer ? raw.issuer : 'Antigravity Bridge',
    enabledAt: raw.enabledAt || null,
    lastUsedStep: raw.lastUsedStep == null ? null : Number(raw.lastUsedStep),
  };
}

function saveTotp(dataDir, state) {
  writeJsonFile(totpFile(dataDir), state, 0o600);
  return state;
}

function ensurePendingTotp(dataDir, account, issuer = 'Antigravity Bridge') {
  const st = loadTotp(dataDir);
  if (!st.enabled && !st.pendingSecret) {
    st.pendingSecret = generateTotpSecret(20);
    st.issuer = issuer || st.issuer || 'Antigravity Bridge';
    saveTotp(dataDir, st);
  }
  const pending = st.enabled ? null : st.pendingSecret;
  return {
    enabled: st.enabled,
    issuer: st.issuer || issuer || 'Antigravity Bridge',
    account: account || 'admin',
    pendingSecret: pending,
    otpauthUri: pending ? otpauthUri(st.issuer || issuer, account || 'admin', pending) : '',
    enabledAt: st.enabledAt || null,
  };
}

function resetTotp(dataDir, account, issuer = 'Antigravity Bridge') {
  const pending = generateTotpSecret(20);
  const iss = issuer || 'Antigravity Bridge';
  const st = {
    enabled: false,
    secret: '',
    pendingSecret: pending,
    issuer: iss,
    enabledAt: null,
    lastUsedStep: null,
  };
  saveTotp(dataDir, st);
  return {
    enabled: false,
    issuer: iss,
    account: account || 'admin',
    pendingSecret: pending,
    otpauthUri: otpauthUri(iss, account || 'admin', pending),
    enabledAt: null,
  };
}

function enableTotp(dataDir, code) {
  const st = loadTotp(dataDir);
  if (!st.pendingSecret) return { ok: false, message: '尚无待启用的 TOTP 密钥，请先生成或重置二维码' };
  const vr = verifyTotpCode(st.pendingSecret, code, { window: 1 });
  if (!vr.ok) return { ok: false, message: '6 位动态验证码不正确，请确认手机时间与密钥后重试' };
  const nowIso = new Date().toISOString();
  saveTotp(dataDir, {
    enabled: true,
    secret: st.pendingSecret,
    pendingSecret: null,
    issuer: st.issuer || 'Antigravity Bridge',
    enabledAt: nowIso,
    lastUsedStep: vr.step,
  });
  return { ok: true, enabled: true, enabledAt: nowIso };
}

function disableTotp(dataDir) {
  saveTotp(dataDir, {
    enabled: false,
    secret: '',
    pendingSecret: null,
    issuer: 'Antigravity Bridge',
    enabledAt: null,
    lastUsedStep: null,
  });
  return { ok: true, enabled: false };
}

function verifyActiveTotp(dataDir, code) {
  const st = loadTotp(dataDir);
  if (!st.enabled || !st.secret) return { ok: false, reason: 'disabled' };
  const vr = verifyTotpCode(st.secret, code, { window: 1, lastUsedStep: st.lastUsedStep });
  if (!vr.ok) return vr;
  st.lastUsedStep = vr.step;
  saveTotp(dataDir, st);
  return { ok: true, step: vr.step };
}

// ─────────────────────────────── Access Key 管理 ───────────────────────────────

const KEY_CACHE = new Map(); // file -> { sig, byId }

function keysFile(dataDir) { return path.join(dataDir, 'keys.json'); }

function loadKeysStore(dataDir) {
  const raw = readJsonFile(keysFile(dataDir), null);
  if (Array.isArray(raw)) return { version: 1, keys: raw };
  if (raw && Array.isArray(raw.keys)) return { version: Number(raw.version) || 1, keys: raw.keys };
  return { version: 1, keys: [] };
}

function saveKeysStore(dataDir, store) {
  const f = keysFile(dataDir);
  writeJsonFile(f, { version: 1, keys: Array.isArray(store.keys) ? store.keys : [] }, 0o600);
  KEY_CACHE.delete(f);
}

function isRecordActive(rec, now = Date.now()) {
  if (!rec || rec.revokedAt) return false;
  if (rec.expiresAt) {
    const exp = Date.parse(rec.expiresAt);
    if (Number.isFinite(exp) && exp <= now) return false;
  }
  return true;
}

function sanitizeKey(rec, now = Date.now()) {
  return {
    id: rec.id,
    label: rec.label || '未命名密钥',
    prefix: rec.prefix || '',
    role: rec.role === 'readonly' ? 'readonly' : 'full',
    requireTotp: Boolean(rec.requireTotp),
    createdAt: rec.createdAt || null,
    expiresAt: rec.expiresAt || null,
    lastUsedAt: rec.lastUsedAt || null,
    lastIp: rec.lastIp || null,
    revokedAt: rec.revokedAt || null,
    active: isRecordActive(rec, now),
  };
}

function createKey(dataDir, opts = {}) {
  const now = Date.now();
  const label = String(opts.label || '').trim().slice(0, 80) || '未命名密钥';
  const role = opts.role === 'readonly' ? 'readonly' : 'full';
  const days = Math.max(0, Number(opts.days) || 0);
  const requireTotp = Boolean(opts.requireTotp);
  const raw = 'agy_k_' + crypto.randomBytes(32).toString('base64url');
  const hash = crypto.createHash('sha256').update(raw, 'utf8').digest('hex');
  const rec = {
    id: 'key_' + crypto.randomBytes(6).toString('hex'),
    label,
    prefix: raw.slice(0, 14) + '…',
    hash,
    role,
    requireTotp,
    createdAt: new Date(now).toISOString(),
    expiresAt: days > 0 ? new Date(now + days * 86400000).toISOString() : null,
    lastUsedAt: null,
    lastIp: null,
    revokedAt: null,
  };
  const store = loadKeysStore(dataDir);
  store.keys.unshift(rec);
  saveKeysStore(dataDir, store);
  return { key: raw, record: sanitizeKey(rec, now) };
}

function listKeys(dataDir) {
  const now = Date.now();
  return loadKeysStore(dataDir).keys.map(r => sanitizeKey(r, now));
}

function verifyKey(dataDir, rawKey, opts = {}) {
  const s = String(rawKey == null ? '' : rawKey).trim();
  if (!s.startsWith('agy_k_') || s.length < 24) return { ok: false, reason: 'invalid' };
  const gotBuf = crypto.createHash('sha256').update(s, 'utf8').digest();
  const store = loadKeysStore(dataDir);
  let matched = null;
  for (const rec of store.keys) {
    if (!rec || typeof rec.hash !== 'string' || !/^[0-9a-f]{64}$/i.test(rec.hash)) continue;
    const wantBuf = Buffer.from(rec.hash, 'hex');
    if (safeEqualBuf(wantBuf, gotBuf) && !matched) matched = rec;
  }
  if (!matched) return { ok: false, reason: 'invalid' };
  const now = Date.now();
  if (matched.revokedAt) return { ok: false, reason: 'revoked', record: sanitizeKey(matched, now) };
  if (matched.expiresAt) {
    const exp = Date.parse(matched.expiresAt);
    if (Number.isFinite(exp) && exp <= now) return { ok: false, reason: 'expired', record: sanitizeKey(matched, now) };
  }
  if (opts.touch) {
    matched.lastUsedAt = new Date(now).toISOString();
    if (opts.ip) matched.lastIp = String(opts.ip);
    saveKeysStore(dataDir, store);
  }
  return { ok: true, record: sanitizeKey(matched, now) };
}

function touchKeyUsage(dataDir, id, ip) {
  if (!id) return false;
  const store = loadKeysStore(dataDir);
  const rec = store.keys.find(k => k && k.id === id);
  if (!rec) return false;
  rec.lastUsedAt = new Date().toISOString();
  if (ip) rec.lastIp = String(ip);
  saveKeysStore(dataDir, store);
  return true;
}

function isKeyActive(dataDir, keyId) {
  if (!keyId) return false;
  const f = keysFile(dataDir);
  let sig = '';
  try {
    const st = fs.statSync(f);
    sig = `${st.mtimeMs}:${st.size}`;
  } catch {
    KEY_CACHE.delete(f);
    return false;
  }
  let cached = KEY_CACHE.get(f);
  if (!cached || cached.sig !== sig) {
    const byId = new Map();
    for (const rec of loadKeysStore(dataDir).keys) {
      if (rec && rec.id) byId.set(rec.id, rec);
    }
    cached = { sig, byId };
    KEY_CACHE.set(f, cached);
  }
  const rec = cached.byId.get(keyId);
  return isRecordActive(rec, Date.now());
}

function revokeKey(dataDir, id) {
  const target = String(id || '').trim();
  if (!target) return { ok: false, message: '缺少密钥 ID' };
  const store = loadKeysStore(dataDir);
  const rec = store.keys.find(k => k && k.id === target);
  if (!rec) return { ok: false, message: '未找到指定密钥' };
  if (!rec.revokedAt) {
    rec.revokedAt = new Date().toISOString();
    saveKeysStore(dataDir, store);
  }
  return { ok: true, record: sanitizeKey(rec, Date.now()) };
}

// ──────────────────────── 可信代理 / 真实 IP / 前缀剥离 ────────────────────────

const net = require('net');

function normalizeIp(ip) {
  let raw = String(ip == null ? '' : ip).trim();
  if (!raw) return '';
  if (raw.startsWith('[')) {
    const end = raw.indexOf(']');
    if (end > 0) raw = raw.slice(1, end);
  } else if (/^\d{1,3}(?:\.\d{1,3}){3}:\d+$/.test(raw)) {
    raw = raw.slice(0, raw.lastIndexOf(':'));
  }
  if (raw === '::1') return '127.0.0.1';
  if (/^::ffff:/i.test(raw)) return raw.slice(7);
  return raw;
}

function ipToBigInt(ip) {
  if (!ip || ip.includes(':')) return null;
  const parts = ip.split('.');
  if (parts.length !== 4) return null;
  let acc = 0n;
  for (const p of parts) {
    const n = Number(p);
    if (!Number.isInteger(n) || n < 0 || n > 255) return null;
    acc = (acc << 8n) + BigInt(n);
  }
  return acc;
}

function inCidr(ip, cidr) {
  const norm = normalizeIp(ip);
  const [netAddr, bitsStr] = String(cidr || '').trim().split('/');
  if (!bitsStr) return norm === normalizeIp(netAddr);
  const bits = Number(bitsStr);
  if (!Number.isInteger(bits) || bits < 0 || bits > 32) return false;
  const a = ipToBigInt(norm);
  const b = ipToBigInt(normalizeIp(netAddr));
  if (a === null || b === null) return false;
  if (bits === 0) return true;
  const shift = BigInt(32 - bits);
  return (a >> shift) === (b >> shift);
}

function isTrustedProxy(socketIp, cfg) {
  const norm = normalizeIp(socketIp);
  if (!norm) return false;
  const list = (cfg && cfg.security && Array.isArray(cfg.security.trustedProxies)) ? cfg.security.trustedProxies : [];
  return list.some(entry => inCidr(norm, entry));
}

function stripPrefix(pathname, cfg, req, isTrusted) {
  const p = String(pathname || '/');
  const rawBase = cfg && cfg.basePath ? String(cfg.basePath).trim() : '/';
  const base = rawBase === '/' ? '' : '/' + rawBase.replace(/^\/+|\/+$/g, '');
  if (base && (p === base || p.startsWith(base + '/'))) {
    return { prefix: base, route: p.slice(base.length) || '/', needsTrailingSlash: p === base, matchedInUrl: true };
  }
  if (!base) {
    const mounts = (cfg && Array.isArray(cfg.mountPrefixes)) ? cfg.mountPrefixes : ['/agy'];
    for (const rawMp of mounts) {
      const mp = '/' + String(rawMp || '').trim().replace(/^\/+|\/+$/g, '');
      if (mp === '/') continue;
      if (p === mp || p.startsWith(mp + '/')) {
        return { prefix: mp, route: p.slice(mp.length) || '/', needsTrailingSlash: p === mp, matchedInUrl: true };
      }
    }
  }
  if (isTrusted && req && req.headers && req.headers['x-forwarded-prefix']) {
    const xfp = String(req.headers['x-forwarded-prefix']).split(',')[0].trim().replace(/\/+$/, '');
    if (/^(\/[a-zA-Z0-9._-]+)+$/.test(xfp)) {
      return { prefix: xfp, route: p || '/', needsTrailingSlash: false, matchedInUrl: false };
    }
  }
  return { prefix: '', route: p || '/', needsTrailingSlash: false, matchedInUrl: false };
}

const PROXY_HEADER_NAMES = [
  'eo-connecting-ip', 'cf-connecting-ip', 'x-real-ip', 'x-forwarded-for',
  'x-forwarded-proto', 'x-forwarded-host', 'x-forwarded-prefix', 'x-bridge-origin-secret',
];

function firstValidHeaderIp(req) {
  const h = (req && req.headers) || {};
  const candidates = [
    h['eo-connecting-ip'],
    h['cf-connecting-ip'],
    h['x-real-ip'],
    h['x-forwarded-for'] ? String(h['x-forwarded-for']).split(',')[0] : '',
  ];
  for (const raw of candidates) {
    if (!raw) continue;
    const norm = normalizeIp(String(raw).split(',')[0].trim());
    if (norm && net.isIP(norm)) return norm;
  }
  return '';
}

function extractRequestContext(req, cfg) {
  const socketIp = normalizeIp((req && req.socket && req.socket.remoteAddress) || '');
  const trusted = isTrustedProxy(socketIp, cfg);
  const h = (req && req.headers) || {};
  const hasProxyHdr = trusted && PROXY_HEADER_NAMES.some(k => h[k] !== undefined && String(h[k]).trim() !== '');
  const isProxied = Boolean(trusted && hasProxyHdr);
  const clientIp = isProxied ? (firstValidHeaderIp(req) || socketIp) : socketIp;
  const xfProto = isProxied ? String(h['x-forwarded-proto'] || '').split(',')[0].trim().toLowerCase() : '';
  const isHttps = isProxied ? (xfProto === 'https') : Boolean(req && req.socket && req.socket.encrypted);

  let pathname = '/';
  try { pathname = new URL((req && req.url) || '/', 'http://localhost').pathname; } catch { pathname = '/'; }
  const sp = stripPrefix(pathname, cfg, req, trusted);
  return {
    socketIp,
    clientIp,
    isTrustedProxy: trusted,
    isProxied,
    isHttps,
    prefix: sp.prefix,
    route: sp.route,
    needsTrailingSlash: sp.needsTrailingSlash,
    matchedInUrl: sp.matchedInUrl,
  };
}

function verifyOriginSecret(req, cfg, ctx) {
  const c = ctx || extractRequestContext(req, cfg);
  if (!c.isProxied) return true;
  const sc = (cfg && cfg.security) || {};
  if (!sc.requireOriginSecret || !sc.originSecret) return true;
  const got = String((req && req.headers && req.headers['x-bridge-origin-secret']) || '');
  return safeEqualStr(got, String(sc.originSecret));
}

// ────────────────────────── 文件路径安全白名单 ──────────────────────────

const IS_WIN = process.platform === 'win32';

function normCmpPath(p) {
  let s = path.resolve(String(p || ''));
  if (IS_WIN) s = s.replace(/\//g, '\\').toLowerCase();
  if (s.length > 3 || (!IS_WIN && s.length > 1)) s = s.replace(/[\\/]+$/, '');
  return s;
}

function isUnderDir(targetNorm, dirNorm) {
  if (!targetNorm || !dirNorm) return false;
  if (targetNorm === dirNorm) return true;
  const sep = IS_WIN ? '\\' : '/';
  const prefix = dirNorm.endsWith(sep) ? dirNorm : dirNorm + sep;
  return targetNorm.startsWith(prefix);
}

function resolveRealPath(targetPath) {
  const abs = path.resolve(String(targetPath || ''));
  try { return fs.realpathSync(abs); } catch {}
  const tail = [];
  let cur = abs;
  while (true) {
    const parent = path.dirname(cur);
    if (parent === cur) return abs;
    tail.unshift(path.basename(cur));
    cur = parent;
    try {
      const realParent = fs.realpathSync(cur);
      return path.join(realParent, ...tail);
    } catch {}
  }
}

function isDriveOrFsRoot(norm) {
  if (!norm) return true;
  if (IS_WIN) return /^[a-z]:\\?$/.test(norm);
  return norm === '/';
}

const BLOCKED_SEGMENTS = new Set(['.ssh', '.gnupg', '.aws', '.kube', '.docker']);

function blockedSystemDirs() {
  const home = os.homedir();
  const list = IS_WIN
    ? [
        process.env.SystemRoot || 'C:\\Windows',
        process.env.WINDIR || 'C:\\Windows',
        process.env.ProgramData || 'C:\\ProgramData',
        process.env.ProgramFiles || 'C:\\Program Files',
        process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)',
        'C:\\$Recycle.Bin',
        'C:\\System Volume Information',
        path.join(home, 'AppData', 'Roaming', 'Microsoft', 'Protect'),
        path.join(home, 'AppData', 'Roaming', 'Microsoft', 'Credentials'),
      ]
    : ['/etc', '/proc', '/sys', '/dev', '/root', '/boot'];
  list.push(
    path.join(home, '.ssh'),
    path.join(home, '.gnupg'),
    path.join(home, '.aws'),
    path.join(home, '.kube'),
    path.join(home, '.gemini', 'antigravity', 'daemon'),
  );
  return list.filter(Boolean).map(p => normCmpPath(resolveRealPath(p)));
}

function userCommonDirs(home) {
  const dirs = [
    path.join(home, 'Downloads'),
    path.join(home, 'Desktop'),
    path.join(home, 'Documents'),
  ];
  if (!IS_WIN) {
    dirs.push(
      path.join(home, '下载'),
      path.join(home, '桌面'),
      path.join(home, '文档'),
    );
    try {
      const xdgFile = path.join(home, '.config', 'user-dirs.dirs');
      if (fs.existsSync(xdgFile)) {
        const homeNorm = normCmpPath(resolveRealPath(home));
        const text = fs.readFileSync(xdgFile, 'utf8');
        for (const line of text.split(/\r?\n/)) {
          const m = /^\s*XDG_(DOWNLOAD|DESKTOP|DOCUMENTS)_DIR\s*=\s*"?([^"\r\n]+)"?\s*$/.exec(line);
          if (!m) continue;
          let dir = m[2].trim();
          if (dir === '$HOME') continue;
          if (dir.startsWith('$HOME/')) dir = path.join(home, dir.slice(6));
          if (!path.isAbsolute(dir)) continue;
          const dirNorm = normCmpPath(resolveRealPath(dir));
          if (dirNorm && dirNorm !== homeNorm && !isDriveOrFsRoot(dirNorm)) dirs.push(dir);
        }
      }
    } catch {}
  }
  return dirs;
}

function isBlockedSensitivePath(absPath, cfg, extraRoots) {
  const raw = String(absPath || '').trim();
  if (!raw || raw.includes('\0')) return true;
  if (/^\\\\/.test(raw) || /^\/\//.test(raw)) return true;

  const opts = (!Array.isArray(extraRoots) && extraRoots && typeof extraRoots === 'object') ? extraRoots : {};
  const dataDir = opts.dataDir || (cfg && cfg._dataDir) || process.env.AGY_BRIDGE_DATA || process.env.PLUGIN_DATA || path.join(__dirname, '..', 'data');

  const realTarget = resolveRealPath(raw);
  const targetNorm = normCmpPath(realTarget);
  if (!targetNorm || isDriveOrFsRoot(targetNorm)) return true;

  // DATA 目录仅允许 media/ 和 uploads/
  const dataNorm = normCmpPath(resolveRealPath(dataDir));
  const mediaNorm = normCmpPath(resolveRealPath(path.join(dataDir, 'media')));
  const uploadsNorm = normCmpPath(resolveRealPath(path.join(dataDir, 'uploads')));
  if (isUnderDir(targetNorm, dataNorm)) {
    return !(isUnderDir(targetNorm, mediaNorm) || isUnderDir(targetNorm, uploadsNorm));
  }

  const segs = targetNorm.split(/[\\/]+/).filter(Boolean);
  for (const seg of segs) {
    if (BLOCKED_SEGMENTS.has(seg.toLowerCase())) return true;
  }
  for (const blocked of blockedSystemDirs()) {
    if (isUnderDir(targetNorm, blocked)) return true;
  }
  return false;
}

function isSafeTempMediaSource(absPath, cfg, extraRoots) {
  if (isBlockedSensitivePath(absPath, cfg, extraRoots)) return false;
  const targetNorm = normCmpPath(resolveRealPath(String(absPath || '').trim()));
  const tmpRoots = [os.tmpdir()];
  if (!IS_WIN) tmpRoots.push('/tmp', '/var/tmp');
  const norms = tmpRoots
    .filter(Boolean)
    .map(r => normCmpPath(resolveRealPath(r)))
    .filter(rn => rn && !isDriveOrFsRoot(rn));
  return norms.some(rootNorm => isUnderDir(targetNorm, rootNorm));
}

function isSafeServePath(absPath, cfg, extraRoots) {
  const raw = String(absPath || '').trim();
  if (!raw || raw.includes('\0')) return false;
  if (/^\\\\/.test(raw) || /^\/\//.test(raw)) return false;

  const opts = (!Array.isArray(extraRoots) && extraRoots && typeof extraRoots === 'object') ? extraRoots : {};
  const extraList = Array.isArray(extraRoots) ? extraRoots : (Array.isArray(opts.roots) ? opts.roots : []);
  const dataDir = opts.dataDir || (cfg && cfg._dataDir) || process.env.AGY_BRIDGE_DATA || process.env.PLUGIN_DATA || path.join(__dirname, '..', 'data');

  const realTarget = resolveRealPath(raw);
  const targetNorm = normCmpPath(realTarget);
  if (!targetNorm || isDriveOrFsRoot(targetNorm)) return false;

  // 1) DATA 目录严格隔离：仅允许 media/ 和 uploads/，严禁 auth/keys/totp/sessions/lockout/config/audit/client 等
  const dataNorm = normCmpPath(resolveRealPath(dataDir));
  const mediaNorm = normCmpPath(resolveRealPath(path.join(dataDir, 'media')));
  const uploadsNorm = normCmpPath(resolveRealPath(path.join(dataDir, 'uploads')));
  if (isUnderDir(targetNorm, dataNorm)) {
    return isUnderDir(targetNorm, mediaNorm) || isUnderDir(targetNorm, uploadsNorm);
  }

  // 2) 敏感目录片段与系统目录黑名单
  const segs = targetNorm.split(/[\\/]+/).filter(Boolean);
  for (const seg of segs) {
    if (BLOCKED_SEGMENTS.has(seg.toLowerCase())) return false;
  }
  for (const blocked of blockedSystemDirs()) {
    if (isUnderDir(targetNorm, blocked)) return false;
  }

  // 3) 白名单根目录：项目/会话工作区 + antigravity 根目录 + 常用用户下载/桌面/文档目录 + 配置 allowedRoots
  const home = os.homedir();
  const implicitRoots = [
    path.join(home, '.gemini', 'antigravity'),
    ...userCommonDirs(home),
    ...extraList,
  ];
  const cfgRoots = (cfg && cfg.security && Array.isArray(cfg.security.allowedRoots)) ? cfg.security.allowedRoots : [];
  const allowedNorms = [];
  for (const r of implicitRoots) {
    if (!r || typeof r !== 'string') continue;
    const rn = normCmpPath(resolveRealPath(r));
    if (rn && !isDriveOrFsRoot(rn)) allowedNorms.push(rn);
  }
  for (const r of cfgRoots) {
    if (!r || typeof r !== 'string') continue;
    const rn = normCmpPath(resolveRealPath(r));
    if (rn) allowedNorms.push(rn);
  }
  return allowedNorms.some(rootNorm => isUnderDir(targetNorm, rootNorm));
}

// ─────────────────────────────── 滑动窗口限流器 ───────────────────────────────

function createRateLimiter(maxPerWindow = 30, windowMs = 60000) {
  const max = Math.max(1, Number(maxPerWindow) || 30);
  const win = Math.max(1000, Number(windowMs) || 60000);
  const buckets = new Map();

  function sweep(now) {
    if (buckets.size <= 500) return;
    for (const [k, arr] of buckets.entries()) {
      const kept = arr.filter(t => now - t < win);
      if (kept.length) buckets.set(k, kept);
      else buckets.delete(k);
    }
  }

  function check(key) {
    const now = Date.now();
    const k = String(key || '_');
    const prev = buckets.get(k) || [];
    const arr = prev.filter(t => now - t < win);
    if (arr.length >= max) {
      buckets.set(k, arr);
      return { allowed: false, remaining: 0, resetAt: arr[0] + win };
    }
    arr.push(now);
    buckets.set(k, arr);
    sweep(now);
    return { allowed: true, remaining: Math.max(0, max - arr.length), resetAt: arr[0] + win };
  }

  return {
    check,
    allow: key => check(key).allowed,
    reset: key => { if (key === undefined) buckets.clear(); else buckets.delete(String(key)); },
  };
}

module.exports = {
  safeEqualBuf,
  safeEqualStr,
  base32Encode,
  base32Decode,
  generateTotpSecret,
  hotp,
  totpAt,
  verifyTotpCode,
  otpauthUri,
  loadTotp,
  saveTotp,
  ensurePendingTotp,
  resetTotp,
  enableTotp,
  disableTotp,
  verifyActiveTotp,
  createKey,
  listKeys,
  verifyKey,
  touchKeyUsage,
  isKeyActive,
  revokeKey,
  normalizeIp,
  inCidr,
  isTrustedProxy,
  stripPrefix,
  extractRequestContext,
  verifyOriginSecret,
  resolveRealPath,
  isSafeServePath,
  isBlockedSensitivePath,
  isSafeTempMediaSource,
  createRateLimiter,
};
