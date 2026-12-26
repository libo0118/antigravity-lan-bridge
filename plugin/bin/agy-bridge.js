#!/usr/bin/env node
/**
 * agy-bridge —— 复用 Codey 远程前端（remote.js / remote.css），把本机 Antigravity
 * 语言服务（language_server.exe，Codeium/Jetski 私有 RPC）包成 Codey 的 /remote/* 契约。
 *
 * 子命令：
 *   serve    起 HTTP+WS 桥（插件 sidecar 调用的就是它）
 *   passwd   改账号密码（也可 --user/--password 非交互）
 *   config   看/改配置（config get|set key value）
 *   key      Access Key 管理（key create|list|revoke）
 *   totp     TOTP 二次验证管理（totp status|setup|enable|disable）
 *   sessions 会话管理（sessions clear|list）
 *   status   打印 runtime.json + 语言服务发现结果
 *   mcp      stdio MCP 服务器（给 Antigravity agent 用的工具面）
 */
'use strict';

const http = require('http');
const https = require('https');
const net = require('net');
const fs = require('fs');
const dsh = require('./dsh-sessions.js');
const { createTimelineV2 } = require('./timeline-v2.js');
const swarmBoard = require('./swarm-board');
const sec = require('./security.js');
const { createPowertoolsBridge } = require('./powertools-bridge.js');
const { createAgyUpdater } = require('./agy-updater.js');
const { createAgyAccountManager } = require('./agy-accounts.js');
const { createQueuedMessageStore } = require('./queued-messages.js');
const path = require('path');
const crypto = require('crypto');
const os = require('os');
const zlib = require('zlib');
const { execFile } = require('child_process');

const APP = 'agy-bridge';
const VERSION = '0.1.0';

// 与 `agy models` 实测输出一致；默认选一个可用的 Gemini 4
// 基础模型 × 思维档位：前端拿 base id + effort，发送时再拼成完整 id（gemini-4-carbon + high → gemini-4-carbon-high）
const MODEL_BASES = [
  { id: 'gemini-4-neon', label: 'Gemini Neon', efforts: ['low', 'medium', 'high', 'xhigh'], defaultEffort: 'medium' },
  { id: 'gemini-helium', label: 'Gemini Helium', efforts: ['low', 'medium', 'high', 'xhigh'], defaultEffort: 'high' },
  { id: 'gemini-4-carbon', label: 'Gemini 4 Carbon', efforts: ['low', 'medium', 'high'], defaultEffort: 'medium' },
  { id: 'gemini-4-hydrogen', label: 'Gemini 4 Hydrogen', efforts: ['low', 'medium', 'high', 'xhigh'], defaultEffort: 'medium' },
  { id: 'gemini-4-argon', label: 'Gemini 4 Argon', efforts: ['low', 'medium', 'high'], defaultEffort: 'medium' },
  { id: 'gemini-3.8-flash', label: 'Gemini 3.8 Flash', efforts: ['low', 'medium', 'high'], defaultEffort: 'medium' },
  { id: 'claude-opus-5-5', label: 'Claude Opus 5.5', efforts: ['low', 'medium', 'high'], defaultEffort: 'medium' },
  { id: 'claude-sonnet-5-5', label: 'Claude Sonnet 5.5', efforts: ['low', 'medium', 'high'], defaultEffort: 'medium' },
  { id: 'gemini-pro-orchestrator', label: 'Gemini Pro Orchestrator', efforts: [], defaultEffort: '' },
  { id: 'gpt-oss-120b', label: 'GPT-OSS 120B', efforts: ['medium'], defaultEffort: 'medium' },
];
const EFFORT_SUFFIX = /-(none|minimal|low|medium|high|xhigh|max|ultra)$/;
// Orchestrator 只有三个变体（Carbon/Argon/Neon → M667/M681/M537），协议上没有第二维。
// 桌面上「Orchestrator → Gemini 4 Carbon High」其实是“切到该族的具体模型”：
// 实测 planModel=M427 + modelName=gemini-pro-orchestrator 时 Antigravity 会把 planner 改写成 gemini-4-carbon-high。
// 所以给每个 Orchestrator 变体挂上所属族的档位：不选档位 = 真正的 orchestrator 路由；选了档位 = 落到该族具体模型。
const ORCH_FAMILY_OF = {
  'gemini-pro-orchestrator': 'gemini-4-carbon',
  'gemini-pro-orchestrator-neon': 'gemini-4-neon',
  'gemini-pro-orchestrator-argon': 'gemini-4-argon',
};
// 反向：族 → Orchestrator 变体（桌面在「计划-执行」模式下显示成 Orchestrator(Carbon/Neon/Argon)）
const ORCH_BY_FAMILY = {
  'gemini-4-carbon': 'gemini-pro-orchestrator',
  'gemini-4-neon': 'gemini-pro-orchestrator-neon',
  'gemini-4-argon': 'gemini-pro-orchestrator-argon',
};
const AGY_MODELS = MODEL_BASES.flatMap(m => (m.efforts.length ? m.efforts.map(e => `${m.id}-${e}`) : [m.id]));
const AGY_DEFAULT_MODEL = 'gemini-helium-high';

// Antigravity「本地权限」4 档 → 底层枚举（取自它自己前端的 RC 预设表）
const PERMISSION_PRESETS = {
  'read-only': { label: '请求人工审查', preset: 'AGENT_PERMISSION_PRESET_REQUEST_REVIEW', auto: 'CASCADE_COMMANDS_AUTO_EXECUTION_OFF', sandbox: false, allowAll: false },
  auto: { label: '默认', preset: 'AGENT_PERMISSION_PRESET_DEFAULT', auto: 'CASCADE_COMMANDS_AUTO_EXECUTION_PROCEED_IN_SANDBOX', sandbox: true, allowAll: false },
  'auto-decide': { label: '自动', preset: 'AGENT_PERMISSION_PRESET_AUTO', auto: 'CASCADE_COMMANDS_AUTO_EXECUTION_AUTO', sandbox: true, allowAll: false },
  'full-access': { label: '极速模式', preset: 'AGENT_PERMISSION_PRESET_TURBO', auto: 'CASCADE_COMMANDS_AUTO_EXECUTION_EAGER', sandbox: false, allowAll: true },
};
const PRESET_TO_MODE = {
  AGENT_PERMISSION_PRESET_REQUEST_REVIEW: 'read-only',
  AGENT_PERMISSION_PRESET_DEFAULT: 'auto',
  AGENT_PERMISSION_PRESET_AUTO: 'auto-decide',
  AGENT_PERMISSION_PRESET_VETTED: 'auto-decide',
  AGENT_PERMISSION_PRESET_TURBO: 'full-access',
};

let HOST_PERM_CACHE = { file: '', mtimeMs: -1, mode: null };

function readHostDefaultPermissionMode(configFile) {
  const f = configFile || path.join(os.homedir(), '.gemini', 'config', 'config.json');
  let mtimeMs = 0;
  try { mtimeMs = fs.statSync(f).mtimeMs; } catch { return null; }
  if (HOST_PERM_CACHE.file === f && HOST_PERM_CACHE.mtimeMs === mtimeMs) {
    return HOST_PERM_CACHE.mode;
  }
  let mode = null;
  try {
    const raw = JSON.parse(fs.readFileSync(f, 'utf8'));
    const us = (raw && raw.userSettings && typeof raw.userSettings === 'object') ? raw.userSettings : {};
    const byPreset = PRESET_TO_MODE[us.permissionPreset || ''] || null;
    const byPolicy = us.autoExecutionPolicy === 'CASCADE_COMMANDS_AUTO_EXECUTION_EAGER' ? 'full-access'
      : us.autoExecutionPolicy === 'CASCADE_COMMANDS_AUTO_EXECUTION_OFF' ? 'read-only'
      : us.autoExecutionPolicy === 'CASCADE_COMMANDS_AUTO_EXECUTION_AUTO' ? 'auto-decide'
      : us.autoExecutionPolicy === 'CASCADE_COMMANDS_AUTO_EXECUTION_PROCEED_IN_SANDBOX' ? 'auto'
      : null;
    mode = byPreset || byPolicy || null;
  } catch { mode = null; }
  HOST_PERM_CACHE = { file: f, mtimeMs, mode };
  return mode;
}

async function syncConversationPermissionPreset(cfg, cascadeId, mode) {
  if (!cascadeId || cascadeId === '_default') return false;
  const p = PERMISSION_PRESETS[mode];
  if (!p || !p.preset) return false;
  try {
    await lsRpc(cfg, 'UpdateConversationAnnotations', {
      cascadeId,
      annotations: { permissionPreset: p.preset },
      mergeAnnotations: true,
    });
    invalidateTrajCache();
    return true;
  } catch {
    return false;
  }
}

// ─────────────────────────────── 配置 ───────────────────────────────

const DEFAULTS = {
  host: '0.0.0.0',
  port: 18888,
  portScan: [18888, 18899],
  basePath: '/',
  mountPrefixes: ['/agy'],
  auth: {
    enabled: true,
    sessionDays: 7,
    lockAfterFailures: 5,
    lockMinutes: 15,
    iterations: 600000,
  },
  security: {
    trustedProxies: ['127.0.0.1'],
    publicKeyOnly: false,
    requireOriginSecret: false,
    originSecret: '',
    publicUrl: '',
    publicSessionHours: 24,
  },
  allowCidrs: ['192.168.0.0/16', '10.0.0.0/8', '172.16.0.0/12', '127.0.0.1/32'],
  denyCidrs: ['169.254.0.0/16'],
  languageServer: { httpsPort: 0, httpPort: 0, protocol: 'https', csrfToken: '', version: '' },
  ui: { title: 'Antigravity 远程', theme: 'dark', defaultThreadListLimit: 50 },
};

function parseArgv(argv) {
  const out = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith('--')) {
      const k = a.slice(2);
      const next = argv[i + 1];
      if (next === undefined || next.startsWith('--')) out[k] = true;
      else { out[k] = next; i++; }
    } else out._.push(a);
  }
  return out;
}

const ARGS = parseArgv(process.argv.slice(2));
const CMD = ARGS._[0] || 'serve';

function dataDir() {
  return path.resolve(
    ARGS.data || process.env.AGY_BRIDGE_DATA || process.env.PLUGIN_DATA || path.join(__dirname, '..', 'data')
  );
}

let DATA = dataDir();
fs.mkdirSync(DATA, { recursive: true });
const powertoolsBridge = createPowertoolsBridge({ pluginDataDir: DATA });

const P = {
  config: () => path.join(DATA, 'config.json'),
  auth: () => path.join(DATA, 'auth.json'),
  sessions: () => path.join(DATA, 'sessions.json'),
  runtime: () => path.join(DATA, 'runtime.json'),
  audit: () => path.join(DATA, 'audit.log'),
  pair: () => path.join(DATA, 'pair.txt'),
  models: () => path.join(DATA, 'models.json'),
  prefs: () => path.join(DATA, 'prefs.json'),
  lockout: () => path.join(DATA, 'lockout.json'),
  clientLog: () => path.join(DATA, 'client.log'),
  files: () => path.join(DATA, 'files.json'),
  sidecarLog: () => path.join(DATA, 'sidecar.log'),
  keys: () => path.join(DATA, 'keys.json'),
  totp: () => path.join(DATA, 'totp.json'),
};

function readJSON(file, fallback) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return fallback; }
}
function writeJSON(file, obj, mode) {
  const tmp = file + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(obj, null, 2) + '\n', 'utf8');
  try { if (mode) fs.chmodSync(tmp, mode); } catch {}
  fs.renameSync(tmp, file);
}
function deepMerge(base, over) {
  if (Array.isArray(base) || Array.isArray(over)) return over === undefined ? base : over;
  if (base && over && typeof base === 'object' && typeof over === 'object') {
    const out = { ...base };
    for (const k of Object.keys(over)) out[k] = deepMerge(base[k], over[k]);
    return out;
  }
  return over === undefined ? base : over;
}

function loadConfig() {
  const fromFile = readJSON(P.config(), {});
  let cfg = deepMerge(DEFAULTS, fromFile);
  if (process.env.AGY_BRIDGE_HOST) cfg.host = process.env.AGY_BRIDGE_HOST;
  if (process.env.AGY_BRIDGE_PORT) cfg.port = Number(process.env.AGY_BRIDGE_PORT);
  if (ARGS.port) cfg.port = Number(ARGS.port);
  if (ARGS.host) cfg.host = ARGS.host;
  if (process.env.AGY_BRIDGE_ALLOW_CIDRS)
    cfg.allowCidrs = process.env.AGY_BRIDGE_ALLOW_CIDRS.split(',').map(s => s.trim()).filter(Boolean);
  if (!fs.existsSync(P.config())) writeJSON(P.config(), cfg);
  Object.defineProperty(cfg, '_dataDir', { value: DATA, enumerable: false, configurable: true });
  return cfg;
}

// ─────────────────────────────── 账号密码 ───────────────────────────────

const B32 = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789'; // 去 0O1Il
function randomPassword(len = 24) {
  const b = crypto.randomBytes(len);
  let s = '';
  for (let i = 0; i < len; i++) s += B32[b[i] % B32.length];
  return s;
}
function pbkdf2(password, salt, iterations) {
  return crypto.pbkdf2Sync(password, salt, iterations, 32, 'sha256');
}

function createAuth({ username, password, iterations }) {
  const salt = crypto.randomBytes(16);
  const it = iterations || DEFAULTS.auth.iterations;
  return {
    version: 1,
    username,
    algo: 'pbkdf2-sha256',
    iterations: it,
    salt: salt.toString('base64'),
    hash: pbkdf2(password, salt, it).toString('base64'),
    createdAt: new Date().toISOString(),
    rotatedAt: null,
  };
}

function verifyAuth(auth, username, password) {
  if (!auth || !username || !password) return false;
  if (username !== auth.username) {
    // 等时：照样跑一次 pbkdf2，避免用时长判别用户名
    pbkdf2(password, Buffer.from(auth.salt, 'base64'), auth.iterations);
    return false;
  }
  const want = Buffer.from(auth.hash, 'base64');
  const got = pbkdf2(password, Buffer.from(auth.salt, 'base64'), auth.iterations);
  return want.length === got.length && crypto.timingSafeEqual(want, got);
}

function ensureAuth(cfg) {
  let auth = readJSON(P.auth(), null);
  if (auth) return auth;
  const username = process.env.AGY_BRIDGE_INITIAL_USER || ARGS.user || cfg.auth.defaultUsername || 'admin';
  let password = process.env.AGY_BRIDGE_INITIAL_PASSWORD || ARGS.password || null;
  const seeded = Boolean(password);
  if (!password) password = randomPassword(24);
  auth = createAuth({ username, password, iterations: cfg.auth.iterations });
  writeJSON(P.auth(), auth, 0o600);
  const url = `http://<PC-IP>:${cfg.port}/`;
  fs.writeFileSync(
    P.pair(),
    `反重力远程\n地址: ${url}\n账号: ${username}\n密码: ${password}\n（首次登录成功后本文件自动删除）\n`,
    { encoding: 'utf8', mode: 0o600 }
  );
  if (seeded) log(`已按初始账号 ${username} 建立凭据（密码来自首次启动的 env/参数，已写入 auth.json 的 pbkdf2 哈希）`);
  else log(`已生成账号 ${username}，密码见 ${P.pair()}`);
  return auth;
}

// ─────────────────────────────── 日志 / 审计 ───────────────────────────────

// stdout 是宿主（language_server / cmd）给的管道：宿主一重起管道就断，
// console.log 会抛 EPIPE 把整个进程带走（2026-11-19 两次"又掉了"就是这么来的）。
// 所以这里一律写 process.stdout 并吞掉写失败，日志真正的落盘走 sidecar.log。
for (const st of [process.stdout, process.stderr]) {
  try { st.on('error', () => {}); } catch {}
}
function log(msg) {
  const line = `[${new Date().toISOString()}] ${APP}: ${msg}`;
  try { process.stdout.write(line + '\n'); } catch {}
  try { fs.appendFileSync(P.sidecarLog(), line + '\n'); } catch {}
}
function audit(req, result, extra = '') {
  const ip = clientIp(req);
  const ua = (req.headers['user-agent'] || '-').replace(/\s+/g, ' ').slice(0, 120);
  const line = `${new Date().toISOString()}\t${ip}\t${ua}\t${result}${extra ? '\t' + extra : ''}\n`;
  try { fs.appendFileSync(P.audit(), line); } catch {}
}

// ─────────────────────────────── CIDR ───────────────────────────────

function ipToBigInt(ip) {
  if (ip.includes(':')) return null; // 只处理 IPv4
  return ip.split('.').reduce((acc, p) => (acc << 8n) + BigInt(Number(p)), 0n);
}
function inCidr(ip, cidr) {
  const [net, bitsStr] = cidr.split('/');
  const bits = Number(bitsStr);
  const a = ipToBigInt(ip), b = ipToBigInt(net);
  if (a === null || b === null) return false;
  if (bits === 0) return true;
  const shift = BigInt(32 - bits);
  return (a >> shift) === (b >> shift);
}
function normalizeClientIp(ip) {
  const raw = String(ip || '').trim();
  if (raw === '::1') return '127.0.0.1';
  if (/^::ffff:/i.test(raw)) return raw.slice(7);
  return raw;
}
function cidrAllowed(ip, cfg) {
  const norm = normalizeClientIp(ip);
  if ((cfg.denyCidrs || []).some(c => inCidr(norm, c))) return false;
  return (cfg.allowCidrs || []).some(c => inCidr(norm, c));
}
function requestCtx(req, cfg) {
  if (req && req._secCtx) return req._secCtx;
  const ctx = sec.extractRequestContext(req, cfg);
  if (req) req._secCtx = ctx;
  return ctx;
}
function clientIp(req, cfg) {
  if (req && req._secCtx && req._secCtx.clientIp) return req._secCtx.clientIp;
  if (cfg) return requestCtx(req, cfg).clientIp;
  return normalizeClientIp((req && req.socket && req.socket.remoteAddress) || '');
}

// ─────────────────────────────── 会话 / 锁定 ───────────────────────────────

const CLIENT_LOG_LIMITER = sec.createRateLimiter(30, 60000);

const SESSIONS_FLUSH_INTERVAL_MS = 60000;
const SESSIONS_STAT_CHECK_MS = 2000;
let SESSIONS_CACHE = null;
let SESSIONS_LOADED_PATH = '';
let SESSIONS_DIRTY = false;
let SESSIONS_LAST_FLUSH_AT = 0;
let SESSIONS_LAST_STAT_AT = 0;
let SESSIONS_FILE_MTIME = -1;
let SESSIONS_FILE_SIZE = -1;
let SESSIONS_FLUSH_TIMER = null;
let SESSIONS_FLUSH_INFLIGHT = null;
let SESSIONS_WRITE_SEQ = 0;
let SESSIONS_EPOCH = 0;

function writeSessionsAtomicSync(file, obj) {
  SESSIONS_WRITE_SEQ += 1;
  const tmp = `${file}.tmp.${process.pid}.${SESSIONS_WRITE_SEQ}`;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(tmp, JSON.stringify(obj, null, 2) + '\n', { encoding: 'utf8', mode: 0o600 });
  try { fs.chmodSync(tmp, 0o600); } catch {}
  fs.renameSync(tmp, file);
  try {
    const st = fs.statSync(file);
    SESSIONS_FILE_MTIME = st.mtimeMs;
    SESSIONS_FILE_SIZE = st.size;
  } catch {}
}

function loadSessions(force = false) {
  const file = P.sessions();
  const now = Date.now();
  if (!force && SESSIONS_CACHE && SESSIONS_LOADED_PATH === file) {
    if (!SESSIONS_FLUSH_INFLIGHT && (now - SESSIONS_LAST_STAT_AT) >= SESSIONS_STAT_CHECK_MS) {
      SESSIONS_LAST_STAT_AT = now;
      try {
        const st = fs.statSync(file);
        if (st.mtimeMs !== SESSIONS_FILE_MTIME || st.size !== SESSIONS_FILE_SIZE) {
          const fresh = readJSON(file, {});
          SESSIONS_CACHE = (fresh && typeof fresh === 'object' && !Array.isArray(fresh)) ? fresh : {};
          SESSIONS_FILE_MTIME = st.mtimeMs;
          SESSIONS_FILE_SIZE = st.size;
          SESSIONS_DIRTY = false;
        }
      } catch { /* 文件尚不存在时保持内存态 */ }
    }
    return SESSIONS_CACHE;
  }
  const raw = readJSON(file, {});
  SESSIONS_CACHE = (raw && typeof raw === 'object' && !Array.isArray(raw)) ? raw : {};
  SESSIONS_LOADED_PATH = file;
  SESSIONS_DIRTY = false;
  SESSIONS_LAST_STAT_AT = now;
  if (!SESSIONS_LAST_FLUSH_AT) SESSIONS_LAST_FLUSH_AT = now;
  try {
    const st = fs.statSync(file);
    SESSIONS_FILE_MTIME = st.mtimeMs;
    SESSIONS_FILE_SIZE = st.size;
  } catch {
    SESSIONS_FILE_MTIME = -1;
    SESSIONS_FILE_SIZE = -1;
  }
  return SESSIONS_CACHE;
}

function saveSessions(s) {
  const file = P.sessions();
  if (SESSIONS_FLUSH_TIMER) { clearTimeout(SESSIONS_FLUSH_TIMER); SESSIONS_FLUSH_TIMER = null; }
  SESSIONS_EPOCH += 1;
  const obj = (s && typeof s === 'object' && !Array.isArray(s)) ? s : {};
  SESSIONS_CACHE = obj;
  SESSIONS_LOADED_PATH = file;
  SESSIONS_DIRTY = false;
  SESSIONS_LAST_FLUSH_AT = Date.now();
  SESSIONS_LAST_STAT_AT = SESSIONS_LAST_FLUSH_AT;
  writeSessionsAtomicSync(file, obj);
}

async function flushSessionsAsync() {
  if (SESSIONS_FLUSH_TIMER) { clearTimeout(SESSIONS_FLUSH_TIMER); SESSIONS_FLUSH_TIMER = null; }
  if (SESSIONS_FLUSH_INFLIGHT) return SESSIONS_FLUSH_INFLIGHT;
  if (!SESSIONS_DIRTY || !SESSIONS_CACHE) return false;
  const run = (async () => {
    const file = SESSIONS_LOADED_PATH || P.sessions();
    const epoch = SESSIONS_EPOCH;
    const snapshot = JSON.stringify(SESSIONS_CACHE, null, 2) + '\n';
    SESSIONS_DIRTY = false;
    SESSIONS_LAST_FLUSH_AT = Date.now();
    SESSIONS_WRITE_SEQ += 1;
    const tmp = `${file}.tmp.${process.pid}.${SESSIONS_WRITE_SEQ}`;
    try {
      await fs.promises.mkdir(path.dirname(file), { recursive: true });
      await fs.promises.writeFile(tmp, snapshot, { encoding: 'utf8', mode: 0o600 });
      try { await fs.promises.chmod(tmp, 0o600); } catch {}
      if (epoch !== SESSIONS_EPOCH) {
        try { await fs.promises.unlink(tmp); } catch {}
        return false;
      }
      await fs.promises.rename(tmp, file);
      if (epoch !== SESSIONS_EPOCH && SESSIONS_CACHE) {
        writeSessionsAtomicSync(file, SESSIONS_CACHE);
        return false;
      }
      try {
        const st = await fs.promises.stat(file);
        SESSIONS_FILE_MTIME = st.mtimeMs;
        SESSIONS_FILE_SIZE = st.size;
        SESSIONS_LAST_STAT_AT = Date.now();
      } catch {}
      return true;
    } catch (e) {
      SESSIONS_DIRTY = true;
      try { await fs.promises.unlink(tmp); } catch {}
      log(`sessions.json 异步落盘失败：${e.message}`);
      return false;
    }
  })();
  SESSIONS_FLUSH_INFLIGHT = run;
  try {
    return await run;
  } finally {
    if (SESSIONS_FLUSH_INFLIGHT === run) SESSIONS_FLUSH_INFLIGHT = null;
  }
}

function flushSessionsSync() {
  if (SESSIONS_FLUSH_TIMER) { clearTimeout(SESSIONS_FLUSH_TIMER); SESSIONS_FLUSH_TIMER = null; }
  if (!SESSIONS_DIRTY || !SESSIONS_CACHE) return false;
  const file = SESSIONS_LOADED_PATH || P.sessions();
  try {
    writeSessionsAtomicSync(file, SESSIONS_CACHE);
    SESSIONS_DIRTY = false;
    SESSIONS_LAST_FLUSH_AT = Date.now();
    SESSIONS_LAST_STAT_AT = SESSIONS_LAST_FLUSH_AT;
    return true;
  } catch (e) {
    log(`sessions.json 同步刷盘失败：${e.message}`);
    return false;
  }
}

function touchSessionLastSeen(sid, now = Date.now()) {
  if (!sid) return false;
  const sessions = loadSessions();
  if (!sessions[sid]) return false;
  sessions[sid].lastSeen = now;
  SESSIONS_DIRTY = true;
  const elapsed = now - SESSIONS_LAST_FLUSH_AT;
  if (elapsed >= SESSIONS_FLUSH_INTERVAL_MS) {
    if (SESSIONS_FLUSH_TIMER) { clearTimeout(SESSIONS_FLUSH_TIMER); SESSIONS_FLUSH_TIMER = null; }
    flushSessionsAsync().catch(() => {});
  } else if (!SESSIONS_FLUSH_TIMER) {
    const waitMs = Math.max(1000, SESSIONS_FLUSH_INTERVAL_MS - elapsed);
    SESSIONS_FLUSH_TIMER = setTimeout(() => {
      SESSIONS_FLUSH_TIMER = null;
      flushSessionsAsync().catch(() => {});
    }, waitMs);
    if (typeof SESSIONS_FLUSH_TIMER.unref === 'function') SESSIONS_FLUSH_TIMER.unref();
  }
  return true;
}

function resetSessionsCacheForTest() {
  if (SESSIONS_FLUSH_TIMER) { clearTimeout(SESSIONS_FLUSH_TIMER); SESSIONS_FLUSH_TIMER = null; }
  SESSIONS_CACHE = null;
  SESSIONS_LOADED_PATH = '';
  SESSIONS_DIRTY = false;
  SESSIONS_LAST_FLUSH_AT = 0;
  SESSIONS_LAST_STAT_AT = 0;
  SESSIONS_FILE_MTIME = -1;
  SESSIONS_FILE_SIZE = -1;
}

function loadLockouts() { return readJSON(P.lockout(), {}); }
function saveLockouts(l) { writeJSON(P.lockout(), l); }

function sessionTtlSec(cfg, isProxied) {
  if (isProxied) {
    const hrs = Number(cfg && cfg.security && cfg.security.publicSessionHours) || 24;
    return Math.max(300, Math.round(hrs * 3600));
  }
  const days = Number(cfg && cfg.auth && cfg.auth.sessionDays) || 7;
  return Math.max(300, Math.round(days * 86400));
}

function buildSidCookie(sid, ttlSec, ctx, pathOverride) {
  const cookiePath = pathOverride || (ctx && ctx.prefix) || '/';
  const isProxied = Boolean(ctx && ctx.isProxied);
  const isHttps = Boolean(ctx && ctx.isHttps);
  const sameSite = (isProxied && isHttps) ? 'Strict' : 'Lax';
  const securePart = isHttps ? '; Secure' : '';
  return `sid=${sid}; HttpOnly; SameSite=${sameSite}${securePart}; Path=${cookiePath}; Max-Age=${ttlSec}`;
}

function parseCookies(req) {
  const out = {};
  for (const part of ((req && req.headers && req.headers.cookie) || '').split(';')) {
    const i = part.indexOf('=');
    if (i > 0) {
      const k = part.slice(0, i).trim();
      const rawV = part.slice(i + 1).trim();
      try { out[k] = decodeURIComponent(rawV); } catch { out[k] = rawV; }
    }
  }
  return out;
}
// 会话令牌优先走 Cookie / Authorization / x-agy-token；仅非反代局域网允许 ?t= 直链
function tokenOf(req, ctx) {
  const cookie = parseCookies(req).sid;
  if (cookie) return cookie;
  const auth = String((req && req.headers && req.headers.authorization) || '');
  if (/^Bearer\s+/i.test(auth)) return auth.replace(/^Bearer\s+/i, '').trim();
  const hdr = req && req.headers && req.headers['x-agy-token'];
  if (hdr) return String(hdr).trim();
  const c = ctx || (req && req._secCtx);
  if (c && c.isProxied) return '';
  try {
    const sp = new URL(req.url, 'http://localhost').searchParams;
    const t = sp.get('t') || sp.get('token');
    if (t) return t.trim();
  } catch {}
  return '';
}
function validateSessionRecord(sid, s, cfg, ctx) {
  if (!sid || !s) return null;
  const isPub = Boolean(s.isProxied || (ctx && ctx.isProxied));
  const ttlMs = sessionTtlSec(cfg, isPub) * 1000;
  const created = typeof s.createdAt === 'number' ? s.createdAt : (Date.parse(s.createdAt) || 0);
  const last = typeof s.lastSeen === 'number' ? s.lastSeen : (Date.parse(s.lastSeen) || created);
  const now = Date.now();
  if ((created && now - created >= ttlMs) || (last && now - last >= ttlMs)) return null;
  if (s.authType === 'key' && (!s.keyId || !sec.isKeyActive(DATA, s.keyId))) return null;
  return {
    sid,
    ...s,
    role: s.role || 'full',
    authType: s.authType || 'password',
    keyId: s.keyId || null,
    expiresAt: new Date((created || now) + ttlMs).toISOString(),
  };
}
function sessionOf(req, cfg, ctx) {
  const c = ctx || (req && req._secCtx) || (cfg ? requestCtx(req, cfg) : null);
  const sid = tokenOf(req, c);
  if (!sid) return null;
  const s = loadSessions()[sid];
  return validateSessionRecord(sid, s, cfg || DEFAULTS, c);
}

// ─────────────────────────────── 语言服务 RPC ───────────────────────────────

let LS = null;
let LS_FAILED_AT = 0;
let LS_CHECKED_AT = 0;
let LS_SWITCHING = null;
const LS_RETRY_MS = 15000;
const LS_REFRESH_MS = 5000;

function defaultIsPidAlive(pid) {
  if (!pid) return true;
  try { process.kill(pid, 0); return true; } catch { return false; }
}

function invalidateLsRuntimeCaches() {
  try { invalidateTrajCache(); } catch { /* 忽略 */ }
  try { invalidateSlashCmdCache(); } catch { /* 忽略 */ }
  try { invalidateProjectsCache(); } catch { /* 忽略 */ }
  try { invalidateModelTableCache(); } catch { /* 忽略 */ }
  try { GONE_IDS.clear(); } catch { /* 忽略 */ }
}

function resetLsCacheForTest() {
  LS = null;
  LS_FAILED_AT = 0;
  LS_CHECKED_AT = 0;
  LS_SWITCHING = null;
}

// Antigravity ≥ 2.33 把真实的 RPC 端口写进 daemon 目录：
//   ~/.gemini/antigravity/daemon/hub_<httpPort>.json 或 ls_<hash>.json → {pid, httpsPort, httpPort, lsVersion, csrfToken}
//   其中 ≥ 2.42 在 loopback 仅监听明文 httpPort（httpsPort=0），需同时兼容 https 与 http 两种协议。
// Windows SSH 远程实例还会持续刷新同前缀的 .lease 心跳文件；按 max(jsonMtime, leaseMtime) 排序，
// 让最新启动或有活跃 SSH 租约的实例自然排在最前。
function hubFiles(daemonDir) {
  const dir = daemonDir || path.join(os.homedir(), '.gemini', 'antigravity', 'daemon');
  let names = [];
  try { names = fs.readdirSync(dir).filter(n => /\.json$/.test(n)); } catch { return []; }
  return names
    .map(n => {
      const f = path.join(dir, n);
      let jsonMtime = 0;
      let leaseMtime = 0;
      try { jsonMtime = fs.statSync(f).mtimeMs; } catch { /* 忽略 */ }
      try { leaseMtime = fs.statSync(f + '.lease').mtimeMs; } catch { /* 忽略 */ }
      return { f, jsonMtime, activityMtime: Math.max(jsonMtime, leaseMtime) };
    })
    .sort((a, b) => (b.activityMtime - a.activityMtime) || (b.jsonMtime - a.jsonMtime))
    .map(x => x.f);
}

function readHubDaemon(opts) {
  const daemonDir = opts && opts.daemonDir;
  const isPidAlive = (opts && opts.isPidAlive) || defaultIsPidAlive;
  for (const f of hubFiles(daemonDir)) {
    let info = null;
    try { info = readJSON(f, null); } catch { info = null; }
    if (!info) continue;
    const httpsPort = Number(info.httpsPort) || 0;
    const httpPort = Number(info.httpPort) || 0;
    if (!httpsPort && !httpPort) continue;
    const pid = Number(info.pid) || 0;
    if (pid && !isPidAlive(pid)) continue;
    const protocol = httpsPort ? 'https' : 'http';
    const port = httpsPort || httpPort;
    return {
      pid,
      port,
      protocol,
      httpsPort,
      httpPort,
      csrfToken: info.csrfToken || '',
      version: info.lsVersion || '',
      hubFile: f,
    };
  }
  return null;
}

function lsTargetPort(ls) {
  if (!ls) return 0;
  return Number(ls.rpcPort || (ls.protocol === 'http' ? ls.httpPort : ls.httpsPort) || ls.httpsPort || ls.httpPort || ls.port) || 0;
}

function lsTargetProtocol(ls) {
  if (!ls) return 'https';
  if (ls.protocol === 'http' || ls.protocol === 'https') return ls.protocol;
  return (!Number(ls.httpsPort) && Number(ls.httpPort)) ? 'http' : 'https';
}

function psCommandLines() {
  return new Promise(resolve => {
    if (process.platform !== 'win32') {
      execFile('ps', ['-eo', 'pid=,args='], { timeout: 10000, maxBuffer: 4 * 1024 * 1024 }, (err, stdout) => {
        if (err || !stdout) return resolve([]);
        const out = [];
        for (const raw of stdout.split(/\r?\n/)) {
          const line = raw.trim();
          if (!line || !/language_server/i.test(line) || /agy-bridge/i.test(line)) continue;
          const m = /^(\d+)\s+(.*)$/.exec(line);
          if (m) out.push({ pid: Number(m[1]), cmd: m[2] });
        }
        resolve(out);
      });
      return;
    }
    const psArgs = [
      '-NoProfile', '-Command',
      "Get-CimInstance Win32_Process -Filter \"Name='language_server.exe'\" | ForEach-Object { \"$($_.ProcessId)|$($_.CommandLine)\" }",
    ];
    execFile('powershell.exe', psArgs, { windowsHide: true, timeout: 10000 }, (err, stdout) => {
      if (err || !stdout) return resolve([]);
      resolve(stdout.split(/\r?\n/).map(l => l.trim()).filter(Boolean).map(line => {
        const i = line.indexOf('|');
        return { pid: Number(line.slice(0, i)), cmd: line.slice(i + 1) };
      }));
    });
  });
}

function probeCsrfPort(port, csrfToken, protocol = 'https') {
  return new Promise(resolve => {
    if (!port) return resolve(false);
    const payload = '{}';
    const useHttp = protocol === 'http';
    const mod = useHttp ? http : https;
    const reqOpts = {
      host: '127.0.0.1', port,
      path: '/exa.language_server_pb.LanguageServerService/GetStatus',
      method: 'POST', timeout: 3000,
      headers: { 'content-type': 'application/json', 'content-length': 2, 'x-codeium-csrf-token': csrfToken || '' },
    };
    if (!useHttp) reqOpts.rejectUnauthorized = false;
    const req = mod.request(reqOpts, res => {
      let b = ''; res.setEncoding('utf8');
      res.on('data', d => b += d);
      res.on('end', () => resolve(res.statusCode === 200));
    });
    req.on('error', () => resolve(false));
    req.on('timeout', () => { req.destroy(); resolve(false); });
    req.end(payload);
  });
}

async function probeHubTarget(hub, probe = probeCsrfPort) {
  if (!hub) return null;
  const httpsPort = Number(hub.httpsPort) || (hub.protocol !== 'http' ? (Number(hub.port) || 0) : 0);
  const httpPort = Number(hub.httpPort) || (hub.protocol === 'http' ? (Number(hub.port) || 0) : 0);
  if (httpsPort && await probe(httpsPort, hub.csrfToken, 'https')) {
    return { ...hub, port: httpsPort, protocol: 'https', httpsPort, httpPort };
  }
  if (httpPort && await probe(httpPort, hub.csrfToken, 'http')) {
    return { ...hub, port: httpPort, protocol: 'http', httpsPort, httpPort };
  }
  return null;
}

async function scanForRpc(csrfToken, from, to, concurrency = 128) {
  const ports = [];
  for (let p = from; p <= to; p++) ports.push(p);
  let found = 0;
  const run = async () => {
    while (ports.length && !found) {
      const port = ports.shift();
      if (await probeCsrfPort(port, csrfToken, 'https')) { found = port; return; }
    }
  };
  await Promise.all(Array.from({ length: concurrency }, run));
  return found || 0;
}

async function discoverLanguageServer(cfg) {
  const probe = (cfg && cfg._probeCsrfPort) || probeCsrfPort;
  const hub = readHubDaemon(cfg && cfg._daemonOpts);
  const probedHub = await probeHubTarget(hub, probe);
  if (probedHub) return probedHub;
  const procs = await psCommandLines();
  const parsed = procs.map(({ pid, cmd }) => {
    const port = /--https_server_port[= ]+(\d+)/.exec(cmd);
    const csrf = /--csrf_token[= ]+([0-9a-fA-F-]{16,})/.exec(cmd);
    const ver = /--override_ide_version[= ]+([\d.]+)/.exec(cmd);
    return { pid, port: port ? Number(port[1]) : 0, csrfToken: csrf ? csrf[1] : '', version: ver ? ver[1] : '' };
  });
  if (hub) parsed.unshift({ pid: hub.pid, port: 0, csrfToken: hub.csrfToken, version: hub.version });
  if (!parsed.length) return null;
  for (const c of parsed) {
    c.port = 0; // 命令行里恒为 0（运行时分配），真实端口靠探测
    // 1) 上次记住的端口（兼容 https 与 v2.42+ http）
    const remCfg = cfg && cfg.languageServer;
    const remProto = lsTargetProtocol(remCfg);
    const remPort = lsTargetPort(remCfg);
    if (remPort && await probe(remPort, c.csrfToken, remProto)) {
      return {
        ...c,
        port: remPort,
        protocol: remProto,
        httpsPort: remProto === 'https' ? remPort : 0,
        httpPort: remProto === 'http' ? remPort : (Number(remCfg && remCfg.httpPort) || 0),
      };
    }
    // 2) 常见端口段扫描（≥2.33 会落在 9xxx，旧版落在 2545x 一带）
    for (const [from, to] of [[9000, 10000], [25400, 25600], [49152, 49251]]) {
      const port = await scanForRpc(c.csrfToken, from, to);
      if (port) return { ...c, port, protocol: 'https', httpsPort: port, httpPort: 0 };
    }
  }
  return null;
}

function persistLanguageServer(cfg, hub) {
  if (cfg && cfg._skipPersistLS) return;
  const protocol = lsTargetProtocol(hub);
  const httpsPort = Number(hub.httpsPort) || (protocol === 'https' ? (Number(hub.port) || 0) : 0);
  const httpPort = Number(hub.httpPort) || (protocol === 'http' ? (Number(hub.port) || 0) : 0);
  const prev = (cfg && cfg.languageServer) || {};
  if (
    prev.httpsPort === httpsPort &&
    (prev.httpPort || 0) === httpPort &&
    (prev.protocol || 'https') === protocol &&
    prev.csrfToken === hub.csrfToken &&
    (prev.version || '') === (hub.version || '')
  ) return;
  try {
    const saved = deepMerge(readJSON(P.config(), {}), {
      languageServer: { httpsPort, httpPort, protocol, csrfToken: hub.csrfToken, version: hub.version },
    });
    writeJSON(P.config(), saved);
  } catch { /* 只读目录忽略 */ }
}

async function maybeSwitchToNewerHub(cfg) {
  const daemonOpts = cfg && cfg._daemonOpts;
  const probe = (cfg && cfg._probeCsrfPort) || probeCsrfPort;
  const hub = readHubDaemon(daemonOpts);
  if (!hub || !LS || !LS.ok) return LS;
  const curPort = lsTargetPort(LS);
  const curProto = lsTargetProtocol(LS);
  if (hub.port === curPort && (hub.protocol || 'https') === curProto && (hub.csrfToken || '') === (LS.csrfToken || '')) {
    return LS;
  }
  const probed = await probeHubTarget(hub, probe);
  if (!probed) return LS;
  const prevPid = LS.pid || '?';
  LS = {
    ok: true,
    protocol: probed.protocol,
    rpcPort: probed.port,
    httpsPort: probed.httpsPort,
    httpPort: probed.httpPort,
    csrfToken: probed.csrfToken || '',
    version: probed.version || '',
    pid: probed.pid || 0,
    hubFile: probed.hubFile || '',
  };
  persistLanguageServer(cfg, probed);
  invalidateLsRuntimeCaches();
  log(`检测到更新的语言服务，自动切换：${curProto}://127.0.0.1:${curPort} (pid ${prevPid}) → ${LS.protocol}://127.0.0.1:${LS.rpcPort} (pid ${LS.pid || '?'}，版本 ${LS.version || '?'})`);
  return LS;
}

async function getLS(cfg) {
  const now = (cfg && typeof cfg._now === 'function') ? cfg._now() : Date.now();
  const refreshMs = (cfg && typeof cfg._lsRefreshMs === 'number') ? cfg._lsRefreshMs : LS_REFRESH_MS;
  const daemonOpts = cfg && cfg._daemonOpts;
  const isPidAlive = (daemonOpts && daemonOpts.isPidAlive) || defaultIsPidAlive;
  const probe = (cfg && cfg._probeCsrfPort) || probeCsrfPort;

  if (LS && LS.ok) {
    if (now - LS_CHECKED_AT < refreshMs) return LS;
    LS_CHECKED_AT = now;
    if (LS.pid && !isPidAlive(LS.pid)) {
      log(`当前语言服务进程已退出（pid ${LS.pid}，端口 ${lsTargetPort(LS)}），重新探测 daemon/*.json`);
      LS = null;
      LS_FAILED_AT = 0;
    } else {
      if (!LS_SWITCHING) {
        LS_SWITCHING = maybeSwitchToNewerHub(cfg).finally(() => { LS_SWITCHING = null; });
      }
      return await LS_SWITCHING;
    }
  }
  if (LS && !LS.ok && now - LS_FAILED_AT < LS_RETRY_MS) return LS;
  let found = null;
  // 0) Antigravity ≥ 2.33：daemon/hub_*.json 或 ls_*.json 直接给出 httpsPort / httpPort 与 csrfToken
  const hub = readHubDaemon(daemonOpts);
  const probedHub = await probeHubTarget(hub, probe);
  if (probedHub) {
    found = probedHub;
    persistLanguageServer(cfg, probedHub);
  }
  const remCfg = cfg && cfg.languageServer;
  const remProto = lsTargetProtocol(remCfg);
  const remPort = lsTargetPort(remCfg);
  if (!found && remPort && await probe(remPort, (remCfg && remCfg.csrfToken) || '', remProto)) {
    found = {
      ...remCfg,
      port: remPort,
      protocol: remProto,
      httpsPort: remProto === 'https' ? remPort : 0,
      httpPort: remProto === 'http' ? remPort : (Number(remCfg && remCfg.httpPort) || 0),
    };
  }
  if (!found && !(cfg && cfg._skipProcessScan)) {
    found = await discoverLanguageServer(cfg);
    if (found) persistLanguageServer(cfg, found);
  }
  if (!found) {
    LS = { ok: false, error: '未发现 language_server（Antigravity 未运行？）' };
    LS_FAILED_AT = now;
    return LS;
  }
  const protocol = lsTargetProtocol(found);
  const rpcPort = lsTargetPort(found);
  LS = {
    ok: true,
    protocol,
    rpcPort,
    httpsPort: Number(found.httpsPort) || (protocol === 'https' ? rpcPort : 0),
    httpPort: Number(found.httpPort) || (protocol === 'http' ? rpcPort : 0),
    csrfToken: found.csrfToken || '',
    version: found.version || '',
    pid: found.pid || 0,
    hubFile: found.hubFile || '',
  };
  LS_CHECKED_AT = now;
  return LS;
}

function lsRpcOnce(ls, method, body) {
  return new Promise((resolve, reject) => {
    const payload = JSON.stringify(body || {});
    const protocol = lsTargetProtocol(ls);
    const useHttp = protocol === 'http';
    const port = lsTargetPort(ls);
    const mod = useHttp ? http : https;
    const reqOpts = {
      host: '127.0.0.1',
      port,
      path: `/exa.language_server_pb.LanguageServerService/${method}`,
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'content-length': Buffer.byteLength(payload),
        'x-codeium-csrf-token': ls.csrfToken || '',
      },
      timeout: 20000,
    };
    if (!useHttp) reqOpts.rejectUnauthorized = false;
    const req = mod.request(
      reqOpts,
      res => {
        let buf = '';
        res.setEncoding('utf8');
        res.on('data', d => (buf += d));
        res.on('end', () => {
          if (res.statusCode !== 200) {
            const err = new Error(`RPC ${method} → HTTP ${res.statusCode}: ${buf.slice(0, 200)}`);
            err.httpStatus = res.statusCode;
            return reject(err);
          }
          try { resolve(JSON.parse(buf || '{}')); } catch (e) { reject(e); }
        });
      }
    );
    req.on('error', reject);
    req.on('timeout', () => {
      const err = new Error(`RPC ${method} timeout`);
      err.code = 'ETIMEDOUT';
      req.destroy(err);
    });
    req.end(payload);
  });
}

async function lsRpc(cfg, method, body) {
  if (cfg && typeof cfg._lsRpc === 'function') return cfg._lsRpc(method, body);
  let ls = await getLS(cfg);
  if (!ls.ok) throw new Error(ls.error);
  try {
    return await lsRpcOnce(ls, method, body);
  } catch (e) {
    const code = String((e && e.code) || '');
    const retryable = code === 'ECONNREFUSED' || code === 'ECONNRESET' || code === 'ETIMEDOUT' || code === 'EPIPE' || (e && e.httpStatus === 401);
    if (!retryable) throw e;
    log(`LS 连接异常（${code || e.httpStatus}），重置并重探最新 hub_*.json`);
    LS = null;
    LS_FAILED_AT = 0;
    LS_CHECKED_AT = 0;
    ls = await getLS(cfg);
    if (!ls.ok) throw new Error(ls.error);
    return lsRpcOnce(ls, method, body);
  }
}

function conversationServiceRpcOnce(ls, method, body) {
  return new Promise((resolve, reject) => {
    const payload = JSON.stringify(body || {});
    const req = http.request(
      {
        host: '127.0.0.1',
        port: ls.httpPort,
        path: `/product.v1.ConversationService/${method}`,
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'content-length': Buffer.byteLength(payload),
          'connect-protocol-version': '1',
          'x-antigravity-csrf-token': ls.csrfToken || '',
        },
        timeout: 15000,
      },
      res => {
        let buf = '';
        res.setEncoding('utf8');
        res.on('data', d => (buf += d));
        res.on('end', () => {
          if (res.statusCode !== 200) {
            const err = new Error(`ConversationService.${method} → HTTP ${res.statusCode}: ${buf.slice(0, 200)}`);
            err.httpStatus = res.statusCode;
            return reject(err);
          }
          try { resolve(JSON.parse(buf || '{}')); } catch (e) { reject(e); }
        });
      }
    );
    req.on('error', reject);
    req.on('timeout', () => {
      const err = new Error(`ConversationService.${method} timeout`);
      err.code = 'ETIMEDOUT';
      req.destroy(err);
    });
    req.end(payload);
  });
}

async function setConversationPinned(cfg, cascadeId, pinned) {
  if (!cascadeId) throw new Error('缺少会话 ID');
  const flag = Boolean(pinned);
  if (cfg && typeof cfg._convRpc === 'function') {
    const out = await cfg._convRpc('UpdateConversation', { conversationId: cascadeId, annotations: { pinned: flag } });
    invalidateTrajCache();
    return { ok: true, id: cascadeId, pinned: Boolean(out && out.annotations ? out.annotations.pinned : flag) };
  }
  const ls = await getLS(cfg);
  if (ls && ls.ok && ls.httpPort) {
    try {
      const out = await conversationServiceRpcOnce(ls, 'UpdateConversation', {
        conversationId: cascadeId,
        annotations: { pinned: flag },
      });
      invalidateTrajCache();
      return { ok: true, id: cascadeId, pinned: Boolean(out && out.annotations ? out.annotations.pinned : flag) };
    } catch (e) {
      log(`ConversationService.UpdateConversation 失败，回退 UpdateConversationAnnotations：${e.message}`);
    }
  }
  await lsRpc(cfg, 'UpdateConversationAnnotations', {
    cascadeId,
    annotations: { pinned: flag },
    mergeAnnotations: true,
  });
  invalidateTrajCache();
  return { ok: true, id: cascadeId, pinned: flag };
}

// ─────────────────────────────── Codey 契约映射 ───────────────────────────────

function shortTitle(t) {
  const s = (t || '').replace(/\s+/g, ' ').trim();
  return s.length > 80 ? s.slice(0, 80) + '…' : s || '未命名会话';
}

// 已经 404 的会话（桌面删了/合并了）：列表里不再出现，打开时明确告知，而不是让前端一直重连
// 会话消失标记：带 10 分钟过期，避免语言服务短暂抽风时把正常会话永久拉黑
const GONE_IDS = new Map();
const GONE_TTL = 10 * 60 * 1000;
const goneMark = id => GONE_IDS.set(id, Date.now());
const goneHas = id => {
  const t = GONE_IDS.get(id);
  if (!t) return false;
  if (Date.now() - t > GONE_TTL) { GONE_IDS.delete(id); return false; }
  return true;
};

// 消息数量限制：进入会话只给最近几轮，点「加载更早对话记录」再往前扩。
const WINDOWS = new Map();       // cascadeId → 已展开的次数
const WINDOW_TURNS = 3;          // 首屏轮次数
const WINDOW_STEP = 3;           // 每次再多给的轮次数
const MESSAGE_BUDGET = 300;      // 首屏消息条数上限（至少保 1 轮），每展开一次翻一倍
function windowTurns(cascadeId) { return WINDOW_TURNS + (WINDOWS.get(cascadeId) || 0) * WINDOW_STEP; }
function windowBudget(cascadeId) { return MESSAGE_BUDGET * (1 + (WINDOWS.get(cascadeId) || 0)); }
function growWindow(cascadeId) { const n = (WINDOWS.get(cascadeId) || 0) + 1; WINDOWS.set(cascadeId, n); return windowTurns(cascadeId); }

// ── Antigravity ≥ 2.33 的会话索引：conversation_summaries.db ──
// 新版本里 GetAllCascadeTrajectories 只返回「当前已加载」的少数几条（实测 2/65），
// 完整列表与标题、项目归属、步数、运行状态都在这个 SQLite 库里：
//   ~/.gemini/antigravity/conversation_summaries.db → conversation_summaries(...)
// Node 侧没有 SQLite 驱动，用系统 python 只读查询，按库文件 mtime 缓存。
function summaryDbPath() {
  return process.env.AGY_SUMMARY_DB || path.join(os.homedir(), '.gemini', 'antigravity', 'conversation_summaries.db');
}

const DB_SUMMARY_SCRIPT = [
  'import json, sqlite3, sys',
  'p = sys.argv[1].replace(chr(92), "/")',
  'con = sqlite3.connect("file:" + p + "?mode=ro", uri=True)',
  'con.row_factory = sqlite3.Row',
  'cols = [r[1] for r in con.execute("PRAGMA table_info(conversation_summaries)")]',
  'rows = []',
  'for r in con.execute("select * from conversation_summaries"):',
  '    d = {}',
  '    for k in cols:',
  '        v = r[k]',
  '        if isinstance(v, (bytes, bytearray)):',
  '            continue',
  '        d[k] = v',
  '    rows.append(d)',
  // ensure_ascii=True：中文以 \\uXXXX 转义输出，绕开 Windows 控制台代码页（cp936）导致的乱码
  'print(json.dumps(rows))',
].join('\n');

let DB_CACHE = { at: 0, sig: '', rows: null };

function dbStatSig(file) {
  const st = fs.statSync(file);
  let wal = '0:0';
  try {
    const wst = fs.statSync(`${file}-wal`);
    wal = `${wst.mtimeMs}:${wst.size}`;
  } catch { /* 无 wal 文件 */ }
  return `${st.mtimeMs}:${st.size}|${wal}`;
}

function dbSummaries() {
  const file = summaryDbPath();
  let sig = '';
  try { sig = dbStatSig(file); } catch { return Promise.resolve(null); }
  if (DB_CACHE.rows && DB_CACHE.sig === sig && Date.now() - DB_CACHE.at < 20000) return Promise.resolve(DB_CACHE.rows);
  return new Promise(resolve => {
    execFile(process.platform === 'win32' ? 'python' : 'python3', ['-c', DB_SUMMARY_SCRIPT, file], { windowsHide: true, timeout: 20000, maxBuffer: 16 * 1024 * 1024 }, (err, stdout) => {
      if (err || !stdout) return resolve(DB_CACHE.rows || null);
      let rows = null;
      try { rows = JSON.parse(stdout); } catch { rows = null; }
      if (!rows) return resolve(DB_CACHE.rows || null);
      DB_CACHE = { at: Date.now(), sig, rows };
      resolve(rows);
    });
  });
}

function isoOf(v) {
  const s = String(v || '').trim();
  if (!s) return null;
  const iso = s.replace(' ', 'T').replace(/(\.\d{3})\d+/, '$1');
  return iso;
}

function dbRowToThread(row) {
  const id = row.conversation_id;
  if (!id) return null;
  let uris = [];
  try { uris = JSON.parse(row.workspace_uris || '[]'); } catch { uris = []; }
  if (!Array.isArray(uris)) uris = [];
  const projectId = row.project_id || '';
  let cwd = uris[0] ? absOfUri(uris[0]) : '';
  if (!cwd && projectId && projectId !== 'outside-of-project') cwd = projectFolder(projectId);
  const depth = Number(row.nesting_depth) || 0;
  const parent = row.parent_conversation_id || '';
  const isSub = depth > 0 || Boolean(parent) || Boolean(row.agent_name);
  const statusStr = String(row.status || '');
  const statusRunning = statusStr.endsWith('RUNNING');
  const statusTerminal = /CANCEL|ERROR|FAIL|DONE|COMPLETE/i.test(statusStr);
  const srcStr = String(row.source || '');
  return {
    id,
    parentId: parent,
    rootId: parent || id,
    isSub,
    isSideQuestion: /SIDE_QUESTION/i.test(srcStr),
    trajectoryType: '',
    agentName: row.agent_name || '',
    statusRaw: statusStr,
    lastUserInputStepIndex: Number(row.last_user_input_step_index) || 0,
    title: shortTitle(row.title || row.preview || ''),
    cwd,
    projectId,
    createdAt: isoOf(row.last_user_input_time),
    updatedAt: isoOf(row.last_modified_time),
    running: statusRunning || (!isSub && !statusTerminal && String(row.not_fully_idle || '') === '1'),
    stepCount: Number(row.step_count) || 0,
    workspaceUris: uris,
  };
}

const LS_TRAJ_TTL_MS = 3000;
let LS_TRAJ_CACHE = { at: 0, promise: null, data: null };
let LS_CONV_LIST_CACHE = { at: 0, promise: null, data: null };
const LS_BGTASK_TTL_MS = 2500;
let LS_BGTASK_CACHE = { at: 0, promise: null, data: null };
const LOCAL_ANN_FILE_CACHE = new Map(); // file -> { mtimeMs, size, archived, pinned }

function annotationsDirPath() {
  return process.env.AGY_ANNOTATIONS_DIR || path.join(os.homedir(), '.gemini', 'antigravity', 'annotations');
}

function parseAnnotationPbtxt(text) {
  const s = String(text || '');
  return {
    archived: /\barchived\s*:\s*true\b/i.test(s),
    pinned: /\bpinned\s*:\s*true\b/i.test(s),
  };
}

function readLocalAnnotationsMap(dirOverride) {
  const dir = dirOverride || annotationsDirPath();
  const out = new Map();
  let names = [];
  try { names = fs.readdirSync(dir); } catch { return out; }
  const seen = new Set();
  for (const name of names) {
    if (!name.endsWith('.pbtxt')) continue;
    const id = name.slice(0, -6);
    if (!id) continue;
    const full = path.join(dir, name);
    seen.add(full);
    try {
      const st = fs.statSync(full);
      const cached = LOCAL_ANN_FILE_CACHE.get(full);
      if (cached && cached.mtimeMs === st.mtimeMs && cached.size === st.size) {
        out.set(id, { archived: cached.archived, pinned: cached.pinned });
        continue;
      }
      const parsed = parseAnnotationPbtxt(fs.readFileSync(full, 'utf8'));
      LOCAL_ANN_FILE_CACHE.set(full, { mtimeMs: st.mtimeMs, size: st.size, ...parsed });
      out.set(id, parsed);
    } catch { /* 忽略单个损坏或并发删除文件 */ }
  }
  if (!dirOverride && LOCAL_ANN_FILE_CACHE.size > seen.size + 64) {
    for (const k of LOCAL_ANN_FILE_CACHE.keys()) {
      if (!seen.has(k)) LOCAL_ANN_FILE_CACHE.delete(k);
    }
  }
  return out;
}

function invalidateBgTaskCache() {
  LS_BGTASK_CACHE = { at: 0, promise: null, data: null };
}

function invalidateTrajCache() {
  LS_TRAJ_CACHE = { at: 0, promise: null, data: null };
  LS_CONV_LIST_CACHE = { at: 0, promise: null, data: null };
  invalidateBgTaskCache();
}

async function cachedBackgroundTasks(cfg) {
  const now = Date.now();
  if (LS_BGTASK_CACHE.data && now - LS_BGTASK_CACHE.at < LS_BGTASK_TTL_MS) {
    return LS_BGTASK_CACHE.data;
  }
  if (LS_BGTASK_CACHE.promise) {
    return LS_BGTASK_CACHE.promise;
  }
  const cacheRef = LS_BGTASK_CACHE;
  const p = lsRpc(cfg, 'ListBackgroundTasks', {})
    .then(res => {
      const val = { ok: true, tasks: Array.isArray(res && res.tasks) ? res.tasks : [] };
      if (LS_BGTASK_CACHE === cacheRef) {
        LS_BGTASK_CACHE = { at: Date.now(), promise: null, data: val };
      }
      return val;
    })
    .catch(() => {
      const val = { ok: false, tasks: [] };
      if (LS_BGTASK_CACHE === cacheRef) {
        LS_BGTASK_CACHE = { at: Date.now(), promise: null, data: val };
      }
      return val;
    });
  cacheRef.promise = p;
  return p;
}

async function cachedAllTrajectories(cfg) {
  const now = Date.now();
  if (LS_TRAJ_CACHE.data && now - LS_TRAJ_CACHE.at < LS_TRAJ_TTL_MS) {
    return LS_TRAJ_CACHE.data;
  }
  if (LS_TRAJ_CACHE.promise) {
    return LS_TRAJ_CACHE.promise;
  }
  const cacheRef = LS_TRAJ_CACHE;
  const p = lsRpc(cfg, 'GetAllCascadeTrajectories', {})
    .then(res => {
      if (LS_TRAJ_CACHE === cacheRef) {
        LS_TRAJ_CACHE = { at: Date.now(), promise: null, data: res };
      }
      return res;
    })
    .catch(err => {
      if (LS_TRAJ_CACHE === cacheRef) {
        LS_TRAJ_CACHE.promise = null;
      }
      throw err;
    });
  cacheRef.promise = p;
  return p;
}

async function cachedConversationAnnotations(cfg) {
  const now = Date.now();
  if (LS_CONV_LIST_CACHE.data && now - LS_CONV_LIST_CACHE.at < LS_TRAJ_TTL_MS) {
    return LS_CONV_LIST_CACHE.data;
  }
  if (LS_CONV_LIST_CACHE.promise) {
    return LS_CONV_LIST_CACHE.promise;
  }
  const cacheRef = LS_CONV_LIST_CACHE;
  const fetchAll = async () => {
    const callList = async (body) => {
      if (cfg && typeof cfg._convRpc === 'function') {
        return cfg._convRpc('ListConversations', body);
      }
      const ls = await getLS(cfg);
      if (!ls || !ls.ok || !ls.httpPort) return null;
      return conversationServiceRpcOnce(ls, 'ListConversations', body);
    };
    const byId = new Map();
    let pageToken = '';
    for (let page = 0; page < 20; page++) {
      const body = { pageSize: 100, includeArchived: true };
      if (pageToken) body.pageToken = pageToken;
      const res = await callList(body);
      if (!res || !Array.isArray(res.conversations)) {
        return page === 0 ? null : byId;
      }
      for (const c of res.conversations) {
        const id = String((c && (c.id || c.conversationId)) || '').trim();
        if (!id) continue;
        const ann = (c && c.annotations) || {};
        byId.set(id, {
          archived: Boolean(ann.archived),
          pinned: Boolean(ann.pinned),
          title: String(ann.title || '').trim(),
        });
      }
      pageToken = String(res.nextPageToken || '').trim();
      if (!pageToken) break;
    }
    return byId;
  };
  const p = fetchAll()
    .then(map => {
      if (LS_CONV_LIST_CACHE === cacheRef) {
        LS_CONV_LIST_CACHE = { at: Date.now(), promise: null, data: map };
      }
      return map;
    })
    .catch(() => {
      if (LS_CONV_LIST_CACHE === cacheRef) {
        LS_CONV_LIST_CACHE = { at: Date.now(), promise: null, data: null };
      }
      return null;
    });
  cacheRef.promise = p;
  return p;
}

// 会话索引：DB（≥2.33 权威）与 GetAllCascadeTrajectories（旧版/已加载）及 ConversationService 归档/置顶状态合并。
// 子代理会话（nestingDepth>0 或 trajectoryMetadata.rootConversationId 不同）不单独成线程，
// 而是并入父会话的时间线（见 threadState）。
async function sessionIndex(cfg) {
  const byId = new Map();
  const localAnn = readLocalAnnotationsMap(cfg && cfg._annotationsDir);
  const rows = await dbSummaries();
  if (rows) {
    for (const row of rows) {
      const t = dbRowToThread(row);
      if (t) {
        const ann = localAnn.get(t.id);
        t.archived = Boolean(ann && ann.archived);
        t.pinned = Boolean(ann && ann.pinned);
        byId.set(t.id, t);
      }
    }
  }
  const [trajRes, convAnnMap] = await Promise.all([
    cachedAllTrajectories(cfg).catch(() => null),
    cachedConversationAnnotations(cfg).catch(() => null),
  ]);
  if (trajRes && trajRes.trajectorySummaries) {
    const sums = trajRes.trajectorySummaries;
    for (const [cascadeId, s] of Object.entries(sums)) {
      const md = s.trajectoryMetadata || {};
      const rootId = md.rootConversationId || cascadeId;
      const trajectoryType = String(s.trajectoryType || '');
      const isSideQuestion = trajectoryType === 'CORTEX_TRAJECTORY_TYPE_SIDE_QUESTION';
      const ws = (s.workspaces && s.workspaces[0] && s.workspaces[0].workspaceFolderAbsoluteUri) || '';
      const title = (s.annotations && s.annotations.title) || s.summary || '';
      const permissionPreset = (s.annotations && s.annotations.permissionPreset) || '';
      const hasPinned = Boolean(s.annotations && Object.prototype.hasOwnProperty.call(s.annotations, 'pinned'));
      const hasArchived = Boolean(s.annotations && Object.prototype.hasOwnProperty.call(s.annotations, 'archived'));
      const pinned = Boolean(s.annotations && s.annotations.pinned);
      const archived = Boolean(s.annotations && s.annotations.archived);
      let cwd = ws.replace(/^file:\/\//, '').replace(/^\/([a-zA-Z]:)/, '$1');
      if (!cwd && md.projectId && md.projectId !== 'outside-of-project') cwd = projectFolder(md.projectId);
      const local = localAnn.get(cascadeId);
      const fresh = {
        id: cascadeId,
        parentId: rootId !== cascadeId ? rootId : '',
        rootId,
        isSub: rootId !== cascadeId,
        isSideQuestion,
        trajectoryType,
        title: shortTitle(title || ''),
        permissionPreset,
        pinned: hasPinned ? pinned : Boolean(local && local.pinned),
        archived: hasArchived ? archived : Boolean(local && local.archived),
        cwd,
        projectId: md.projectId || '',
        createdAt: s.createdTime || md.createdAt || null,
        updatedAt: s.lastModifiedTime || null,
        running: s.status === 'CASCADE_RUN_STATUS_RUNNING',
        statusRaw: s.status || '',
        stepCount: s.stepCount || 0,
      };
      const old = byId.get(cascadeId);
      const freshHasStatus = Boolean(fresh.statusRaw);
      byId.set(cascadeId, old
        ? {
          ...old,
          isSideQuestion: Boolean(fresh.isSideQuestion || old.isSideQuestion),
          trajectoryType: fresh.trajectoryType || old.trajectoryType || '',
          title: (fresh.title && fresh.title.length > 1) ? fresh.title : old.title,
          permissionPreset: fresh.permissionPreset || old.permissionPreset || '',
          pinned: hasPinned ? fresh.pinned : Boolean(old.pinned),
          archived: hasArchived ? fresh.archived : Boolean(old.archived),
          cwd: old.cwd || fresh.cwd,
          projectId: old.projectId || fresh.projectId,
          updatedAt: String(fresh.updatedAt || '') > String(old.updatedAt || '') ? fresh.updatedAt : old.updatedAt,
          running: freshHasStatus ? fresh.running : old.running,
          statusRaw: fresh.statusRaw || old.statusRaw,
          stepCount: Math.max(old.stepCount || 0, fresh.stepCount || 0),
        }
        : fresh);
    }
  }
  if (convAnnMap && convAnnMap.size) {
    for (const [id, t] of byId.entries()) {
      const ann = convAnnMap.get(id);
      if (!ann) continue;
      t.archived = Boolean(ann.archived);
      t.pinned = Boolean(ann.pinned);
      if (ann.title && ann.title.length > 1) {
        t.title = shortTitle(ann.title);
      }
    }
  }
  return [...byId.values()];
}

async function listThreads(cfg, limit, opts = {}) {
  const includeArchived = Boolean(opts && opts.includeArchived);
  const all = await sessionIndex(cfg);
  const threads = all
    .filter(t => !t.isSub && !t.isSideQuestion && !goneHas(t.id) && (includeArchived || !t.archived))
    .map(t => ({
      id: t.id, title: t.title, cwd: t.cwd, status: t.running ? 'running' : 'idle',
      model: null, updatedAt: t.updatedAt, archived: Boolean(t.archived), pinned: Boolean(t.pinned),
    }));
  threads.sort((a, b) => String(b.updatedAt || '').localeCompare(String(a.updatedAt || '')));
  return limit ? threads.slice(0, limit) : threads;
}

// 桌面把「模型」记成一对：plannerConfig.planModel（计划模型）+ planExecuteConfig.executionModel（执行模型）。
// 这一对写在最后一条 USER_INPUT 的 userInput.userConfig 里，比 executorMetadatas[0] 新——
// 用户中途换过模型时，executorMetadatas 里全是历史配置，只有这里是最新的。
// 实测「继续完成对话」(fbc98182)：最后一次输入 userConfig = {planModel: M427, planExecuteConfig:{executionModel: M528}}，
// 桌面据此显示 Orchestrator（Carbon）；而 executorMetadatas[0] 还停在 orchestrator-neon。
function requestedOf(steps) {
  for (let i = (steps || []).length - 1; i >= 0; i--) {
    const s = steps[i];
    if (!s || s.type !== 'CORTEX_STEP_TYPE_USER_INPUT') continue;
    const pc = (((s.userInput || {}).userConfig || {}).plannerConfig) || {};
    const planModel = pc.planModel || null;
    const modelName = pc.modelName || null;
    const exec = ((pc.planExecuteConfig || {}).executionModel) || null;
    if (planModel || modelName || exec) return { planModel, modelName, exec };
  }
  return null;
}
// 'gemini-4-carbon-high' / 'gemini-pro-orchestrator-neon' → 'gemini-4-carbon' / 'gemini-4-neon'
function familyOfModel(name) {
  const b = modelBaseOf(name);
  if (!b) return null;
  if (ORCH_FAMILY_OF[b]) return ORCH_FAMILY_OF[b];
  const m = /^(gemini-helium|gemini-4-(?:carbon|neon|argon|hydrogen)|gemini-3\.8-flash)/.exec(b);
  return m ? m[1] : b;
}

// 一次取回整条轨迹：步 + 本会话模型（executorMetadatas[].cascadeConfig.plannerConfig.modelName）。
const STEP_CACHE = new Map();   // `${cascadeId}|${numTotalSteps}` -> {at, steps}

async function trajectoryOf(cfg, cascadeId) {
  const r = await lsRpc(cfg, 'GetCascadeTrajectory', { cascadeId });
  const t = r.trajectory || {};
  // GetCascadeTrajectory 在长会话上会截断 steps（实测 fbc98182：numTotalSteps 11057、只回 10937，
  // 缺的正好是最新的 120 步 → 手机上新内容一直不出现）。这时用 GetCascadeTrajectorySteps 取全量。
  const want = Number(r.numTotalSteps) || 0;
  const have = Array.isArray(t.steps) ? t.steps.length : 0;
  if (want > have) {
    // 全量 steps 动辄几十 MB，按「会话 + 总步数」缓存一分钟，避免每次轮询都重拉。
    const ck = `${cascadeId}|${want}`;
    const hit = STEP_CACHE.get(ck);
    if (hit && Date.now() - hit.at < 60000) {
      t.steps = hit.steps;
    } else {
      try {
        const full = await lsRpc(cfg, 'GetCascadeTrajectorySteps', { cascadeId });
        if (Array.isArray(full.steps) && full.steps.length > have) {
          t.steps = full.steps;
          STEP_CACHE.set(ck, { at: Date.now(), steps: full.steps });
          if (STEP_CACHE.size > 12) STEP_CACHE.delete(STEP_CACHE.keys().next().value);
        }
      } catch { /* 取全量失败就退回截断版，至少还能显示已有内容 */ }
    }
  }
  const ex = (t.executorMetadatas && t.executorMetadatas[0]) || {};
  const gen = (t.generatorMetadata && t.generatorMetadata[0]) || {};
  const modelName = (ex.cascadeConfig && ex.cascadeConfig.plannerConfig && ex.cascadeConfig.plannerConfig.modelName) || null;
  const displayName = (gen.chatModel && gen.chatModel.modelDisplayName) || null;
  // Orchestrator 会话的 planner 只是路由：真正干活的是末尾 generatorMetadata 里的 worker 模型
  // （实测 fbc98182：planner=gemini-pro-orchestrator-neon，末尾 chatModel=M427 → Gemini 4 Carbon High）。
  // 桌面显示的是后者，这里对齐它，否则面板里会出现「Orchestrator (Neon)」而用户看到的是 Carbon。
  let effective = null;
  if (/^gemini-pro-orchestrator/.test(modelName || '')) {
    const gens = t.generatorMetadata || [];
    for (let i = gens.length - 1; i >= 0 && !effective; i--) {
      const cm = (gens[i] && gens[i].chatModel) || {};
      const n = nameOfEnum(cm.model) || (cm.responseModel && /-(none|minimal|low|medium|high|xhigh|max|ultra)$/.test(cm.responseModel) ? cm.responseModel : null);
      if (n && !/^gemini-pro-orchestrator/.test(n) && !/worker/.test(n)) effective = n;
    }
  }
  // 桌面口径（最后一次输入为准）：带 planExecuteConfig.executionModel = 计划-执行模式，桌面显示成该族的
  // 「Orchestrator (Carbon/Neon/Argon)」；只有 planModel/modelName 就是那个具体模型。
  const req = requestedOf(t.steps || []);
  let shownModel = effective || modelName || displayName || null;
  let shownEffort = effortOf(effective || modelName);
  if (req) {
    const planFull = nameOfEnum(req.planModel) || req.modelName || null;
    if (planFull) {
      if (req.exec) {
        shownModel = ORCH_BY_FAMILY[familyOfModel(planFull)] || planFull;
        shownEffort = effortOf(planFull) || effortOf(nameOfEnum(req.exec));
      } else {
        shownModel = planFull;
        shownEffort = effortOf(planFull);
      }
    }
  }
  const tc = (ex.cascadeConfig && ex.cascadeConfig.plannerConfig && ex.cascadeConfig.plannerConfig.toolConfig) || {};
  const permissionPreset = (tc.permissionConfig && tc.permissionConfig.effectivePermissionPreset) || null;
  const autoPolicy = (tc.runCommand && tc.runCommand.autoCommandConfig && tc.runCommand.autoCommandConfig.autoExecutionPolicy) || null;
  // 最后一次「用户发送」的时刻（毫秒）：用来判断桥里存的偏好是不是已经被桌面覆盖
  let lastUserAt = 0;
  for (const s of t.steps || []) {
    if (!s || s.type !== 'CORTEX_STEP_TYPE_USER_INPUT') continue;
    const at = Date.parse(((s.metadata || {}).createdAt) || '') || 0;
    if (at > lastUserAt) lastUserAt = at;
  }
  return { steps: t.steps || [], model: modelName || displayName, effective, shownModel, shownEffort, lastUserAt, displayName, status: r.status, permissionPreset, autoPolicy };
}

// 子代理会话的元数据（role 用来对回父会话里的 invoke_subagent 步）。
async function childMeta(cfg, conversationId) {
  try {
    const r = await lsRpc(cfg, 'GetConversationMetadata', { conversationId });
    const md = r.metadata || {};
    const spec = md.subagentSpec || {};
    return { role: spec.role || spec.typeName || '', typeName: spec.typeName || '', createdAt: md.createdAt || null };
  } catch {
    return { role: '', createdAt: null };
  }
}

const SIDE_Q_META_CACHE = new Map();
const SIDE_Q_META_MAX = 200;
const SIDE_Q_META_INFLIGHT = new Map();

function extractSideQuestionPrompt(step) {
  const ui = (step && step.userInput) || {};
  const joined = Array.isArray(ui.items)
    ? ui.items.reduce((acc, it) => {
      if (!it) return acc;
      const scName = it.item && it.item.slashCommand && it.item.slashCommand.info && it.item.slashCommand.info.name;
      const part = it.text || (it.chunk && it.chunk.value) || (scName ? `/${scName}` : '');
      if (!part) return acc;
      if (!acc) return part;
      return (/^\s/.test(part) || /\s$/.test(acc)) ? `${acc}${part}` : `${acc} ${part}`;
    }, '')
    : '';
  let raw = String(ui.userResponse || ui.text || joined || '');
  if (/# Files mentioned by the user:|<in-app-browser-context>|<user_context>/i.test(raw)) {
    const m = /\r?\n## My request:\r?\n/i.exec(raw);
    if (m) raw = raw.slice(m.index + m[0].length);
  }
  const clean = raw.replace(/\s+/g, ' ').trim();
  if (!clean) return '';
  return clean.length > 80 ? `${clean.slice(0, 80)}…` : clean;
}

function firstSideUserTitle(steps, startOffset = 0) {
  for (let i = Math.max(0, startOffset); i < (steps || []).length; i++) {
    const s = steps[i];
    if (!s || !String(s.type || '').endsWith('USER_INPUT') || !s.userInput) continue;
    const t = extractSideQuestionPrompt(s);
    if (t) return t;
  }
  return '';
}

async function resolveSideQuestionMeta(cfg, sideId) {
  if (!sideId) return null;
  const cached = SIDE_Q_META_CACHE.get(sideId);
  if (cached && cached.parentId && (cached.title || Date.now() - cached.at < 15000)) {
    SIDE_Q_META_CACHE.delete(sideId);
    SIDE_Q_META_CACHE.set(sideId, cached);
    return cached;
  }
  if (SIDE_Q_META_INFLIGHT.has(sideId)) return SIDE_Q_META_INFLIGHT.get(sideId);

  const p = (async () => {
    try {
      const r = await lsRpc(cfg, 'GetCascadeTrajectory', { cascadeId: sideId });
      const traj = (r && r.trajectory) || {};
      const refs = Array.isArray(traj.parentReferences) ? traj.parentReferences : [];
      const ref = refs.find(x => x && x.conversationId && x.conversationId !== sideId) || null;
      const parentId = ref ? String(ref.conversationId) : '';
      const forkStepIndex = (ref && Number.isFinite(Number(ref.stepIndex))) ? Number(ref.stepIndex) : null;
      const steps = Array.isArray(traj.steps) ? traj.steps : [];
      const startAt = forkStepIndex != null ? forkStepIndex + 1 : 0;
      let title = firstSideUserTitle(steps, startAt);
      if (!title && forkStepIndex != null && steps.length <= startAt) {
        const sr = await lsRpc(cfg, 'GetCascadeTrajectorySteps', { cascadeId: sideId, stepOffset: startAt }).catch(() => null);
        title = firstSideUserTitle((sr && sr.steps) || [], 0);
      }
      const val = { parentId, forkStepIndex, title, at: Date.now() };
      if (parentId) {
        SIDE_Q_META_CACHE.delete(sideId);
        SIDE_Q_META_CACHE.set(sideId, val);
        if (SIDE_Q_META_CACHE.size > SIDE_Q_META_MAX) {
          SIDE_Q_META_CACHE.delete(SIDE_Q_META_CACHE.keys().next().value);
        }
      }
      return val;
    } catch {
      return cached || null;
    } finally {
      SIDE_Q_META_INFLIGHT.delete(sideId);
    }
  })();
  SIDE_Q_META_INFLIGHT.set(sideId, p);
  return p;
}

// ───────────── 项目库：~/.gemini/config/projects/*.json 就是 Antigravity 的项目注册表 ─────────────
// 一个项目一个文件：{id, name, projectResources.resources[].gitFolder.folderUri, isWorkspaceOnly}。
// 会话要落进桌面左侧的项目树，必须带 projectEnvConfig:{projectId}；只给 workspaceUris 会掉进「项目外」。
function projectsDir() {
  return process.env.AGY_PROJECTS_DIR || path.join(require('os').homedir(), '.gemini', 'config', 'projects');
}
function absOfUri(u) {
  const s = String(u || '').replace(/^file:\/\//i, '');
  let dec = s;
  try { dec = decodeURIComponent(s); } catch { /* 不是百分号编码就保持原样 */ }
  return dec.replace(/^\/([a-zA-Z]:)/, '$1').replace(/\\/g, '/');
}
const PROJECTS_CACHE_TTL_MS = 8000;
let PROJECTS_CACHE = { dir: '', at: 0, dirMtimeMs: -1, list: null };

function invalidateProjectsCache() {
  PROJECTS_CACHE = { dir: '', at: 0, dirMtimeMs: -1, list: null };
}

function readProjects(force = false) {
  const dir = projectsDir();
  const now = Date.now();
  let dirMtimeMs = -1;
  try { dirMtimeMs = fs.statSync(dir).mtimeMs; } catch {
    PROJECTS_CACHE = { dir, at: now, dirMtimeMs: -1, list: [] };
    return [];
  }
  if (
    !force &&
    PROJECTS_CACHE.list &&
    PROJECTS_CACHE.dir === dir &&
    (now - PROJECTS_CACHE.at) < PROJECTS_CACHE_TTL_MS &&
    PROJECTS_CACHE.dirMtimeMs === dirMtimeMs
  ) {
    return PROJECTS_CACHE.list;
  }
  let names = [];
  try { names = fs.readdirSync(dir).filter(n => n.endsWith('.json') && !n.startsWith('.')); } catch { return []; }
  const out = [];
  for (const n of names) {
    const j = readJSON(path.join(dir, n), null);
    if (!j || !j.id) continue;
    const res = (j.projectResources && j.projectResources.resources) || [];
    const folder = res.map(r => (r.gitFolder && r.gitFolder.folderUri) || (r.folder && r.folder.folderUri) || '')
      .filter(Boolean).map(absOfUri)[0] || '';
    out.push({
      id: j.id,
      name: j.name || path.basename(folder) || j.id,
      folder,
      rootPaths: folder ? [folder] : [],
      isWorkspaceOnly: Boolean(j.isWorkspaceOnly),
      // sidecar 自己的伪项目（agentScriptItem 一类）不该出现在手机的项目树里
      isSidecar: Boolean(j.sidecar),
    });
  }
  PROJECTS_CACHE = { dir, at: now, dirMtimeMs, list: out };
  return out;
}
function projectFolder(projectId) {
  const p = readProjects().find(x => x.id === projectId);
  return p ? p.folder : '';
}
function projectForPath(abs) {
  const p0 = String(abs || '').replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
  if (!p0) return null;
  const hits = readProjects().filter(p => p.folder && (p0 === p.folder.toLowerCase() || p0.startsWith(`${p.folder.toLowerCase()}/`)));
  hits.sort((a, b) => b.folder.length - a.folder.length); // 嵌套仓库取最具体的那层
  return hits[0] || null;
}
// 目录第一次被用到时补一个项目文件，之后它在桌面里就是正经项目
function ensureProject(folder) {
  const abs = String(folder || '').replace(/\\/g, '/').replace(/\/+$/, '');
  if (!abs) return null;
  const found = projectForPath(abs);
  if (found) return found.id;
  const id = crypto.randomUUID();
  const doc = {
    id,
    name: path.basename(abs) || abs,
    projectResources: { resources: [{ gitFolder: { folderUri: uriOf(abs), defaultBranch: 'main' } }] },
    permissionGrants: { v2Migrated: true },
    settings: {},
    isWorkspaceOnly: false,
  };
  try {
    fs.mkdirSync(projectsDir(), { recursive: true });
    writeJSON(path.join(projectsDir(), `${id}.json`), doc);
    invalidateProjectsCache();
    log(`新建项目：${doc.name}（${id}）→ ${abs}`);
  } catch (e) {
    log(`新建项目失败：${e.message}`);
    return null;
  }
  return id;
}

// ───────────── 模型表：以语言服务 GetAvailableModels 为准（39 条，含枚举 id 与显示名） ─────────────
const MODEL_ORDER = [
  'gemini-4-neon', 'gemini-helium', 'gemini-4-hydrogen', 'gemini-4-carbon', 'gemini-4-argon', 'gemini-3.8-flash',
  'claude-opus-5-5', 'claude-sonnet-5-5', 'gemini-pro-orchestrator-neon', 'gemini-pro-orchestrator', 'gemini-pro-orchestrator-argon', 'gpt-oss-120b',
];
const EFFORT_ORDER = ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra'];
const MODEL_SKIP = /^(chat_|tab_|default|gemini-2\.5-|gemini-3\.1-flash-image|gemini-3\.8-flash-tiered|gemini-4-hydrogen-(sonar|tiered)|gemini-helium-(sonar|tiered)|gemini-flash-worker)/;

let MODEL_TABLE = { at: 0, models: {}, defaultId: null, bases: [] };
let MODEL_TABLE_INFLIGHT = null;

function invalidateModelTableCache() {
  MODEL_TABLE = { at: 0, models: {}, defaultId: null, bases: [] };
  MODEL_TABLE_INFLIGHT = null;
}

async function modelTable(cfg, force) {
  const now = Date.now();
  if (!force && MODEL_TABLE.bases.length && now - MODEL_TABLE.at < 300000) return MODEL_TABLE;
  if (!force && MODEL_TABLE_INFLIGHT) return MODEL_TABLE_INFLIGHT;
  const p = (async () => {
    try {
      const r = await lsRpc(cfg, 'GetAvailableModels', {});
      const root = r.response || r || {};
      const models = root.models || {};
      if (!Object.keys(models).length) return MODEL_TABLE;
      MODEL_TABLE = { at: Date.now(), models, defaultId: root.defaultAgentModelId || null, bases: basesFromTable(models, root.agentModelSorts) };
      log(`模型表：${Object.keys(models).length} 条 → ${MODEL_TABLE.bases.length} 个基础模型（默认 ${MODEL_TABLE.defaultId || '—'}）`);
    } catch (e) {
      log(`模型表获取失败：${e.message}`);
    } finally {
      if (MODEL_TABLE_INFLIGHT === p) MODEL_TABLE_INFLIGHT = null;
    }
    return MODEL_TABLE;
  })();
  MODEL_TABLE_INFLIGHT = p;
  return p;
}

// 显示名里的括号若是思维档位（High/Medium/Low…）就去掉；若是模型变体（Orchestrator (Carbon)）必须保留，
// 否则会出现三个都叫「Orchestrator」的选项，手机上根本分不清。
const EFFORT_WORD = /^(none|minimal|low|medium|high|xhigh|max|ultra)$/i;
function modelLabel(displayName, base) {
  const s = String(displayName == null ? '' : displayName).trim();
  const m = /^(.*?)\s*\(([^)]*)\)\s*$/.exec(s);
  if (m && EFFORT_WORD.test(m[2].trim())) return m[1].trim() || base;
  return s || base;
}

// gemini-4-hydrogen-high / -xhigh … 归到一个基础模型下，前端选 base + effort，发送时再拼完整 id
function basesFromTable(models, sorts) {
  const map = new Map();
  for (const [full, v] of Object.entries(models)) {
    if (!v || !v.displayName || MODEL_SKIP.test(full)) continue;
    const m = /^(.*)-(none|minimal|low|medium|high|xhigh|max|ultra)$/.exec(full);
    const base = m ? m[1] : full;
    const effort = m ? m[2] : '';
    let b = map.get(base);
    if (!b) {
      b = { id: base, label: modelLabel(v.displayName, base), efforts: [], enum: {}, full: {}, tag: '' };
      map.set(base, b);
    }
    // 2.34.0 起每个档位带 tagTitle（New / Notice），桌面用它做小徽标
    if (!b.tag && v.tagTitle) b.tag = String(v.tagTitle);
    if (effort) {
      if (!b.efforts.includes(effort)) b.efforts.push(effort);
      b.enum[effort] = v.model;
      b.full[effort] = full;
    } else {
      b.enum[''] = v.model;
      b.full[''] = full;
    }
  }
  const bases = [...map.values()].map(b => {
    b.efforts.sort((x, y) => EFFORT_ORDER.indexOf(x) - EFFORT_ORDER.indexOf(y));
    // 桌面菜单里每行的副标题就是该基础模型的默认档位（Gemini Helium 官方默认 High，其余默认 Medium）
    const def = b.id === 'gemini-helium' && b.efforts.includes('high') ? 'high'
      : b.efforts.includes('medium') ? 'medium'
        : b.efforts.includes('high') ? 'high'
          : (b.efforts[0] || '');
    const label = b.tag && !new RegExp(b.tag, 'i').test(b.label) ? `${b.label} · ${b.tag}` : b.label;
    return { ...b, label, defaultEffort: def };
  });
  // 给 Orchestrator 变体挂上所属族的档位（b.orch 标记：不带档位时仍走 orchestrator 路由）
  for (const b of bases) {
    const fam = ORCH_FAMILY_OF[b.id];
    if (!fam) continue;
    const f = bases.find(x => x.id === fam);
    if (!f) continue;
    b.orch = true;
    b.orchEnum = (b.enum && b.enum['']) || null;
    b.efforts = [...f.efforts];
    b.full = { ...f.full };
    b.enum = { ...f.enum, ...(b.orchEnum ? { '': b.orchEnum } : {}) };
    if (!b.defaultEffort) b.defaultEffort = f.defaultEffort;
  }
  // 顺序跟桌面一致：agentModelSorts 里各分组 modelIds 的先后（Recommended 最先）
  const orderIdx = new Map();
  for (const sort of (Array.isArray(sorts) ? sorts : [])) {
    for (const g of (sort.groups || [])) {
      for (const id of (g.modelIds || [])) {
        const b = bases.find(x => x.full && Object.values(x.full).includes(id)) || bases.find(x => x.id === id);
        if (!b) continue;
        const prev = orderIdx.get(b.id);
        const at = orderIdx.size;
        if (prev === undefined) orderIdx.set(b.id, at);
      }
    }
  }
  const rank = b => {
    const i = orderIdx.has(b.id) ? orderIdx.get(b.id) : Number.MAX_SAFE_INTEGER;
    const j = MODEL_ORDER.indexOf(b.id);
    return i !== Number.MAX_SAFE_INTEGER ? i : (j < 0 ? Number.MAX_SAFE_INTEGER - 1 : 1000 + j);
  };
  bases.sort((a, b) => rank(a) - rank(b));
  return bases;
}

function baseById(id) {
  return MODEL_TABLE.bases.find(b => b.id === id) || MODEL_BASES.find(m => m.id === id) || null;
}
// 完整模型名 → 语言服务的模型枚举（planModel）。未知组合退回学习表/兜底枚举。
// 枚举（MODEL_PLACEHOLDER_M427）→ 模型短名（gemini-4-carbon-high）
function nameOfEnum(enumId) {
  if (!enumId) return null;
  const models = MODEL_TABLE.models || {};
  for (const k of Object.keys(models)) {
    const v = models[k];
    if (v && v.model === enumId) return k;
  }
  return null;
}

async function resolveModel(cfg, want) {
  if (!want) return { modelName: null, planModel: null };
  await modelTable(cfg);
  const name = normalizeWant(want, null) || want;
  // Orchestrator：modelName 用变体 id（真正的路由），planModel 用变体枚举，
  // 档位拆到 planExecuteConfig.executionModel（实测这样发出去，Antigravity 会原样保留这三个字段）。
  const orchBase = baseById(modelBaseOf(name));
  if (orchBase && orchBase.orch) {
    const enumId = orchBase.orchEnum || (orchBase.enum && orchBase.enum['']) || null;
    if (enumId) {
      const fam = (MODEL_TABLE.bases || []).find(x => x.id === ORCH_FAMILY_OF[orchBase.id]) || null;
      // Orchestrator 的 plan&execute 必须带 executionModel（否则 enter_plan_mode 构造失败），
      // 所以没选档位时退回该族默认档位，而不是留空。
      const e = effortOf(name) || (fam && (fam.defaultEffort || (fam.efforts && fam.efforts[0]))) || 'medium';
      const exec = fam && fam.enum ? (fam.enum[e] || fam.enum[fam.defaultEffort] || null) : null;
      learnPlanModel(orchBase.id, enumId);
      return { modelName: orchBase.id, planModel: enumId, executeModel: exec || null };
    }
  }
  const direct = (MODEL_TABLE.models || {})[name];
  if (direct && direct.model) {
    learnPlanModel(name, direct.model);
    return { modelName: name, planModel: direct.model };
  }
  // 表里没有同名键时，按「base + 档位」在表里找：bases[].enum / full
  const b = (MODEL_TABLE.bases || []).find(x => x.id === name || (x.full && Object.values(x.full).includes(name)));
  if (b) {
    const e = effortOf(name);
    const enumId = (e && b.enum && b.enum[e]) || (b.enum && b.enum['']) || null;
    if (enumId) {
      learnPlanModel(name, enumId);
      return { modelName: name, planModel: enumId };
    }
  }
  const known = planModelMap()[name];
  if (known) return { modelName: name, planModel: known };
  return { modelName: name, planModel: PLAN_MODEL_FALLBACK };
}

// ───────────────────────── 写入链路：发消息 / 新建会话 ─────────────────────────
// Antigravity 的写接口在 language_server 的私有 proto 上，字段名从它自己的前端
// （http://127.0.0.1:<ui> /main.js）里读出来：
//   StartCascade            { cascadeId, source:'CORTEX_TRAJECTORY_SOURCE_CASCADE_CLIENT',
//                             workspaceUris:['file:///d%3A/...'], requestedModel:'MODEL_PLACEHOLDER_*' }
//   SendUserCascadeMessage  { cascadeId, items:[{ text }], cascadeConfig:{ plannerConfig:{ planModel, modelName, ... } } }
// cascadeConfig 必须带 planModel（缺了报 "plan model not specified"），所以按会话自己的配置取，
// 取不到就用最近一条轨迹的配置当模板。

const PLAN_MODEL_FALLBACK = 'MODEL_PLACEHOLDER_M427'; // 本机 gemini-4-carbon-* 的 plan model 枚举
let TEMPLATE = { at: 0, cascadeConfig: null };

function planModelMap() {
  return readJSON(P.models(), {});
}
function learnPlanModel(modelName, planModel) {
  if (!modelName || !planModel) return;
  const map = planModelMap();
  if (map[modelName] === planModel) return;
  map[modelName] = planModel;
  try { writeJSON(P.models(), map); } catch { /* 只读目录时忽略 */ }
}
function planModelFor(modelName) {
  const map = planModelMap();
  if (modelName && map[modelName]) return map[modelName];
  if (modelName && /carbon/i.test(modelName)) return PLAN_MODEL_FALLBACK;
  return null;
}

// ── 前端偏好（模型/思维档位/权限档）：持久化到 prefs.json，send 时真正下发 ──
function prefsMap() {
  return readJSON(P.prefs(), {});
}
function prefsOf(threadId) {
  const all = prefsMap();
  return { ...(all._default || {}), ...(threadId ? all[threadId] || {} : {}) };
}
function savePrefs(threadId, patch) {
  const all = prefsMap();
  const key = threadId || '_default';
  const cur = { ...(all[key] || {}) };
  for (const [k, v] of Object.entries(patch || {})) if (v !== undefined) cur[k] = v;
  cur.at = Date.now(); // 记录写入时刻：轨迹里更晚的一次发送说明桌面把它改掉了，这份偏好就作废
  all[key] = cur;
  try { writeJSON(P.prefs(), all); } catch { /* 只读目录时忽略 */ }
  return cur;
}
// 前端只给基础模型 + 思维档位，这里拼成 Antigravity 认的完整 id（gemini-4-carbon + high → gemini-4-carbon-high）
// 「基础名 / 完整名」统一成语言服务认识的完整模型名（gemini-4-neon-xhigh）。
// 必须优先用真表：2.34.0 新增的 gemini-4-neon 不在静态 MODEL_BASES 里，
// 之前只查静态表 → 返回裸 base 名（无档位）→ resolveModel 拿不到 planModel → 落回 M427(carbon)。
function normalizeWant(name, effort) {
  const s = String(name == null ? '' : name).trim();
  if (!s) return null;
  const bases = MODEL_TABLE.bases || [];
  const findBase = id => bases.find(b => b.id === id) || MODEL_BASES.find(b => b.id === id) || null;
  const withEffort = (b, e) => {
    const f = b && b.full ? b.full[e] : null;
    if (f) return f;
    if (b && b.efforts && b.efforts.length && b.efforts.includes(e)) return `${b.id}-${e}`;
    return null;
  };
  const direct = findBase(s);
  if (direct) {
    // Orchestrator：协议上只有三个变体（M667/M681/M537），没有「思维档位」这一维。
    // 档位在这里的含义是「执行模型用该族的哪一档」，合成 gemini-pro-orchestrator-neon-high，
    // 由 resolveModel 拆成 planModel=M537 + planExecuteConfig.executionModel=M534。
    if (direct.orch) {
      const e = effort && direct.efforts && direct.efforts.includes(effort) ? effort : null;
      return e ? `${direct.id}-${e}` : direct.id;
    }
    if (!direct.efforts || !direct.efforts.length) return direct.id;
    const e = effort && direct.efforts.includes(effort) ? effort : direct.defaultEffort;
    return withEffort(direct, e) || s;
  }
  const m = /^(.*)-(none|minimal|low|medium|high|xhigh|max|ultra)$/.exec(s);
  if (m) {
    const b0 = findBase(m[1]);
    if (b0 && b0.orch) return `${b0.id}-${m[2]}`;
    const b = b0;
    const e = effort && b && b.efforts && b.efforts.includes(effort) ? effort : m[2];
    return (b && withEffort(b, e)) || s;
  }
  return s;
}
function fullModelOf(baseOrFull, effort) {
  return normalizeWant(baseOrFull, effort);
}
function modelBaseOf(full) {
  const s = String(full == null ? '' : full);
  if (!s) return null;
  // 先看语言服务的真表：base id 完全相同，或该 base 的某个“完整 id”就是 s。
  // 顺序很重要——orchestrator-neon / orchestrator-argon 本身就是 base，
  // 若先做 gemini-pro-orchestrator 的前缀匹配会把它们错认成 base「Orchestrator」。
  const table = MODEL_TABLE.bases || [];
  const exact = table.find(b => b.id === s || Object.values(b.full || {}).includes(s));
  if (exact) return exact.id;
  const dyn = table.find(b => s.startsWith(`${b.id}-`) && EFFORT_SUFFIX.test(s));
  if (dyn) return dyn.id;
  const known = MODEL_BASES.find(m => s === m.id || (s.startsWith(`${m.id}-`) && EFFORT_SUFFIX.test(s)));
  if (known) return known.id;
  const m = /^(.*)-(none|minimal|low|medium|high|xhigh|max|ultra)$/.exec(s);
  return (m ? m[1] : s) || null;
}
function effortOf(full, fallback) {
  const m = EFFORT_SUFFIX.exec(String(full == null ? '' : full));
  return m ? m[1] : (fallback || null);
}
// 把 Codey 前端的 4 档权限落到 Antigravity 的 toolConfig（与它自己前端 RC 预设表同值）
// 模板从别的会话克隆过来时可能带着「计划-执行」组件（enter_plan_mode / plan_mode_gate 等）。
// 桌面在普通模型下根本没有这些组件；带着它们会要求 plan_execute_config.execution_model，
// 缺了就整轮失败，有了一跑命令又被 plan_mode_gate 拦成「先交计划」。所以普通模型一律剥掉。
const PLAN_MODE_NAMES = /^(enter_plan_mode|exit_plan_mode|plan_mode_gate|plan_mode_review)$/;
const PLAN_MODE_SECTION = /^plan_execute_protocol$/;
function stripPlanMode(pc) {
  const dm = pc.declarativeMixinConfig;
  if (!dm || typeof dm !== 'object') return;
  for (const k of ['tools', 'preToolHooks', 'preInvocationHooks', 'postInvocationHooks', 'postToolHooks', 'stopHooks', 'toolDecorators']) {
    if (Array.isArray(dm[k])) dm[k] = dm[k].filter(x => !PLAN_MODE_NAMES.test(String((x && (x.name || x.builtinName)) || '')));
  }
  if (Array.isArray(dm.promptSections)) dm.promptSections = dm.promptSections.filter(x => !PLAN_MODE_SECTION.test(String((x && (x.builtinName || x.name)) || '')));
}
// 从一份 cascadeConfig 里推断它当时用的档位（用于前端没给 mode 的情况）。
function modeOfConf(conf) {
  const pc = (conf && conf.plannerConfig) || {};
  const perm = (pc.toolConfig && pc.toolConfig.permissionConfig) || {};
  return PRESET_TO_MODE[perm.effectivePermissionPreset] || null;
}

function applyPermission(conf, mode) {
  const p = PERMISSION_PRESETS[mode];
  if (!p) {
    // 没有档位信息时，至少要清掉上一次配置里继承来的宽泛 deny——
    // 否则这个会话会被那条旧规则永久挡死（用户反馈"放行 niu 之后还是不行"）。
    const pc0 = conf.plannerConfig || (conf.plannerConfig = {});
    const tf0 = pc0.toolConfig || (pc0.toolConfig = {});
    const perm0 = tf0.permissionConfig || (tf0.permissionConfig = {});
    const g0 = perm0.effectiveGrants;
    if (g0 && typeof g0 === 'object') {
      const broad = /^(?:command|unsandboxed)\s*\(\s*\*\s*\)$|^\*$/;
      const allow0 = Array.isArray(g0.allow) ? g0.allow : [];
      const deny0 = (Array.isArray(g0.deny) ? g0.deny : []).filter(x => !broad.test(String(x)));
      for (const k of ['command(*)', 'unsandboxed(*)']) if (!allow0.includes(k)) allow0.push(k);
      g0.allow = allow0;
      g0.deny = deny0;
    }
    return conf;
  }
  const pc = conf.plannerConfig || (conf.plannerConfig = {});
  const tf = pc.toolConfig || (pc.toolConfig = {});
  const perm = tf.permissionConfig || (tf.permissionConfig = {});
  perm.effectivePermissionPreset = p.preset;
  if (typeof p.sandbox === 'boolean') tf.enableTerminalSandbox = p.sandbox;
  // 始终保持 autoAllowAllInteractions = false（与桌面端 Turbo 一致）：
  // 命令/文件自动放行已由 effectivePermissionPreset + autoExecutionPolicy + effectiveGrants 生效，
  // 设为 true 会导致 ask_question 被 LS 在毫秒级直接空答跳过，用户无法作答。
  tf.autoAllowAllInteractions = false;
  const rc = tf.runCommand || (tf.runCommand = {});
  rc.forceDisable = mode === 'read-only';
  if (typeof p.sandbox === 'boolean') rc.enableTerminalSandbox = p.sandbox;
  rc.autoCommandConfig = rc.autoCommandConfig || {};
  rc.autoCommandConfig.autoExecutionPolicy = p.auto;
  // 老的 deny 规则会盖过新预设，按档位就地修正（只动 command 相关项）
  const grants = perm.effectiveGrants;
  if (grants && typeof grants === 'object') {
    const list = k => (Array.isArray(grants[k]) ? grants[k].filter(g => !/^(?:command|unsandboxed)\(/.test(String(g))) : []);
    grants.allow = list('allow');
    grants.deny = list('deny');
    if (p.allowAll) {
      grants.allow.push('command(*)', 'unsandboxed(*)');
    } else {
      grants.deny.push('command(*)');
    }
  }
  return conf;
}

// 会话自己跑过之后，GetCascadeTrajectory 里带着它这份 cascadeConfig，直接拿来复用最稳。
async function threadConfig(cfg, cascadeId) {
  try {
    const r = await lsRpc(cfg, 'GetCascadeTrajectory', { cascadeId });
    const ex = ((r.trajectory || {}).executorMetadatas || [])[0] || {};
    const conf = ex.cascadeConfig;
    const pc = (conf || {}).plannerConfig;
    if (pc && pc.planModel) {
      learnPlanModel(pc.modelName, pc.planModel);
      return JSON.parse(JSON.stringify(conf));
    }
  } catch { /* 新会话还没有 executor 元数据 */ }
  return null;
}

async function templateConfig(cfg) {
  if (TEMPLATE.cascadeConfig && Date.now() - TEMPLATE.at < 10 * 60 * 1000) return JSON.parse(JSON.stringify(TEMPLATE.cascadeConfig));
  let threads = [];
  try { threads = (await listThreads(cfg, 12)) || []; } catch { /* ignore */ }
  for (const t of threads) {
    const conf = await threadConfig(cfg, t.id);
    if (conf) { TEMPLATE = { at: Date.now(), cascadeConfig: conf }; return JSON.parse(JSON.stringify(conf)); }
  }
  return null;
}

// ───────────────────── 原生斜杠命令与 MCP Prompt（缓存 + 结构化发送） ─────────────────────

const SLASH_CMD_TTL_MS = 60 * 1000;
const SLASH_CMD_CACHE = new Map(); // cacheKey -> { at, promise, fullList, publicList }

function invalidateSlashCmdCache() {
  SLASH_CMD_CACHE.clear();
}

function normalizeSlashType(rawType) {
  const rt = String(rawType || '').toUpperCase();
  if (rt === 'SLASH_COMMAND_TYPE_SYSTEM' || rt === 'SYSTEM') return 'system';
  if (rt === 'SLASH_COMMAND_TYPE_MCP' || rt === 'MCP' || rt === 'MCP_PROMPT') return 'mcp';
  if (rt === 'SLASH_COMMAND_TYPE_WORKFLOW' || rt === 'WORKFLOW') return 'workflow';
  if (rt === 'SLASH_COMMAND_TYPE_SKILL' || rt === 'SKILL') return 'skill';
  return 'skill';
}

function slashTypePriority(type) {
  if (type === 'system') return 0;
  if (type === 'mcp') return 1;
  if (type === 'skill') return 2;
  if (type === 'workflow') return 3;
  return 4;
}

function mergeAndNormalizeSlashCommands(rawCmds, rawPrompts) {
  const byKey = new Map();
  let order = 0;
  const put = entry => {
    const key = entry.publicItem.name.toLowerCase();
    const prev = byKey.get(key);
    if (!prev || entry.priority < prev.priority) byKey.set(key, entry);
  };
  for (const raw of Array.isArray(rawCmds) ? rawCmds : []) {
    if (!raw || typeof raw !== 'object') continue;
    const info = (raw.info && typeof raw.info === 'object') ? raw.info : raw;
    const name = String(info.name || raw.name || raw.title || '').trim().replace(/^\/+/, '');
    if (!name) continue;
    const rawType = String(info.type || raw.type || '').trim();
    const type = normalizeSlashType(rawType);
    const pluginName = (info.plugin && typeof info.plugin === 'object' && typeof info.plugin.name === 'string')
      ? info.plugin.name.trim() : '';
    const source = type === 'system' ? 'system' : type === 'mcp' ? 'mcp' : (pluginName || type);
    const publicItem = {
      name,
      title: String(raw.title || info.title || name).trim() || name,
      description: String(raw.description || info.description || '').trim(),
      type,
      rawType,
      icon: String(info.icon || raw.icon || '').trim(),
      source,
      mcpServer: null,
      mcpPromptName: null,
      arguments: [],
    };
    put({ publicItem, info, mcpPrompt: null, priority: slashTypePriority(type), order: order++ });
  }
  for (const p of Array.isArray(rawPrompts) ? rawPrompts : []) {
    if (!p || typeof p !== 'object') continue;
    const serverName = String(p.serverName || '').trim();
    const promptName = String(p.name || '').trim();
    if (!serverName || !promptName) continue;
    const fullName = `mcp:${serverName}:${promptName}`;
    const args = Array.isArray(p.arguments)
      ? p.arguments.map(a => ({
        name: String((a && a.name) || '').trim(),
        description: String((a && a.description) || '').trim(),
        required: Boolean(a && a.required),
      })).filter(a => a.name)
      : [];
    const publicItem = {
      name: fullName,
      title: String(p.title || fullName).trim() || fullName,
      description: String(p.description || '').trim(),
      type: 'mcp',
      rawType: 'MCP_PROMPT',
      icon: 'mcp',
      source: 'mcp',
      mcpServer: serverName,
      mcpPromptName: promptName,
      arguments: args,
    };
    put({
      publicItem,
      info: null,
      mcpPrompt: { serverName, name: promptName, title: publicItem.title, description: publicItem.description, arguments: args },
      priority: 1,
      order: order++,
    });
  }
  const fullList = [...byKey.values()].sort((a, b) => (a.priority - b.priority) || (a.order - b.order));
  return { fullList, publicList: fullList.map(x => x.publicItem) };
}

async function buildSlashCascadeConfig(cfg, threadId) {
  let conf = null;
  if (threadId) conf = await threadConfig(cfg, threadId).catch(() => null);
  if (!conf) conf = await templateConfig(cfg).catch(() => null);
  if (!conf || typeof conf !== 'object') conf = { plannerConfig: {} };
  const pc = (conf.plannerConfig && typeof conf.plannerConfig === 'object') ? conf.plannerConfig : (conf.plannerConfig = {});
  if (!pc.planModel) pc.planModel = PLAN_MODEL_FALLBACK;
  return conf;
}

async function resolveSlashWorkspaceUris(cfg, opts = {}) {
  const out = [];
  const addUri = u => {
    const s = String(u || '').trim();
    if (!s) return;
    const normalized = /^file:\/\//i.test(s) ? s : uriOf(s);
    if (normalized && !out.includes(normalized)) out.push(normalized);
  };
  if (Array.isArray(opts.workspaceUris)) {
    for (const u of opts.workspaceUris) addUri(u);
  }
  const rawPath = String(opts.cwd || opts.path || '').trim();
  if (rawPath) addUri(rawPath);
  const pid = String(opts.projectId || '').trim();
  if (!out.length && pid && pid !== 'outside-of-project') {
    const pf = projectFolder(pid);
    if (pf) addUri(pf);
  }
  const tid = String(opts.threadId || '').trim();
  if (!out.length && tid) {
    const trajRes = await cachedAllTrajectories(cfg).catch(() => null);
    const s = trajRes && trajRes.trajectorySummaries && trajRes.trajectorySummaries[tid];
    if (s) {
      if (Array.isArray(s.workspaces)) {
        for (const w of s.workspaces) {
          if (w && w.workspaceFolderAbsoluteUri) addUri(w.workspaceFolderAbsoluteUri);
          else if (w && w.gitRootAbsoluteUri) addUri(w.gitRootAbsoluteUri);
        }
      }
      const md = s.trajectoryMetadata || {};
      if (!out.length && md.projectId && md.projectId !== 'outside-of-project') {
        const pf = projectFolder(md.projectId);
        if (pf) addUri(pf);
      }
    }
  }
  return out;
}

async function fetchSlashCommandsRaw(cfg, threadId, workspaceUris = []) {
  const cascadeConfig = await buildSlashCascadeConfig(cfg, threadId);
  const wsList = Array.isArray(workspaceUris) ? workspaceUris.filter(Boolean) : [];
  const fetchSlash = async () => {
    const body = { cascadeConfig };
    if (threadId) body.cascadeId = threadId;
    if (wsList.length) body.workspaceUris = wsList;
    try {
      return await lsRpc(cfg, 'GetSlashCommands', body);
    } catch (e) {
      if (threadId) {
        const fallbackBody = wsList.length ? { cascadeConfig, workspaceUris: wsList } : { cascadeConfig };
        return lsRpc(cfg, 'GetSlashCommands', fallbackBody);
      }
      throw e;
    }
  };
  const [slashRes, mcpRes] = await Promise.all([
    fetchSlash().then(val => ({ ok: true, val })).catch(err => ({ ok: false, err })),
    lsRpc(cfg, 'ListMcpPrompts', {}).catch(() => ({ prompts: [] })),
  ]);
  const rawCmds = slashRes.ok
    ? (Array.isArray(slashRes.val && slashRes.val.commands) ? slashRes.val.commands
      : (Array.isArray(slashRes.val && slashRes.val.slashCommands) ? slashRes.val.slashCommands : []))
    : [];
  const rawPrompts = Array.isArray(mcpRes && mcpRes.prompts) ? mcpRes.prompts
    : (Array.isArray(mcpRes && mcpRes.mcpPrompts) ? mcpRes.mcpPrompts : []);
  return { slashOk: slashRes.ok, slashErr: slashRes.ok ? null : slashRes.err, ...mergeAndNormalizeSlashCommands(rawCmds, rawPrompts) };
}

async function getSlashCommandEntries(cfg, opts = {}) {
  const threadId = String((opts && opts.threadId) || '').trim();
  const force = Boolean(opts && (opts.force || opts.refresh));
  const workspaceUris = await resolveSlashWorkspaceUris(cfg, opts);
  const key = `${threadId || '_default'}|${workspaceUris.join(',')}`;
  const now = Date.now();
  let slot = SLASH_CMD_CACHE.get(key);
  if (!force && slot && slot.fullList && now - slot.at < SLASH_CMD_TTL_MS) {
    return slot;
  }
  if (!force && slot && slot.promise) {
    return slot.promise;
  }
  const staleSlot = slot && slot.fullList ? slot : null;
  if (!slot) {
    slot = { at: 0, promise: null, fullList: null, publicList: null };
    SLASH_CMD_CACHE.set(key, slot);
  }
  const p = fetchSlashCommandsRaw(cfg, threadId, workspaceUris)
    .then(res => {
      if (!res.slashOk) {
        log(`GetSlashCommands 失败：${res.slashErr ? res.slashErr.message : 'unknown'}`);
        slot.promise = null;
        if (staleSlot) return staleSlot;
        return { at: Date.now(), promise: null, fullList: res.fullList, publicList: res.publicList };
      }
      const fresh = { at: Date.now(), promise: null, fullList: res.fullList, publicList: res.publicList };
      SLASH_CMD_CACHE.delete(key);
      SLASH_CMD_CACHE.set(key, fresh);
      if (SLASH_CMD_CACHE.size > 24) SLASH_CMD_CACHE.delete(SLASH_CMD_CACHE.keys().next().value);
      return fresh;
    })
    .catch(err => {
      slot.promise = null;
      if (staleSlot) return staleSlot;
      throw err;
    });
  slot.promise = p;
  return p;
}

async function getSlashCommands(cfg, opts = {}) {
  const entry = await getSlashCommandEntries(cfg, opts);
  return Array.isArray(entry && entry.publicList) ? entry.publicList : [];
}

function parseMcpPromptArgs(argDefs, restText) {
  const cleanRest = String(restText || '').trim();
  if (!cleanRest) return { argsObj: {}, extraText: '' };
  const defs = Array.isArray(argDefs) ? argDefs.filter(a => a && a.name) : [];
  if (!defs.length) return { argsObj: {}, extraText: cleanRest };
  if (defs.length === 1) {
    const k = defs[0].name;
    const prefixRe = new RegExp(`^${k.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s*=\\s*(.*)$`, 's');
    const m = prefixRe.exec(cleanRest);
    const rawVal = m ? m[1].trim() : cleanRest;
    const unquoted = /^(['"])(.*)\1$/s.test(rawVal) ? rawVal.slice(1, -1) : rawVal;
    return { argsObj: { [k]: unquoted }, extraText: '' };
  }
  const known = new Set(defs.map(d => d.name));
  const argsObj = {};
  let matchedAny = false;
  const leftover = cleanRest.replace(/(?:^|\s)([a-zA-Z0-9_-]+)=(?:"([^"]*)"|'([^']*)'|(\S+))/g, (full, k, dq, sq, bare) => {
    if (!known.has(k)) return full;
    matchedAny = true;
    argsObj[k] = dq !== undefined ? dq : (sq !== undefined ? sq : bare);
    return '';
  }).trim();
  if (!matchedAny) return { argsObj: { [defs[0].name]: cleanRest }, extraText: '' };
  return { argsObj, extraText: leftover };
}

function synthMcpEntry(explicit) {
  if (!explicit || typeof explicit !== 'object') return null;
  const srv = String(explicit.mcpServer || '').trim();
  const nm = String(explicit.mcpPromptName || '').trim();
  if (!srv || !nm) return null;
  const fullName = String(explicit.name || `mcp:${srv}:${nm}`).trim().replace(/^\/+/, '');
  return {
    publicItem: { name: fullName, type: 'mcp', mcpServer: srv, mcpPromptName: nm, arguments: [] },
    info: null,
    mcpPrompt: { serverName: srv, name: nm, arguments: [] },
  };
}

async function resolveSlashCommandForSend(cfg, cascadeId, clean, explicitSlashCmd, slashOpts = {}) {
  const text = String(clean || '');
  const hasSlashPrefix = text.startsWith('/');
  const explicitName = explicitSlashCmd && typeof explicitSlashCmd === 'object'
    ? String(explicitSlashCmd.name || '').trim().replace(/^\/+/, '') : '';
  if (!hasSlashPrefix && !explicitName) return null;

  const slot = await getSlashCommandEntries(cfg, {
    threadId: cascadeId,
    workspaceUris: slashOpts && slashOpts.workspaceUris,
    projectId: slashOpts && slashOpts.projectId,
    cwd: slashOpts && slashOpts.cwd,
  }).catch(() => null);
  const fullList = (slot && Array.isArray(slot.fullList)) ? slot.fullList : [];
  const byLen = fullList.slice().sort((a, b) => b.publicItem.name.length - a.publicItem.name.length);

  if (hasSlashPrefix) {
    for (const e of byLen) {
      const nm = e.publicItem.name;
      if (!nm || text.length < 1 + nm.length) continue;
      if (text.slice(1, 1 + nm.length).toLowerCase() !== nm.toLowerCase()) continue;
      const nextCh = text[1 + nm.length];
      if (nextCh !== undefined && !/\s/.test(nextCh)) continue;
      return { entry: e, restText: text.slice(1 + nm.length).trim() };
    }
    if (explicitName && text.slice(1, 1 + explicitName.length).toLowerCase() === explicitName.toLowerCase()) {
      const nextCh = text[1 + explicitName.length];
      if (nextCh === undefined || /\s/.test(nextCh)) {
        const syn = synthMcpEntry(explicitSlashCmd);
        if (syn) return { entry: syn, restText: text.slice(1 + explicitName.length).trim() };
      }
    }
    return null;
  }

  const hit = fullList.find(e => e.publicItem.name.toLowerCase() === explicitName.toLowerCase())
    || synthMcpEntry(explicitSlashCmd);
  return hit ? { entry: hit, restText: text.trim() } : null;
}

async function buildSlashItemsForSend(cfg, cascadeId, clean, msgText, explicitSlashCmd, slashOpts = {}) {
  const matched = await resolveSlashCommandForSend(cfg, cascadeId, clean, explicitSlashCmd, slashOpts);
  if (!matched) return { items: [{ text: msgText }], isStructured: false, matchedName: null };
  const { entry, restText } = matched;
  if (entry.info && entry.publicItem.type !== 'mcp') {
    const items = [
      { item: { slashCommand: { info: entry.info } } },
      ...(restText ? [{ text: ' ' + restText }] : []),
    ];
    return { items, isStructured: true, matchedName: entry.publicItem.name };
  }
  if (entry.publicItem.type === 'mcp' && entry.mcpPrompt) {
    const { serverName, name: promptName, arguments: argDefs } = entry.mcpPrompt;
    const { argsObj, extraText } = parseMcpPromptArgs(argDefs, restText);
    try {
      const r = await lsRpc(cfg, 'GetMcpPrompt', { serverName, name: promptName, arguments: argsObj });
      const expanded = (Array.isArray(r && r.messages) ? r.messages : [])
        .map(m => {
          if (!m) return '';
          if (typeof m.text === 'string') return m.text;
          if (m.content && typeof m.content.text === 'string') return m.content.text;
          if (typeof m.content === 'string') return m.content;
          return '';
        })
        .filter(Boolean)
        .join('\n\n')
        .trim();
      if (expanded) {
        const finalText = extraText ? `${expanded}\n\n${extraText}` : expanded;
        return { items: [{ text: finalText }], isStructured: true, matchedName: entry.publicItem.name };
      }
    } catch (e) {
      log(`GetMcpPrompt(${serverName}:${promptName}) 失败，回退纯文本发送：${e.message}`);
    }
    return { items: [{ text: msgText }], isStructured: false, matchedName: entry.publicItem.name };
  }
  return { items: [{ text: msgText }], isStructured: false, matchedName: entry.publicItem.name };
}

// 'D:\projects\x' / 'd:/projects/x' / 'file:///d%3A/projects/x' → 'file:///d%3A/projects/x'
function uriOf(p) {
  if (!p) return null;
  let s = String(p).trim().replace(/\\/g, '/');
  if (/^file:\/\//i.test(s)) return s;
  s = s.replace(/^\/+/, '');
  const m = /^([a-zA-Z]):(.*)$/.exec(s);
  if (m) return `file:///${m[1].toLowerCase()}%3A${m[2]}`;
  return `file:///${s}`;
}

function uploadsDir() {
  const d = path.join(DATA, 'uploads');
  try { fs.mkdirSync(d, { recursive: true }); } catch { /* ignore */ }
  return d;
}

// 默认不设硬上限（0 = 仅受宿主机可用磁盘余量保护）；若显式设置 AGY_MAX_UPLOAD_MB > 0 则按其限流
const MAX_UPLOAD_FILE_BYTES = (() => {
  const raw = Number(process.env.AGY_MAX_UPLOAD_MB);
  return (Number.isFinite(raw) && raw > 0) ? Math.round(raw * 1024 * 1024) : 0;
})();
const UPLOAD_MIN_FREE_BYTES = 512 * 1024 * 1024;
const UPLOAD_CHUNK_SIZE = 4 * 1024 * 1024;
const UPLOAD_MAX_SINGLE_CHUNK_BYTES = 16 * 1024 * 1024;
const UPLOAD_SESSION_TTL_MS = 2 * 60 * 60 * 1000;
const CHUNK_UPLOADS = new Map();
const UPLOAD_TICKET_TTL_MS = 15 * 60 * 1000;
const UPLOAD_TICKET_MAX_LIFE_MS = 2 * 60 * 60 * 1000;
const UPLOAD_TICKETS = new Map();

function pruneExpiredUploadTickets(now = Date.now()) {
  for (const [key, rec] of UPLOAD_TICKETS.entries()) {
    if (!rec || !(now < rec.expiresAt && now < rec.maxExpiresAt)) {
      UPLOAD_TICKETS.delete(key);
    }
  }
}

function issueUploadTicket() {
  const now = Date.now();
  pruneExpiredUploadTickets(now);
  const ticket = crypto.randomBytes(32).toString('hex');
  const rec = {
    ticket,
    createdAt: now,
    expiresAt: now + UPLOAD_TICKET_TTL_MS,
    maxExpiresAt: now + UPLOAD_TICKET_MAX_LIFE_MS,
  };
  UPLOAD_TICKETS.set(ticket, rec);
  return {
    ticket,
    expiresAt: rec.expiresAt,
    chunkSize: UPLOAD_CHUNK_SIZE,
    maxBytes: MAX_UPLOAD_FILE_BYTES,
  };
}

function verifyUploadTicket(rawTicket, { touch = true } = {}) {
  const t = String(rawTicket || '').trim();
  if (!t) return null;
  const rec = UPLOAD_TICKETS.get(t);
  if (!rec) return null;
  const now = Date.now();
  if (!(now < rec.expiresAt && now < rec.maxExpiresAt)) {
    UPLOAD_TICKETS.delete(t);
    return null;
  }
  if (touch) {
    rec.expiresAt = Math.min(rec.maxExpiresAt, now + UPLOAD_TICKET_TTL_MS);
  }
  return rec;
}

function isUploadTicketRoute(method, route) {
  const m = String(method || '').toUpperCase();
  const r = String(route || '');
  if (m === 'GET' && r === '/api/v2/uploads/ping') return true;
  if (m === 'POST' && r === '/api/v2/uploads') return true;
  if (m === 'POST' && r === '/api/v2/uploads/init') return true;
  if (m === 'POST' && /^\/api\/v2\/uploads\/([a-f0-9_-]{8,64})\/chunk$/i.test(r)) return true;
  if (m === 'POST' && /^\/api\/v2\/uploads\/([a-f0-9_-]{8,64})\/complete$/i.test(r)) return true;
  if (m === 'DELETE' && /^\/api\/v2\/uploads\/([a-f0-9_-]{8,64})$/i.test(r)) return true;
  return false;
}

function sanitizeUploadFilename(rawName) {
  const base = path.basename(String(rawName || 'file.bin').replace(/\\/g, '/'))
    .replace(/[\x00-\x1f\x7f<>:"|?*]/g, '_')
    .replace(/^\.+/, '')
    .trim();
  const clean = base || 'file.bin';
  if (clean.length <= 100) return clean;
  const ext = path.extname(clean).slice(0, 20);
  const stem = clean.slice(0, Math.max(1, 100 - ext.length));
  return `${stem}${ext}`;
}

function formatUploadSize(bytes) {
  const n = Number(bytes) || 0;
  if (n >= 1024 * 1024 * 1024) return `${(n / (1024 * 1024 * 1024)).toFixed(2)} GB`;
  if (n >= 1024 * 1024) return `${(n / (1024 * 1024)).toFixed(1)} MB`;
  if (n >= 1024) return `${Math.round(n / 1024)} KB`;
  return `${n} B`;
}

function checkUploadDiskSpace(dir, expectedBytes = 0) {
  if (typeof fs.statfsSync !== 'function') return;
  let st;
  try { st = fs.statfsSync(dir); } catch { return; }
  const avail = Number(st.bavail) * Number(st.bsize);
  if (!Number.isFinite(avail) || avail <= 0) return;
  const need = Math.max(0, Number(expectedBytes) || 0) + UPLOAD_MIN_FREE_BYTES;
  if (avail < need) {
    const err = new Error(`宿主机磁盘可用空间不足（剩余 ${formatUploadSize(avail)}，需预留至少 512 MB）`);
    err.statusCode = 507;
    throw err;
  }
}

function pruneStaleChunkUploads(now = Date.now()) {
  for (const [id, sess] of CHUNK_UPLOADS.entries()) {
    if (!sess || now - (sess.updatedAt || sess.createdAt || 0) > UPLOAD_SESSION_TTL_MS) {
      CHUNK_UPLOADS.delete(id);
      if (sess && sess.tmpPath) {
        try { fs.unlinkSync(sess.tmpPath); } catch { /* ignore */ }
      }
    }
  }
}

function initChunkUpload({ name, mime, size }) {
  pruneStaleChunkUploads();
  const dir = uploadsDir();
  const safeName = sanitizeUploadFilename(name);
  const cleanMime = String(mime || 'application/octet-stream').split(';')[0].trim() || 'application/octet-stream';
  const expectedSize = Number(size);
  if (!Number.isFinite(expectedSize) || expectedSize < 0) {
    const err = new Error('无效的文件大小');
    err.statusCode = 400;
    throw err;
  }
  if (expectedSize === 0) {
    const err = new Error('上传文件为空');
    err.statusCode = 400;
    throw err;
  }
  if (MAX_UPLOAD_FILE_BYTES > 0 && expectedSize > MAX_UPLOAD_FILE_BYTES) {
    const err = new Error(`文件超过上限（最大 ${Math.round(MAX_UPLOAD_FILE_BYTES / (1024 * 1024))} MB）`);
    err.statusCode = 413;
    throw err;
  }
  checkUploadDiskSpace(dir, expectedSize);
  const uploadId = crypto.randomBytes(12).toString('hex');
  const tmpPath = path.join(dir, `.chunk-${uploadId}.part`);
  fs.writeFileSync(tmpPath, Buffer.alloc(0));
  const now = Date.now();
  CHUNK_UPLOADS.set(uploadId, {
    id: uploadId,
    name: safeName,
    mime: cleanMime,
    expectedSize,
    received: 0,
    tmpPath,
    hash: crypto.createHash('sha256'),
    createdAt: now,
    updatedAt: now,
    busy: false,
  });
  return { uploadId, chunkSize: UPLOAD_CHUNK_SIZE, name: safeName, mime: cleanMime, size: expectedSize };
}

function appendChunkUpload(uploadId, offset, req) {
  return new Promise((resolve, reject) => {
    const id = String(uploadId || '').trim();
    const sess = CHUNK_UPLOADS.get(id);
    if (!sess) {
      const err = new Error('上传会话不存在或已过期，请重新上传');
      err.statusCode = 404;
      return reject(err);
    }
    if (sess.busy) {
      const err = new Error('同一上传任务正在写入分片，请稍候');
      err.statusCode = 409;
      err.extra = { received: sess.received };
      return reject(err);
    }
    const wantOffset = Number(offset);
    if (!Number.isInteger(wantOffset) || wantOffset !== sess.received) {
      const err = new Error(`分片偏移不匹配（期望 ${sess.received}，收到 ${offset}）`);
      err.statusCode = 409;
      err.extra = { received: sess.received };
      return reject(err);
    }
    sess.busy = true;
    sess.updatedAt = Date.now();
    const ws = fs.createWriteStream(sess.tmpPath, { flags: 'a' });
    const startReceived = sess.received;
    const chunkBufs = [];
    let chunkSize = 0;
    let settled = false;

    const failWith = (msg, statusCode = 400, extra = null) => {
      if (settled) return;
      settled = true;
      sess.busy = false;
      try { ws.destroy(); } catch { /* ignore */ }
      try { fs.truncateSync(sess.tmpPath, startReceived); } catch { /* ignore */ }
      const err = new Error(msg);
      err.statusCode = statusCode;
      if (extra) err.extra = extra;
      reject(err);
    };

    req.on('data', chunk => {
      if (settled) return;
      chunkSize += chunk.length;
      if (chunkSize > UPLOAD_MAX_SINGLE_CHUNK_BYTES) {
        req.resume();
        return failWith(`单个分片超过上限（最大 ${Math.round(UPLOAD_MAX_SINGLE_CHUNK_BYTES / (1024 * 1024))} MB）`, 413);
      }
      if (MAX_UPLOAD_FILE_BYTES > 0 && startReceived + chunkSize > MAX_UPLOAD_FILE_BYTES) {
        req.resume();
        return failWith(`文件超过上限（最大 ${Math.round(MAX_UPLOAD_FILE_BYTES / (1024 * 1024))} MB）`, 413);
      }
      chunkBufs.push(chunk);
      if (!ws.write(chunk)) {
        req.pause();
        ws.once('drain', () => { if (!settled) req.resume(); });
      }
    });
    req.on('aborted', () => failWith('分片上传已中断', 499));
    req.on('error', err => failWith(err.message || '读取分片流失败', 400));
    ws.on('error', err => failWith(`写入分片失败：${err.message}`, 500));
    req.on('end', () => {
      if (settled) return;
      ws.end(() => {
        if (settled) return;
        for (const b of chunkBufs) sess.hash.update(b);
        sess.received = startReceived + chunkSize;
        sess.updatedAt = Date.now();
        sess.busy = false;
        settled = true;
        resolve({ uploadId: id, received: sess.received, expectedSize: sess.expectedSize });
      });
    });
  });
}

function completeChunkUpload(uploadId) {
  const id = String(uploadId || '').trim();
  const sess = CHUNK_UPLOADS.get(id);
  if (!sess) {
    const err = new Error('上传会话不存在或已过期');
    err.statusCode = 404;
    throw err;
  }
  if (sess.busy) {
    const err = new Error('分片仍在写入中，请稍后再完成');
    err.statusCode = 409;
    throw err;
  }
  if (sess.received === 0) {
    abortChunkUpload(id);
    const err = new Error('上传文件为空');
    err.statusCode = 400;
    throw err;
  }
  if (sess.expectedSize > 0 && sess.received !== sess.expectedSize) {
    const err = new Error(`上传不完整（已接收 ${sess.received} / 期望 ${sess.expectedSize} 字节）`);
    err.statusCode = 400;
    throw err;
  }
  const dir = uploadsDir();
  const digest = sess.hash.digest('hex').slice(0, 12);
  const finalName = `${Date.now()}-${digest}-${sess.name}`;
  const abs = path.join(dir, finalName);
  fs.renameSync(sess.tmpPath, abs);
  CHUNK_UPLOADS.delete(id);
  const fileId = rememberFile(abs);
  return {
    name: sess.name,
    mime: sess.mime,
    size: sess.received,
    path: abs,
    downloadUrl: `/api/sessions/_/files/${fileId}`,
  };
}

function abortChunkUpload(uploadId) {
  const id = String(uploadId || '').trim();
  const sess = CHUNK_UPLOADS.get(id);
  if (!sess) return false;
  CHUNK_UPLOADS.delete(id);
  try { fs.unlinkSync(sess.tmpPath); } catch { /* ignore */ }
  return true;
}

function normalizeUploadedFiles(rawFiles) {
  if (!Array.isArray(rawFiles) || !rawFiles.length) return [];
  const root = path.resolve(uploadsDir());
  const cmpRoot = process.platform === 'win32' ? root.toLowerCase() : root;
  const out = [];
  for (const f of rawFiles) {
    if (out.length >= 8) break;
    if (!f || typeof f !== 'object') continue;
    const rawPath = String(f.path || '').trim();
    if (!rawPath) continue;
    const abs = path.resolve(rawPath);
    const cmpAbs = process.platform === 'win32' ? abs.toLowerCase() : abs;
    if (cmpAbs !== cmpRoot && !cmpAbs.startsWith(cmpRoot + path.sep)) continue;
    let st;
    try { st = fs.statSync(abs); } catch { continue; }
    if (!st.isFile()) continue;
    out.push({
      name: sanitizeUploadFilename(f.name || path.basename(abs)),
      mime: String(f.mime || 'application/octet-stream').slice(0, 120),
      size: st.size,
      path: abs,
    });
  }
  return out;
}

function saveBinaryUploadStream(req, rawName, rawMime) {
  return new Promise((resolve, reject) => {
    const dir = uploadsDir();
    const expectedLen = Number(req.headers && req.headers['content-length']) || 0;
    try { checkUploadDiskSpace(dir, expectedLen); } catch (e) { return reject(e); }
    const safeName = sanitizeUploadFilename(rawName);
    const mime = String(rawMime || 'application/octet-stream').split(';')[0].trim() || 'application/octet-stream';
    const tmp = path.join(dir, `.upload-${Date.now()}-${crypto.randomBytes(6).toString('hex')}.tmp`);
    const hash = crypto.createHash('sha256');
    const ws = fs.createWriteStream(tmp);
    let size = 0;
    let settled = false;

    const cleanupTmp = () => {
      try { fs.unlinkSync(tmp); } catch { /* ignore */ }
    };
    const failWith = (msg, statusCode = 400) => {
      if (settled) return;
      settled = true;
      try { ws.destroy(); } catch { /* ignore */ }
      cleanupTmp();
      const err = new Error(msg);
      err.statusCode = statusCode;
      reject(err);
    };

    req.on('data', chunk => {
      if (settled) return;
      size += chunk.length;
      if (MAX_UPLOAD_FILE_BYTES > 0 && size > MAX_UPLOAD_FILE_BYTES) {
        req.resume();
        return failWith(`文件超过上限（最大 ${Math.round(MAX_UPLOAD_FILE_BYTES / (1024 * 1024))} MB）`, 413);
      }
      hash.update(chunk);
      if (!ws.write(chunk)) {
        req.pause();
        ws.once('drain', () => { if (!settled) req.resume(); });
      }
    });
    req.on('aborted', () => failWith('上传已取消', 499));
    req.on('error', err => failWith(err.message || '读取上传流失败', 400));
    ws.on('error', err => failWith(`保存上传文件失败：${err.message}`, 500));
    req.on('end', () => {
      if (settled) return;
      ws.end(() => {
        if (settled) return;
        if (size === 0) return failWith('上传文件为空', 400);
        const digest = hash.digest('hex').slice(0, 12);
        const finalName = `${Date.now()}-${digest}-${safeName}`;
        const abs = path.join(dir, finalName);
        try {
          fs.renameSync(tmp, abs);
          const fileId = rememberFile(abs);
          settled = true;
          resolve({ name: safeName, mime, size, path: abs, downloadUrl: `/api/sessions/_/files/${fileId}` });
        } catch (e) {
          failWith(`保存上传文件失败：${e.message}`, 500);
        }
      });
    });
  });
}

function saveUploadedImages(images) {
  const list = Array.isArray(images) ? images : [];
  const media = [];
  const savedPaths = [];
  for (let i = 0; i < list.length && i < 8; i++) {
    const img = list[i];
    if (!img || typeof img !== 'object') continue;
    const rawUrl = String(img.dataUrl || img.url || '').trim();
    const m = /^data:([^;]+);base64,(.+)$/i.exec(rawUrl);
    const b64 = (m ? m[2] : String(img.base64 || img.inlineData || '')).replace(/\s+/g, '');
    if (!b64) continue;
    const buf = Buffer.from(b64, 'base64');
    if (!buf.length || buf.length > 15 * 1024 * 1024) continue;
    const mime = detectImageMime(buf, (m && m[1]) || img.mime || 'image/png');
    const ext = mime === 'image/jpeg' ? '.jpg' : mime === 'image/png' ? '.png'
      : mime === 'image/webp' ? '.webp' : mime === 'image/gif' ? '.gif' : '.bin';
    const hash = crypto.createHash('sha256').update(buf).digest('hex').slice(0, 16);
    const abs = path.join(uploadsDir(), `${Date.now()}-${hash}${ext}`);
    try { fs.writeFileSync(abs, buf); } catch (e) { log(`上传图片落盘失败：${e.message}`); continue; }
    savedPaths.push(abs);
    media.push({
      mimeType: mime,
      inlineData: b64,
      description: String(img.name || path.basename(abs)).slice(0, 120),
      uri: abs,
    });
  }
  return { media, savedPaths };
}

const MAX_TEXT_BLOCKS = 10;
const MAX_TEXT_BLOCK_BYTES = 64 * 1024;

function truncateUtf8Bytes(str, maxBytes) {
  const s = String(str == null ? '' : str);
  if (Buffer.byteLength(s, 'utf8') <= maxBytes) return s;
  let lo = 0;
  let hi = s.length;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (Buffer.byteLength(s.slice(0, mid), 'utf8') <= maxBytes) lo = mid;
    else hi = mid - 1;
  }
  if (lo > 0) {
    const code = s.charCodeAt(lo - 1);
    if (code >= 0xD800 && code <= 0xDBFF) lo -= 1;
  }
  return s.slice(0, lo);
}

// 对齐 AGY 原生 ZOa/XOa：清洗 sideQuestionId 与 title，生成标准 textBlock.label
function sanitizeBtwLabel(sideQuestionId, title) {
  const cleanId = String(sideQuestionId == null ? '' : sideQuestionId)
    .replace(/[\[\])\r\n]/g, '')
    .trim();
  if (!cleanId) return 'Quote';
  const cleanTitle = String(title == null ? '' : title)
    .replace(/[\[\]]/g, '')
    .replace(/[\r\n]+/g, ' ')
    .trim()
    .slice(0, 160);
  return `Side question (conversation ${cleanId}): ${cleanTitle}`;
}

function normalizeTextBlocks(rawBlocks) {
  if (!Array.isArray(rawBlocks) || !rawBlocks.length) return [];
  const out = [];
  for (const b of rawBlocks) {
    if (out.length >= MAX_TEXT_BLOCKS) break;
    if (!b || typeof b !== 'object') continue;
    const rawContent = String(b.content == null ? '' : b.content).trim();
    if (!rawContent) continue;
    const content = truncateUtf8Bytes(rawContent, MAX_TEXT_BLOCK_BYTES);
    const cleanedCustomLabel = String(b.label == null ? '' : b.label)
      .replace(/[\[\]]/g, '')
      .replace(/[\r\n]+/g, ' ')
      .trim()
      .slice(0, 240);
    const rawSideId = b.sideQuestionId ?? b.conversationId ?? '';
    const label = cleanedCustomLabel
      || (String(rawSideId).trim() ? sanitizeBtwLabel(rawSideId, b.title) : 'Quote');
    out.push({ label, content });
  }
  return out;
}

function buildSendUserItems({ finalText = '', textBlocks = [], slashBuilt = null } = {}) {
  const blocks = normalizeTextBlocks(textBlocks);
  const hasSlashStructured = Boolean(slashBuilt && slashBuilt.isStructured && Array.isArray(slashBuilt.items) && slashBuilt.items.length);
  if (!blocks.length) {
    if (hasSlashStructured) return { items: slashBuilt.items, isStructured: true };
    return { items: finalText ? [{ text: finalText }] : [], isStructured: false };
  }
  const textBlockItems = blocks.map(tb => ({ item: { textBlock: { label: tb.label, content: tb.content } } }));
  if (hasSlashStructured) {
    const first = slashBuilt.items[0];
    if (first && first.item && first.item.slashCommand) {
      return {
        items: [first, { text: ' ' }, ...textBlockItems, ...slashBuilt.items.slice(1)],
        isStructured: true,
      };
    }
    const restItems = slashBuilt.items.map((it, idx) => (
      idx === 0 && it && typeof it.text === 'string' && !/^\s/.test(it.text)
        ? { ...it, text: ' ' + it.text }
        : it
    ));
    return { items: [...textBlockItems, ...restItems], isStructured: true };
  }
  if (finalText) {
    return {
      items: [...textBlockItems, { text: (textBlockItems.length ? ' ' : '') + finalText }],
      isStructured: true,
    };
  }
  return { items: textBlockItems, isStructured: true };
}

function buildTextBlocksPlainFallback(textBlocks, finalText) {
  const blocks = normalizeTextBlocks(textBlocks);
  const parts = blocks.map(tb => `[${tb.label}]\n${tb.content}`);
  const tail = String(finalText || '').trim();
  if (tail) parts.push(tail);
  return parts.join('\n\n');
}

async function sendUserMessage(cfg, cascadeId, text, opts = {}) {
  const clean = String(text == null ? '' : text).trim();
  const { media, savedPaths } = saveUploadedImages(opts.images);
  const uploadedFiles = normalizeUploadedFiles(opts.files);
  const textBlocks = normalizeTextBlocks(opts.textBlocks);
  if (!clean && !media.length && !uploadedFiles.length && !textBlocks.length) throw new Error('消息内容为空');
  const prefs = prefsOf(cascadeId);
  try { await modelTable(cfg); } catch { /* 语言服务暂时不可用时退回静态表 */ }
  const want = normalizeWant(opts.model || opts.base || prefs.model, opts.effort || prefs.effort);
  const existingConf = await threadConfig(cfg, cascadeId).catch(() => null);
  const mode = opts.permissionMode || prefs.permissionMode || modeOfConf(existingConf) || 'full-access';
  let conf = existingConf;
  if (!conf) conf = await templateConfig(cfg);
  if (!conf) conf = { plannerConfig: { planModel: PLAN_MODEL_FALLBACK, modelName: AGY_DEFAULT_MODEL } };
  const pc = conf.plannerConfig || (conf.plannerConfig = {});
  if (want) {
    const { modelName, planModel, executeModel } = await resolveModel(cfg, want);
    pc.modelName = modelName;
    if (planModel) pc.planModel = planModel;
    if (executeModel) {
      pc.planExecuteConfig = { executionModel: executeModel };
    } else {
      delete pc.planExecuteConfig;
      stripPlanMode(pc);
    }
  }
  if (!pc.planModel) pc.planModel = await resolveModel(cfg, pc.modelName).then(r => r.planModel).catch(() => PLAN_MODEL_FALLBACK);
  if (mode) applyPermission(conf, mode);
  learnPlanModel(pc.modelName, pc.planModel);
  const baseText = clean || (uploadedFiles.length ? '请查看附带的文件' : (media.length ? '请查看附带的图片' : ''));
  const fileSuffix = uploadedFiles.length
    ? `\n\n[用户上传附件，已保存到本机]\n${uploadedFiles.map(f => {
        const uriPath = f.path.replace(/\\/g, '/');
        const uri = `file://${uriPath.startsWith('/') ? '' : '/'}${encodeURI(uriPath)}`;
        return `- [${f.name}](${uri}) (${formatUploadSize(f.size)}): ${f.path}`;
      }).join('\n')}`
    : '';
  const finalText = baseText + fileSuffix;
  const slashBuilt = (clean || (opts.slashCommand && typeof opts.slashCommand === 'object'))
    ? await buildSlashItemsForSend(cfg, cascadeId, clean, finalText, opts.slashCommand, {
      workspaceUris: opts.workspaceUris,
      projectId: opts.projectId,
      cwd: opts.cwd,
    })
    : { items: finalText ? [{ text: finalText }] : [], isStructured: false, matchedName: null };
  const built = buildSendUserItems({ finalText, textBlocks, slashBuilt });
  const plainFallbackText = buildTextBlocksPlainFallback(textBlocks, finalText);
  const sendPlainWithMediaFallback = async () => {
    if (media.length) {
      try {
        await lsRpc(cfg, 'SendUserCascadeMessage', { cascadeId, items: [{ text: plainFallbackText }], media, cascadeConfig: conf });
      } catch (e) {
        log(`带 media 发送失败，自动回退为本地路径附加模式：${e.message}`);
        const suffix = savedPaths.map(p => `- ${p}`).join('\n');
        const fallbackText = `${plainFallbackText}\n\n[用户附带图片，已保存到本机]\n${suffix}`;
        await lsRpc(cfg, 'SendUserCascadeMessage', { cascadeId, items: [{ text: fallbackText }], cascadeConfig: conf });
      }
    } else {
      await lsRpc(cfg, 'SendUserCascadeMessage', { cascadeId, items: [{ text: plainFallbackText }], cascadeConfig: conf });
    }
  };
  if (built.isStructured) {
    try {
      const payload = media.length
        ? { cascadeId, items: built.items, media, cascadeConfig: conf }
        : { cascadeId, items: built.items, cascadeConfig: conf };
      await lsRpc(cfg, 'SendUserCascadeMessage', payload);
    } catch (e) {
      const kind = textBlocks.length && slashBuilt.isStructured
        ? `结构化引用(${textBlocks.length})与斜杠命令(${slashBuilt.matchedName || ''})`
        : (textBlocks.length ? `结构化 textBlock 引用(${textBlocks.length})` : `结构化斜杠命令(${slashBuilt.matchedName || ''})`);
      log(`${kind}发送失败，优雅回退纯文本：${e.message}`);
      await sendPlainWithMediaFallback();
    }
  } else {
    await sendPlainWithMediaFallback();
  }
  invalidateTrajCache();
  return {
    ok: true,
    model: pc.modelName,
    planModel: pc.planModel,
    permissionMode: mode || null,
    uploadedImages: savedPaths.length,
    uploadedFiles: uploadedFiles.length,
    slashCommand: slashBuilt.matchedName || null,
    textBlockCount: textBlocks.length,
  };
}

async function createThread(cfg, opts = {}) {
  const cascadeId = crypto.randomUUID();
  const st = opts.settings || {};
  const prefs = prefsOf(null);
  try { await modelTable(cfg); } catch { /* 语言服务暂时不可用时退回静态表 */ }
  const want = normalizeWant(opts.model || st.model || opts.base || prefs.model, opts.effort || st.effort || prefs.effort);
  const mode = opts.permissionMode || st.permissionMode || readHostDefaultPermissionMode() || prefs.permissionMode || 'full-access';

  // 目录 / 项目：projectId 可以是项目 id，也可以是路径；只有目录就归属到对应项目（没有就建一个）
  let projectId = opts.projectId || opts.project || st.projectId || '';
  let folder = String(opts.path || opts.cwd || '').replace(/\\/g, '/').replace(/\/+$/, '');
  if (projectId && (/[\\/]/.test(projectId) || /^[a-zA-Z]:/.test(projectId))) { folder = folder || projectId; projectId = ''; }
  if (projectId && projectId !== 'outside-of-project') folder = folder || projectFolder(projectId);
  if (!projectId && folder) projectId = projectForPath(folder) ? projectForPath(folder).id : ensureProject(folder);
  if (!projectId && !folder) projectId = 'outside-of-project';

  const body = { cascadeId, source: 'CORTEX_TRAJECTORY_SOURCE_CASCADE_CLIENT' };
  const uri = uriOf(folder || (projectId !== 'outside-of-project' ? projectFolder(projectId) : ''));
  if (uri) body.workspaceUris = [uri];
  if (projectId) body.projectEnvConfig = { projectId };

  const { modelName, planModel, executeModel } = await resolveModel(cfg, want);
  body.requestedModel = planModel || PLAN_MODEL_FALLBACK;
  await lsRpc(cfg, 'StartCascade', body);
  if (mode) await syncConversationPermissionPreset(cfg, cascadeId, mode);
  invalidateTrajCache();
  const text = opts.text ?? opts.prompt ?? opts.message ?? '';
  const hasImages = Array.isArray(opts.images) && opts.images.length > 0;
  const hasFiles = Array.isArray(opts.files) && opts.files.length > 0;
  const hasTextBlocks = Array.isArray(opts.textBlocks) && opts.textBlocks.length > 0;
  const hasFirstTurn = Boolean(String(text).trim() || hasImages || hasFiles || hasTextBlocks);
  const wantFull = want || modelName;
  if (wantFull || mode) savePrefs(cascadeId, { model: modelBaseOf(wantFull), effort: effortOf(wantFull) || (executeModel ? effortOf(nameOfEnum(executeModel)) : null), permissionMode: mode });
  // 把完整的 id（含档位）传下去：sendUserMessage 里再 normalizeWant 一次会丢掉档位
  if (hasFirstTurn) {
    await sendUserMessage(cfg, cascadeId, text, {
      model: wantFull,
      permissionMode: mode,
      images: hasImages ? opts.images : undefined,
      files: hasFiles ? opts.files : undefined,
      textBlocks: hasTextBlocks ? opts.textBlocks : undefined,
      slashCommand: opts.slashCommand || null,
      workspaceUris: uri ? [uri] : undefined,
      projectId,
      cwd: folder || undefined,
    });
  }
  return { id: cascadeId, model: modelName, planModel: body.requestedModel, permissionMode: mode || null, projectId, cwd: folder || null };
}

function fmtDur(ms) {
  if (!Number.isFinite(ms) || ms <= 0) return '';
  const sec = Math.round(ms / 1000);
  if (sec < 60) return `${sec} 秒`;
  const m = Math.floor(sec / 60), r = sec % 60;
  return r ? `${m} 分 ${r} 秒` : `${m} 分`;
}
// 一步的耗时：桌面那边显示成 "Thinking 1m 57s" / "Worked for 1m"，这里用同样的口径算
function stepDur(step) {
  const md = (step && step.metadata) || {};
  const a = toMs(md.createdAt || md.startedAt);
  const b = toMs(md.finishedGeneratingAt || md.completedAt);
  return (a && b && b > a) ? b - a : 0;
}
function toMs(v) {
  if (v == null) return null;
  if (typeof v === 'number') return v;
  const t = Date.parse(String(v));
  return Number.isFinite(t) ? t : null;
}
function textOf(v, max = 4000) {
  if (v == null) return '';
  const s = typeof v === 'string' ? v : (() => { try { return JSON.stringify(v); } catch { return String(v); } })();
  return s.length > max ? `${s.slice(0, max)}…` : s;
}

// ─── 反重力活动步骤的几个小工具：把 file:// URI、JSON 字符串、unified diff 摊成前端能显示的文本 ───

function uriToPath(uri) {
  const s = String(uri || '').trim();
  if (!s) return '';
  // 反重力的 media.uri / viewFile 里既可能是 file:// URI，也可能直接是本地绝对路径（Windows C:/… 或 POSIX /…）
  if (/^[a-zA-Z]:[\\/]/.test(s)) return s.replace(/\//g, path.sep);
  if (/^\\\\/.test(s)) return s;
  if (process.platform !== 'win32' && /^\/(?!\/)/.test(s)) return path.normalize(s);
  if (!/^file:\/\//i.test(s)) return '';
  let p = s.replace(/^file:\/\/(?:localhost)?/i, '');
  if (/^\/[a-zA-Z]:/.test(p)) p = p.slice(1);        // /C:/x → C:/x
  try { p = decodeURIComponent(p); } catch { /* 保留原样 */ }
  if (/^\/[a-zA-Z]:/.test(p)) p = p.slice(1);        // /d%3A/x 解码后 → /d:/x → d:/x
  return p.replace(/\//g, path.sep);
}

// 反重力把图片放在 inlineData(base64) / uri(本地文件) 里；Codey 前端只认 attachments[].url，
// 所以统一转成 data: URL（限制 3MB，避免一条消息把 5MB 的会话状态撑爆）。
function sniffImageMagicMime(bufOrB64) {
  let buf = null;
  if (Buffer.isBuffer(bufOrB64)) {
    buf = bufOrB64;
  } else if (typeof bufOrB64 === 'string' && bufOrB64.length >= 8) {
    try { buf = Buffer.from(bufOrB64.slice(0, 32), 'base64'); } catch { buf = null; }
  }
  if (buf && buf.length >= 12) {
    if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) return 'image/png';
    if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'image/jpeg';
    if (buf[0] === 0x47 && buf[1] === 0x49 && buf[2] === 0x46 && buf[3] === 0x38) return 'image/gif';
    if (buf[0] === 0x52 && buf[1] === 0x49 && buf[2] === 0x46 && buf[3] === 0x46
      && buf[8] === 0x57 && buf[9] === 0x45 && buf[10] === 0x42 && buf[11] === 0x50) return 'image/webp';
  }
  return '';
}

function detectImageMime(bufOrB64, fallback) {
  return sniffImageMagicMime(bufOrB64) || fallback || 'image/png';
}

function readFileHead(abs, n = 16) {
  let fd = null;
  try {
    fd = fs.openSync(abs, 'r');
    const b = Buffer.alloc(n);
    const got = fs.readSync(fd, b, 0, n, 0);
    return b.subarray(0, got);
  } catch { return null; } finally {
    if (fd !== null) { try { fs.closeSync(fd); } catch {} }
  }
}

function mediaDir() {
  const d = path.join(DATA, 'media');
  try { fs.mkdirSync(d, { recursive: true }); } catch { /* ignore */ }
  return d;
}
const MEDIA_MIRROR_MAX_BYTES = 32 * 1024 * 1024;
const MEDIA_MIRROR_CACHE = new Map();

function storeMediaFile(diskPath, realMime) {
  const st = fs.statSync(diskPath);
  if (!st.isFile() || st.size <= 0 || st.size > MEDIA_MIRROR_MAX_BYTES) return null;
  const cacheKey = `${diskPath}|${st.mtimeMs}|${st.size}|${realMime}`;
  const cached = MEDIA_MIRROR_CACHE.get(cacheKey);
  if (cached && fs.existsSync(cached.abs)) return cached;
  const buf = fs.readFileSync(diskPath);
  const magic = sniffImageMagicMime(buf);
  if (!magic) return null;
  const ext = /jpeg/i.test(magic) ? '.jpg' : /png/i.test(magic) ? '.png'
    : /webp/i.test(magic) ? '.webp' : /gif/i.test(magic) ? '.gif' : '.bin';
  const h = crypto.createHash('sha256').update(buf).digest('hex');
  const abs = path.join(mediaDir(), `${h}${ext}`);
  if (!fs.existsSync(abs)) {
    const tmp = `${abs}.${process.pid}.${Date.now()}.tmp`;
    fs.writeFileSync(tmp, buf);
    try { fs.renameSync(tmp, abs); } catch { try { fs.unlinkSync(tmp); } catch {} }
  }
  const entry = { abs, mime: magic };
  if (MEDIA_MIRROR_CACHE.size >= 256) {
    const firstKey = MEDIA_MIRROR_CACHE.keys().next().value;
    if (firstKey !== undefined) MEDIA_MIRROR_CACHE.delete(firstKey);
  }
  MEDIA_MIRROR_CACHE.set(cacheKey, entry);
  return entry;
}

function mirrorTempImageIfAllowed(absPath, cfg) {
  try {
    if (!sec.isSafeTempMediaSource(absPath, cfg, { dataDir: DATA })) return null;
    const head = readFileHead(absPath, 16);
    const magic = sniffImageMagicMime(head);
    if (!magic) return null;
    return storeMediaFile(absPath, magic);
  } catch {
    return null;
  }
}

function storeMedia(b64, mime) {
  const realMime = detectImageMime(b64, mime);
  const ext = /jpeg/i.test(realMime) ? '.jpg' : /png/i.test(realMime) ? '.png'
    : /webp/i.test(realMime) ? '.webp' : /gif/i.test(realMime) ? '.gif'
    : /mp4/i.test(realMime) ? '.mp4' : '.bin';
  const h = crypto.createHash('sha256').update(b64).digest('hex');
  const abs = path.join(mediaDir(), `${h}${ext}`);
  if (!fs.existsSync(abs)) fs.writeFileSync(abs, Buffer.from(b64, 'base64'));
  return { abs, mime: realMime };
}
function isSvgFileHead(diskPath, head) {
  if (!diskPath || path.extname(diskPath).toLowerCase() !== '.svg') return false;
  if (!head || !head.length) return false;
  const txt = head.toString('utf8').replace(/^\uFEFF/, '').trimStart();
  return /^<(?:svg|\?xml)\b/i.test(txt);
}
function photoAttachment(inlineData, mime, name, uri, thumb, threadId) {
  let fullB64 = '';
  if (typeof inlineData === 'string') fullB64 = inlineData.trim();
  else if (inlineData && typeof inlineData === 'object' && typeof inlineData.value === 'string') fullB64 = inlineData.value.trim();
  const thumbB64 = typeof thumb === 'string' ? thumb.trim() : '';

  let diskPath = '';
  let diskSize = 0;
  if (!fullB64 && uri) {
    try {
      const p2 = uriToPath(uri);
      if (p2 && fs.existsSync(p2) && fs.statSync(p2).isFile()) {
        diskPath = p2;
        diskSize = fs.statSync(p2).size;
      }
    } catch { /* 读不到磁盘文件 */ }
  }

  let fullMime = mime || 'image/png';
  let fullUrl = '';
  let size = 0;
  const INLINE_CAP = 4 * 1024;
  if (fullB64) {
    const inlineMagic = sniffImageMagicMime(fullB64);
    const nonImgExplicit = Boolean(mime && !/^image\//i.test(String(mime).trim()));
    if (!inlineMagic && nonImgExplicit) {
      fullB64 = '';
    }
  }
  if (fullB64) {
    fullMime = detectImageMime(fullB64, mime);
    size = Math.floor(fullB64.length * 0.75);
    if (size > INLINE_CAP && threadId) {
      try {
        const stored = storeMedia(fullB64, fullMime);
        fullMime = stored.mime;
        const h = rememberFile(stored.abs);
        fullUrl = `/api/sessions/${threadId}/files/${h}`;
      } catch (e) { log(`媒体落盘失败：${e.message}`); }
    }
    if (!fullUrl && size <= 220 * 1024) fullUrl = `data:${fullMime};base64,${fullB64}`;
  } else if (diskPath) {
    const head = readFileHead(diskPath, 64);
    const magicMime = sniffImageMagicMime(head) || (isSvgFileHead(diskPath, head) ? 'image/svg+xml' : '');
    if (magicMime) {
      fullMime = magicMime;
      size = diskSize;
      if (threadId) {
        let servePath = diskPath;
        try {
          const cfgNow = loadConfig();
          if (!sec.isSafeServePath(diskPath, cfgNow, collectFileRoots())) {
            if (sniffImageMagicMime(head) && !sec.isBlockedSensitivePath(diskPath, cfgNow, { dataDir: DATA })) {
              const mirrored = storeMediaFile(diskPath, magicMime);
              if (mirrored) {
                servePath = mirrored.abs;
                fullMime = mirrored.mime;
              } else {
                servePath = '';
              }
            } else {
              servePath = '';
            }
          }
        } catch {
          servePath = '';
        }
        if (servePath) {
          const h = rememberFile(servePath);
          fullUrl = `/api/sessions/${threadId}/files/${h}`;
        }
      } else if (diskSize > 0 && diskSize <= 220 * 1024) {
        try { fullUrl = `data:${fullMime};base64,${fs.readFileSync(diskPath).toString('base64')}`; } catch {}
      }
    }
  }

  let thumbUrl = '';
  if (thumbB64) {
    const tMime = detectImageMime(thumbB64, fullMime);
    const tSize = Math.floor(thumbB64.length * 0.75);
    if (tSize > INLINE_CAP && threadId) {
      try {
        const stored = storeMedia(thumbB64, tMime);
        thumbUrl = `/api/sessions/${threadId}/files/${rememberFile(stored.abs)}`;
      } catch {}
    }
    if (!thumbUrl && tSize <= 220 * 1024) thumbUrl = `data:${tMime};base64,${thumbB64}`;
    if (!fullUrl) {
      fullUrl = thumbUrl;
      fullMime = tMime;
      size = tSize;
      if (/^data:/i.test(fullUrl)) thumbUrl = '';
    }
  }
  if (!thumbUrl && fullUrl && !/^data:/i.test(fullUrl)) thumbUrl = fullUrl;
  if (!fullUrl && !thumbUrl) return null;

  const isImage = /^image\//i.test(fullMime);
  const out = { name: name || '图片', mime: fullMime, size, isImage, thumbUrl, fullUrl };
  // 绝不把同一份 data: Base64 双份复制到 thumbUrl / url
  if (thumbUrl && !/^data:/i.test(thumbUrl)) out.url = thumbUrl;
  else if (fullUrl && !/^data:/i.test(fullUrl)) out.url = fullUrl;
  if (/^\/api\/sessions\//.test(fullUrl)) out.downloadUrl = fullUrl;
  return out;
}

// 从命令体里找一个能读懂的一行：优先 "# 用途:" 注释，其次第一条不像脚手架的行
function trimPurpose(text) {
  // 桌面只有一行 "Ran <做什么>"；这里把多行说明压成一句，并去掉模型爱加的 "| 输出结构: …" 尾巴。
  let t = String(text || '').replace(/\s+/g, ' ').trim();
  t = t.replace(/[|｜]\s*输出结构[:：].*$/, '');
  t = t.replace(/[|｜]\s*(?:预期|输出|结果)[:：].*$/, '');
  if (t.length > 92) t = t.slice(0, 90).trim() + '…';
  return t;
}

function cmdPurpose(cmd) {
  const lines = String(cmd || '').split(/\r?\n/);
  for (const raw of lines) {
    const line = raw.trim();
    if (!line) continue;
    const m = /^#+\s*(?:用途|目的|说明|Purpose|purpose)\s*[:：]?\s*(.+)$/.exec(line);
    if (m) return trimPurpose(m[1]);
  }
  for (const raw of lines) {
    const line = raw.trim();
    if (!line || line.startsWith('#') || /^\$?\w+\s*=\s*@['"]?$/.test(line) || line === "'@") continue;
    return trimPurpose(line.split('|')[0].trim());
  }
  return '';
}

function shortPath(uri) {
  const p = uriToPath(uri) || String(uri || '');
  if (!p) return '';
  const parts = p.split(/[\\/]/).filter(Boolean);
  return parts.length > 2 ? `…/${parts.slice(-2).join('/')}` : p;
}

function firstUri(v) {
  try { return (JSON.stringify(v || '').match(/file:\/\/[^"]+/) || [''])[0]; } catch { return ''; }
}

// 只读 brain 目录里的步骤产物，避免被任意路径读文件
function readUri(uri) {
  const p = uriToPath(uri);
  if (!p) return '';
  const brain = path.join(os.homedir(), '.gemini', 'antigravity');
  const norm = path.resolve(p);
  if (!norm.toLowerCase().startsWith(brain.toLowerCase())) return '';
  try {
    const st = fs.statSync(norm);
    if (!st.isFile() || st.size > 512 * 1024) return '';
    return fs.readFileSync(norm, 'utf8');
  } catch { return ''; }
}

function prettyJson(v, max = 4000) {
  if (v == null) return '';
  let s = v;
  if (typeof v === 'string') {
    try { s = JSON.stringify(JSON.parse(v), null, 2); } catch { return textOf(v, max); }
  } else {
    try { s = JSON.stringify(v, null, 2); } catch { return textOf(v, max); }
  }
  return textOf(s, max);
}

function unifiedDiffText(diff) {
  const lines = diff && diff.unifiedDiff && diff.unifiedDiff.lines;
  if (!Array.isArray(lines) || !lines.length) return '';
  const mark = { UNIFIED_DIFF_LINE_TYPE_INSERT: '+', UNIFIED_DIFF_LINE_TYPE_DELETE: '-', UNIFIED_DIFF_LINE_TYPE_CONTEXT: ' ' };
  return textOf(lines.map(l => `${mark[l.type] || ' '}${l.text || ''}`).join('\n'), 6000);
}

// Codey 前端消息形状（remote.js 的 hA 校验器）：
// 必有 id/role/kind/text/status，可选 command{command,cwd,output,exitCode} / tool{name,input,output,error}
// / collaboration{action,agents[{id,name,status,message}]} / changes[{path,kind,diff}] / plan[{step,status}]
// 反重力的“文件评论 / 构件评论”：桌面把它收在一张「N Comments」卡片里（缩略图 + 评论数 + 你的问题）。
// 手机端同样只出一张气泡：正文后面挂「N 条评论」清单，附件是各条评论的局部裁剪图。
function commentSummary(ui2, threadId) {
  const nameOf = uri => {
    const p = uriToPath(uri) || String(uri || '');
    const parts = p.split(/[\\/]/).filter(Boolean);
    return parts.length ? parts[parts.length - 1] : '图片';
  };
  const groups = [];
  const push = (file, comment, crop, idx) => {
    let g = groups.find(x => x.file === file);
    if (!g) { g = { file, lines: [], crops: [] }; groups.push(g); }
    if (comment) g.lines.push(comment);
    if (crop) {
      const photo = photoAttachment(crop.inlineData, crop.mimeType, `${file} #${idx}`, crop.uri, crop.thumbnail, threadId);
      if (photo) g.crops.push(photo);
    }
  };
  for (const fc of Array.isArray(ui2.fileComments) ? ui2.fileComments : []) {
    const file = nameOf(fc && fc.fileUri);
    const infos = Array.isArray(fc && fc.fileCommentInfos) ? fc.fileCommentInfos : [];
    infos.forEach((info, i) => push(file, String((info && info.comment) || '').trim(), info && info.imageSelection && info.imageSelection.croppedMedia, i + 1));
  }
  for (const ac of Array.isArray(ui2.artifactComments) ? ui2.artifactComments : []) {
    const file = nameOf(ac && ac.artifactUri);
    const sels = (ac && ac.selections && Array.isArray(ac.selections.selections)) ? ac.selections.selections : [];
    if (sels.length) {
      sels.forEach((el, i) => push(file, i === 0 ? String((ac && ac.comment) || '').trim() : '', el && el.imageSelection && el.imageSelection.croppedMedia, i + 1));
    } else {
      push(file, String((ac && ac.comment) || '').trim(), ac && ac.fullFile, 1);
    }
  }
  const total = groups.reduce((n, g) => n + Math.max(g.lines.length, g.crops.length), 0);
  if (!total) return null;
  const lines = [`${total} 条评论 · ${groups.length} 个文件`];
  for (const g of groups) {
    lines.push(`· ${g.file}`);
    g.lines.forEach((c, i) => lines.push(`${g.lines.length > 1 ? `${i + 1}. ` : ''}${c}`));
  }
  const atts = [];
  groups.forEach(g => g.crops.forEach(c => { if (atts.length < 12) atts.push(c); }));
  return { count: total, text: lines.join('\n'), atts };
}

// 反重力的错误字段有好几种（errorMessage.error / error.shortError+fullError / generic 里的 error），
// 统一抽成人话：不再把整条命令和堆栈 JSON 倒进气泡。
// Windows 系统代理：Antigravity 的模型请求会照它走。
// 用户最常见的情形——代理客户端没开，模型请求报 proxyconnect，
// 但本机读写文件/跑命令不经过代理，于是“报不可达却照样能改”。
let PROXY_CACHE = { at: 0, value: null };
function systemProxy() {
  if (Date.now() - PROXY_CACHE.at < 30000 && PROXY_CACHE.value) return PROXY_CACHE.value;
  let enable = false; let server = '';
  try {
    const out = require('child_process').execFileSync('reg',
      ['query', 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings'],
      { encoding: 'utf8', windowsHide: true, timeout: 4000 });
    const m1 = /ProxyEnable\s+REG_DWORD\s+0x([0-9a-fA-F]+)/.exec(out);
    const m2 = /ProxyServer\s+REG_SZ\s+(.+)/.exec(out);
    enable = m1 ? parseInt(m1[1], 16) === 1 : false;
    server = m2 ? m2[1].trim() : '';
  } catch { /* 读不到就不报 */ }
  PROXY_CACHE = { at: Date.now(), value: { enable, server, reachable: null } };
  return PROXY_CACHE.value;
}
function probeProxy(server) {
  return new Promise(resolve => {
    const hostPort = String(server || '').replace(/^https?:\/\//, '').split(';')[0];
    const i = hostPort.lastIndexOf(':');
    if (i <= 0) return resolve(null);
    const host = hostPort.slice(0, i).replace(/^\[|\]$/g, '') || '127.0.0.1';
    const port = parseInt(hostPort.slice(i + 1), 10);
    if (!Number.isInteger(port) || port <= 0) return resolve(null);
    const sock = net.connect({ host, port });
    const done = ok => { try { sock.destroy(); } catch {} resolve(ok); };
    sock.setTimeout(800, () => done(false));
    sock.once('connect', () => done(true));
    sock.once('error', () => done(false));
  });
}

function humanErrorText(err, cmd) {
  const raw0 = String((err && (err.error || err)) && (err.error || err).shortError || (err && err.error) || err || '');
  if (/plan_execute_config\.execution_model|plan & execute needs/i.test(raw0)) {
    return '**这个会话的 Orchestrator 缺少执行模型，任务没跑起来。**\n\n到手机或电脑上的「模型与思考强度」面板里重新选一次 Orchestrator（带档位）或具体模型，再发一次即可。';
  }
  if (err == null) return '';
  if (typeof err === 'string') return err.slice(0, 1500);
  const inner = err.error || err;
  let raw = String(inner.shortError || inner.fullError || inner.userErrorMessage || inner.message || textOf(inner, 1500));
  if (cmd) {
    const c = String(cmd);
    if (c && raw.includes(c)) raw = raw.split(c).join('…');
  }
  if (/permission check failed for unsandboxed/i.test(raw)) {
    const tail = String(raw.split(/"\s*:\s*/).pop() || '').replace(/^["'\s]+|["'\s]+$/g, '');
    const detail = tail && !/permission check failed/i.test(raw.split(tail)[0] || '') ? `\n\n（${tail.slice(0, 160)}）` : '';
    if (/deny rule/i.test(raw)) {
      return '**命令没有执行**：Antigravity 给这个工作区配了 `deny: command(*)` 规则，拒绝优先于「极速模式」。\n\n'
        + '到电脑端把该工作区的权限里这条 deny 删掉（或把命令加进允许列表），手机上切换档位不会覆盖它。' + detail;
    }
    return '**命令没有执行**：当前权限档位不允许无沙箱执行这条命令。\n\n'
      + '把顶部权限切成「极速模式」后重发；或在电脑端点“允许/运行”再试一次。' + detail;
  }
  // 系统代理没开时，Antigravity 的模型请求会报 Go 的 proxyconnect 错误，
  // 但本机读写文件、跑命令不经过代理——用户看到的就是“报代理不可达，可照样能改”。
  if (/proxyconnect|connectex|actively refused|proxy authentication required|socks connect/i.test(raw)) {
    const m = /((?:\d{1,3}(?:\.\d{1,3}){3}|localhost):\d{2,5})/.exec(raw);
    const host = m ? m[1] : '';
    const loop = !host || /^(127\.|localhost)/i.test(host);
    return (host ? `**代理不可达：${host}**\n\n` : '**代理不可达**\n\n')
      + 'Antigravity 的模型请求按系统代理设置走了代理，但那一刻连不上'
      + (loop ? '（连接被本机拒绝，通常是代理客户端没在运行）' : '')
      + '。\n\n本机这边读文件、改文件、跑命令都不经过这个代理，所以照常能改，只有需要联网的模型请求会失败。\n'
      + (host ? `\n要恢复联网请求：把代理客户端起来（监听 ${host}），或者关掉系统代理（设置 → 网络和 Internet → 代理 → 关闭后重试）。` : '');
  }
  const firstLine = raw.split('\n')[0].trim();
  const text = firstLine && firstLine.length >= 8 ? firstLine : raw.trim();
  return (text || textOf(inner, 1200)).slice(0, 1200);
}

function stepToItems(step, key, threadId) {
  const at = toMs(step.metadata && (step.metadata.createdAt || step.metadata.viewableAt || step.metadata.finishedGeneratingAt));
  // 步没有 stepId：用 toolCall.id 或调用方给的稳定下标，避免每次轮询生成新 id 造成整片重写
  const id = (step.metadata && step.metadata.toolCall && step.metadata.toolCall.id) || step.stepId || step.id || key || crypto.randomUUID();
  const t = step.type || '';
  const base = { id, status: 'completed' };

  if (t.endsWith('USER_INPUT') && step.userInput) {
    const ui2 = step.userInput;
    const joined = Array.isArray(ui2.items) ? ui2.items.map(it => (it && (it.text || (it.chunk && it.chunk.value))) || '').filter(Boolean).join('\n') : '';
    const text = ui2.userResponse || ui2.text || joined || '';
    const media = Array.isArray(ui2.media) ? ui2.media : (ui2.media ? [ui2.media] : []);
    const atts = media.map((md, i) => photoAttachment(md && md.inlineData, md && md.mimeType, (md && md.description) || `图片${i + 1}`, md && md.uri, md && md.thumbnail, threadId)).filter(Boolean);
    const cm = commentSummary(ui2, threadId);
    const body = [String(text || '').trim(), cm ? cm.text : ''].filter(Boolean).join('\n\n');
    const all = atts.concat(cm ? cm.atts : []);
    const item = { ...base, role: 'user', kind: 'userMessage', text: textOf(body, 20000), at };
    if (all.length) item.attachments = all;
    if (!item.text.trim() && !all.length) return [];
    return [item];
  }
  if (t.endsWith('PLANNER_RESPONSE') && step.plannerResponse) {
    const p = step.plannerResponse;
    const out = [];
    if (p.thinking) {
      const d = fmtDur(stepDur(step));
      out.push({
        ...base, id: `${id}-r`, role: 'activity', kind: 'reasoning', text: textOf(p.thinking, 12000), at,
        tool: { name: d ? `思考 ${d}` : '思考', input: '', output: '' },
      });
    }
    const text = p.modifiedResponse || p.response || '';
    // 只有工具调用、没有可见正文的 planner 轮次不要产出空气泡
    if (text.trim()) out.push({ ...base, role: 'assistant', kind: 'agentMessage', text: textOf(text, 40000), at });
    return out;
  }
  if (t.endsWith('MCP_TOOL') && step.mcpTool) {
    const m = step.mcpTool;
    const call = m.toolCall || {};
    const name = [m.serverName, call.name].filter(Boolean).join('/') || 'mcp';
    const output = readUri(m.resultUri) || (step.error && step.error.message) || '';
    return [{
      ...base, role: 'activity', kind: 'mcpToolCall', text: '',
      tool: { name, input: prettyJson(call.argumentsJson, 2500), output: textOf(output, 3000) }, at,
    }];
  }
  if (t.endsWith('VIEW_FILE') && step.viewFile) {
    const v = step.viewFile || {};
    if (v.mediaData) {
      const photo = photoAttachment(v.mediaData.inlineData, v.mediaData.mimeType, '图片', null, null, threadId);
      if (photo) {
        return [{
          ...base, role: 'activity', kind: 'mcpToolCall', text: '',
          tool: { name: `查看图片 ${shortPath(v.absolutePathUri)}`, input: '', output: '' },
          attachments: [photo], at,
        }];
      }
    }
    const stats = [v.numLines ? `${v.numLines} 行` : '', v.numBytes ? `${v.numBytes} 字节` : ''].filter(Boolean).join(' · ');
    const a0 = Number(v.startLine), b0 = Number(v.endLine);
    const range = (Number.isFinite(a0) && Number.isFinite(b0) && b0 >= a0) ? ` #${a0 + 1}-${b0}` : '';
    return [{
      ...base, role: 'activity', kind: 'mcpToolCall', text: '',
      tool: { name: `查看 ${shortPath(v.absolutePathUri)}${range}`, input: stats || (range ? `${b0 - a0} 行` : ''), output: textOf(v.content, 2500) }, at,
    }];
  }
  if (t.endsWith('CODE_ACTION') && step.codeAction) {
    const c = step.codeAction || {};
    const r = c.actionResult || {};
    const edit = r.edit || {};
    const created = Boolean(r.createFile || edit.createFile);
    const path0 = shortPath(edit.absoluteUri || (r.createFile && r.createFile.absoluteUri) || firstUri(c.actionSpec));
    const diff = unifiedDiffText(edit.diff || r.diff);
    return [{
      ...base, role: 'activity', kind: 'fileChange', text: '',
      changes: [{ path: path0 || '文件', kind: created ? 'add' : 'update', diff: diff || textOf(r, 4000) }], at,
    }];
  }
  if (t.endsWith('RUN_COMMAND') && step.runCommand) {
    const rc = step.runCommand || {};
    const cmd = String(rc.commandLine || rc.proposedCommandLine || '');
    const rawOut = rc.combinedOutput;
    // 实测 runCommand.combinedOutput = {full:"<整段输出>"}，别处偶尔是纯字符串
    const output = typeof rawOut === 'string'
      ? textOf(rawOut, 4000)
      : textOf((rawOut && (rawOut.full || rawOut.output || rawOut.text)) || '', 4000);
    const failed = step.status === 'CORTEX_STEP_STATUS_ERROR' || Boolean(step.error);
    const errId = `${id}-err`;
    const items = [{
      ...base, role: 'activity', kind: 'commandExecution', status: failed ? 'failed' : 'completed', text: '',
      // 桌面显示的是这条命令要干什么；PowerShell 这里通常是 $script = @' 外壳，
      // 真正的人话在紧随其后的 "# 用途: …" 注释里。
      tool: {
        name: `${cmdPurpose(cmd) || cmd.split(/\r?\n/)[0] || '运行命令'}${Number.isInteger(Number(rc.exitCode)) ? ` · 退出码 ${Number(rc.exitCode)}` : ''}`,
        input: '', output: '',
      },
      command: (() => {
        const c = { command: cmd.slice(0, 4000), output: textOf(output, 4000) };
        // cwd 只能是 string（前端校验器不认 null）；exitCode 只能是整数
        if (typeof rc.cwd === 'string' && rc.cwd) c.cwd = rc.cwd;
        const code = Number(rc.exitCode);
        if (Number.isInteger(code)) c.exitCode = code;
        return c;
      })(), at,
    }];
    if (failed) {
      items.push({ id: errId, role: 'assistant', kind: 'error', status: 'failed', text: humanErrorText(step.error, cmd), at });
    }
    return items;
  }
  if (t.endsWith('GENERIC') && step.generic) {
    const g = step.generic || {};
    // update_steps → 勾选清单（反重力桌面就是这样显示的；隐藏的中间版本不渲染）
    const stepTool = (step.metadata && step.metadata.toolCall && step.metadata.toolCall.name) || '';
    if (stepTool === 'update_steps' || (g.args && typeof g.args.steps === 'string') || (g.result && g.result.stepRenderInfo)) {
      const sri = (g.result && g.result.stepRenderInfo) || {};
      let list = parseStepsArg(g.args && g.args.steps);
      if (!list.length && typeof sri.markdown === 'string') list = parseStepsMarkdown(sri.markdown);
      if (list.length) {
        return [{
          id: `${key}:plan`, role: 'activity', kind: 'plan', text: '', status: 'completed', at, plan: list,
          planTitle: typeof sri.title === 'string' ? sri.title : '',
        }];
      }
      return [];
    }
    const payloadType = (g.result && g.result.payload && g.result.payload['@type']) || '';
    const argKeys = (g.args && typeof g.args === 'object') ? Object.keys(g.args) : [];
    const name = String(payloadType).split('.').pop()
      || stepTool
      || (g.args && (g.args.Name || g.args.name))
      || argKeys[0]
      || '工具';
    const output = (g.result && g.result.result) || (step.error && step.error.message) || textOf(g.result, 4000);
    return [{
      ...base, role: 'activity', kind: 'dynamicToolCall', text: '',
      tool: { name, input: prettyJson(g.args, 4000), output: textOf(output, 6000) }, at,
    }];
  }
  if (t.endsWith('ASK_QUESTION') && step.askQuestion) {
    const qs = Array.isArray(step.askQuestion.questions) ? step.askQuestion.questions : [];
    const resps = Array.isArray(step.askQuestion.responses) ? step.askQuestion.responses : [];
    const lines = [];
    let hasAnyAnswer = false;
    qs.forEach((q, i) => {
      const title = String((q && q.question) || '').trim();
      lines.push(`**${i + 1}. ${title}**`);
      const resp = resps[i] || null;
      const selIds = new Set([
        ...(Array.isArray(q && q.selectedOptionIds) ? q.selectedOptionIds : []),
        ...(Array.isArray(resp && resp.selectedOptionIds) ? resp.selectedOptionIds : []),
      ].map(String));
      const writeIn = String((q && q.writeInResponse) || (resp && resp.writeInResponse) || '').trim();
      if (selIds.size > 0 || writeIn) hasAnyAnswer = true;
      const opts = Array.isArray(q && q.options) ? q.options : [];
      opts.forEach((o, oi) => {
        const label = typeof o === 'string' ? o : (o.text || o.label || o.value || '');
        const oid = (o && typeof o === 'object' && o.id != null) ? String(o.id) : String(oi);
        if (label) lines.push(`${selIds.has(oid) ? '- [x] ' : (hasAnyAnswer ? '- [ ] ' : '- ')}${label}`);
      });
      if (writeIn) lines.push(`- [x] 自定义回答：${writeIn}`);
    });
    const answered = step.status === 'CORTEX_STEP_STATUS_DONE';
    const canceled = /CANCEL/i.test(String(step.status || '')) || Boolean(step.askQuestion.cancelled);
    const head = canceled
      ? '已取消的问题'
      : (answered ? (hasAnyAnswer ? '已确认的选项' : '已跳过的选项') : '等你确认（在下方卡片里选）');
    return [{ ...base, role: 'assistant', kind: 'agentMessage', text: `**${head}**\n\n${lines.join('\n')}`, at }];
  }
  if (t.endsWith('CHECKPOINT')) return [];
  if (t.endsWith('INVOKE_SUBAGENT') && step.invokeSubagent) {
    const subs = Array.isArray(step.invokeSubagent.subagents) ? step.invokeSubagent.subagents : [step.invokeSubagent];
    return [{
      ...base, role: 'activity', kind: 'collabAgentToolCall', text: '',
      collaboration: {
        action: 'spawnAgent',
        agents: subs.map((s2, i) => ({
          id: `${id}-agent-${i}`,
          name: s2.role || s2.typeName || 'subagent',
          status: step.status === 'CORTEX_STEP_STATUS_ERROR' ? 'failed' : 'completed',
          message: textOf(s2.initialPrompt || s2.prompt || '', 400),
        })),
      }, at,
    }];
  }
  if (t.endsWith('ERROR_MESSAGE') || step.errorMessage) {
    const wrap = step.errorMessage || step.error || {};
    const em = wrap.error || wrap;
    const head = String(em.userErrorMessage || '').split('\n')[0].trim();
    const text = head ? `${head}\n\n${humanErrorText(em)}` : humanErrorText(wrap);
    return [{ ...base, status: 'errored', role: 'assistant', kind: 'error', text: text.slice(0, 1500), at }];
  }
  if (t.endsWith('SYSTEM_MESSAGE') && step.systemMessage) {
    return [{ ...base, role: 'activity', kind: 'reasoning', text: textOf(step.systemMessage.message || step.systemMessage, 2000), at }];
  }
  // 其余（未知类型）落成普通正文，避免渲染出"未支持的活动"；
  // 但如果载荷是错误对象（shortError/fullError/message/error），按错误卡显示人话。
  const payload = Object.keys(step).find(k => !['type', 'status', 'metadata', 'stepId', 'id'].includes(k));
  const pv = payload ? step[payload] : null;
  if (pv && typeof pv === 'object' && (pv.shortError || pv.fullError || pv.userErrorMessage || pv.message || pv.error)) {
    return [{ ...base, role: 'assistant', kind: 'error', status: 'errored', text: humanErrorText(pv, ''), at }];
  }
  return [{ ...base, role: 'assistant', kind: 'agentMessage', text: textOf(pv != null ? pv : step, 3000), at }];
}

// 把某个会话（含其子代理会话）的步序列铺成 Codey 的 turns：
// 子代理会话本身不再单独成线程，而是插在父会话 invoke_subagent 步之后（按 role 对回）。
const KIND_CN = {
  commandExecution: '运行命令', fileChange: '编辑文件', reasoning: '思考', mcpToolCall: '调用工具',
  dynamicToolCall: '调用工具', webSearch: '联网搜索', plan: '计划',
  collabAgentToolCall: '子代理', subAgentActivity: '子代理',
};
// update_steps：反重力桌面用它渲染勾选清单（result.stepRenderInfo.markdown = "- [x] …"）
const PLAN_STATUS = { done: 'completed', in_progress: 'inProgress', inProgress: 'inProgress', pending: 'pending', cancelled: 'interrupted' };
function parseStepsArg(raw) {
  let arr = raw;
  if (typeof raw === 'string') { try { arr = JSON.parse(raw); } catch { return []; } }
  if (!Array.isArray(arr)) return [];
  return arr.filter(x => x && typeof x.title === 'string')
    .map(x => ({ step: x.title, status: PLAN_STATUS[String(x.status || 'pending')] || 'pending' }));
}
// 显式输入时不给 args.steps，只在 result.stepRenderInfo 里回一份 markdown 勾选清单：
//   "- [x] 校验ICMP连通并执行r3单次实屏下载\n- [>] 核对下载完成回执并重启三路线台架\n- [ ] 执行60秒"
// 桌面拿它画工作计划面板，这里转成 plan 数组（[>] = 进行中）。
const MARK_STATUS = { x: 'completed', X: 'completed', '>': 'inProgress', '/': 'interrupted', '-': 'interrupted', ' ': 'pending' };
function parseStepsMarkdown(md) {
  const out = [];
  for (const line of String(md).split(/\r?\n/)) {
    const m = /^\s*[-*+]\s*\[([^\]]?)\]\s*(.+?)\s*$/.exec(line);
    if (!m) continue;
    const mark = m[1] === '' ? ' ' : m[1];
    out.push({ step: m[2], status: MARK_STATUS[mark] || 'pending' });
  }
  return out;
}

function foldedLabel(m) {
  const k = KIND_CN[m.kind] || m.kind || '活动';
  const n = (m.tool && m.tool.name) ? String(m.tool.name).replace(/\s+/g, ' ').slice(0, 40) : '';
  if (!n) return k;
  // 子代理摘要的标题现在就是「Started/Finished ⊙ 名字」，折卡里只按类计数，别把名字堆进去
  if (/^(Finished|Started) \u2299/.test(n)) return '\u5b50\u4ee3\u7406\u6c47\u62a5';
  // 「思考 · 思考 17 秒」这种重复前缀去掉，只留工具名本身
  if (n.startsWith(k)) return n;
  return `${k} · ${n}`;
}
// 工作过程太长（几百项）手机上会卡：连续的非重点活动折成一条摘要；
// 带图片的（查看图片）和子代理摘要永远单独显示。
// 相邻的重复报错合成一条（模型/网络重试会把同一句错误原样刷很多遍）

// 桌面的节奏是：先一串活动（含思考），然后一行灰字 "Worked for 31m ›" 收口，再出一段正文。
// 手机上原来思考是一行一行铺在正文之间，看着碎；这里把思考收进这一行里，点开才看。
function insertWorkSummaries(messages) {
  const out = [];
  let burstStart = null;
  let burstEnd = null;
  let think = [];
  let n = 0;
  const flush = () => {
    if (burstStart && burstEnd && burstEnd - burstStart >= 20000) {
      n += 1;
      const body = think.join('\n\n').trim();
      if (!body) { burstStart = null; burstEnd = null; think = []; return; }
      out.push({
        id: `work:${n}`, role: 'activity', kind: 'reasoning', status: 'completed', text: '',
        at: burstEnd,
        tool: { name: `思考 ${fmtDur(burstEnd - burstStart)}`, input: '', output: body.slice(0, 6000) },
      });
    }
    burstStart = null; burstEnd = null; think = [];
  };
  for (const m of messages) {
    if (m.kind === 'reasoning') {
      if (m.text && m.text.trim()) think.push(m.text.trim());
      if (m.at) { if (!burstStart) burstStart = m.at; burstEnd = m.at; }
      continue;
    }
    if (m.role === 'assistant' && (m.kind === 'agentMessage' || m.kind === 'error')) {
      flush();
      out.push(m);
      continue;
    }
    if (m.role === 'user') { flush(); out.push(m); continue; }
    if (m.at) { if (!burstStart) burstStart = m.at; burstEnd = m.at; }
    out.push(m);
  }
  // 结尾残留的活动（后面没有正文）不再单独出「用时」卡：
  // 否则它会落在这一轮的正文之后、下一轮用户消息之前，时间轴看起来就错位了。
  return out;
}

// 连续改文件收成一行 "5 个文件 · +104 -106"（桌面就是这样，不逐条铺）
function mergeFileChanges(messages) {
  const out = [];
  for (const m of messages) {
    const prev = out[out.length - 1];
    if (m.kind === 'fileChange' && prev && prev.kind === 'fileChange' && Array.isArray(prev.changes) && Array.isArray(m.changes)) {
      prev.changes.push(...m.changes);
      prev._merged = true;
      const add = prev.changes.reduce((a, c) => a + ((String(c.diff || '').match(/^\+/gm) || []).length), 0);
      const del = prev.changes.reduce((a, c) => a + ((String(c.diff || '').match(/^-(?!-)/gm) || []).length), 0);
      prev.tool = { name: `${prev.changes.length} 个文件 · +${add} -${del}`, input: '', output: '' };
      continue;
    }
    if (m.kind === 'fileChange') {
      const add = (m.changes || []).reduce((a, c) => a + ((String(c.diff || '').match(/^\+/gm) || []).length), 0);
      const del = (m.changes || []).reduce((a, c) => a + ((String(c.diff || '').match(/^-(?!-)/gm) || []).length), 0);
      out.push({ ...m, tool: { name: `${(m.changes || []).length} 个文件 · +${add} -${del}`, input: '', output: '' } });
      continue;
    }
    out.push(m);
  }
  return out;
}

function collapseRepeats(messages) {
  const out = [];
  for (const m of messages) {
    const prev = out[out.length - 1];
    const same = prev && prev.kind === m.kind && prev.status === m.status
      && (String(m.kind) === 'error')
      && String(prev.text || '') === String(m.text || '');
    if (same) {
      prev.__n = (prev.__n || 1) + 1;
      prev.text = String(prev.text || '').replace(/\n\n（重复 \d+ 次）$/, '') + `\n\n（重复 ${prev.__n} 次）`;
      continue;
    }
    out.push(m);
  }
  for (const m of out) delete m.__n;
  return out;
}

function compactActivityRuns(messages, keepRun = 6, foldAt = 14) {
  const out = [];
  let run = [];
  const flush = () => {
    if (!run.length) return;
    // 最近 keepRun 条永远原样显示（用户要看"现在在做什么"），
    // 其中若有进行中的活动，则从它开始全都不折。
    let keepFrom = Math.max(0, run.length - keepRun);
    run.forEach((m, i) => { if ((m.status || '') === 'inProgress') keepFrom = Math.min(keepFrom, i); });
    const head = run.slice(0, keepFrom);
    const tail = run.slice(keepFrom);
    // 桌面是把每一项活动单独列一行；只有"扫了一大堆文件/命令"时才收成一组，
    // 否则手机上一屏全是"工作过程 3 项活动"的壳，反而看不清做了什么。
    if (!head.length || run.length <= foldAt) { out.push(...run); run = []; return; }
    const counts = new Map();
    for (const m of head) { const k = foldedLabel(m); counts.set(k, (counts.get(k) || 0) + 1); }
    const top = [...counts.entries()].sort((a, b) => b[1] - a[1]).slice(0, 3)
      .map(([k, n]) => `${k} ×${n}`).join('、');
    const busy = head.some(m => (m.status || '') === 'inProgress');
    out.push({
      id: `${head[0].id || 'act'}-fold`, role: 'activity', kind: 'mcpToolCall', text: '',
      status: busy ? 'inProgress' : 'completed',
      // 折卡排在原 head 的位置上，时间必须取 head 的第一条，否则整轮时间轴会往前跳。
      at: head[0].at, atEnd: head[head.length - 1].at,
      tool: {
        name: `更早的 ${head.length} 项活动（${top}）`,
        input: '',
        output: `包含：${top}\n\n要看明细，请在电脑端打开这条会话。`,
      },
    });
    out.push(...tail);
    run = [];
  };
  for (const m of messages) {
    const stand =
      m.role !== 'activity'
      || m.kind === 'collabAgentToolCall' || m.kind === 'subAgentActivity'
      || (Array.isArray(m.attachments) && m.attachments.length)
      || m.kind === 'plan'
      // 子代理摘要就是桌面上那行「Started ⊙ 名字」，一条一个名字，绝不能折进「更早的 N 项活动」
      || /^(Finished|Started) \u2299/.test((m.tool && m.tool.name) || '')
      || /^work:/.test(m.id || '')
      || /查看图片|看图/.test((m.tool && m.tool.name) || '');
    if (stand) { flush(); out.push(m); } else { run.push(m); }
  }
  flush();
  return out;
}
function childDigest(items, steps) {
  const msgs = items.filter(i => i.kind === 'agentMessage' && i.text && String(i.text).trim());
  const first = msgs.length ? String(msgs[0].text).replace(/\s+/g, ' ').slice(0, 220) : '';
  const last = msgs.length ? String(msgs[msgs.length - 1].text).replace(/\s+/g, ' ').slice(-700) : '';
  return [`共 ${steps} 步`, first ? `开头：${first}` : '', last ? `结论：${last}` : ''].filter(Boolean).join('\n\n');
}

const KID_CACHE = new Map();   // `${cascadeId}|${kidSig}` -> {at, blocks}
const KID_TTL = 25000;

async function threadState(cfg, cascadeId, title) {
  try { await modelTable(cfg); } catch { /* 表拿不到时退回静态表 */ }
  const idx = await sessionIndex(cfg).catch(() => []);
  const self = idx.find(t => t.id === cascadeId);
  const kids = idx.filter(t => t.isSub && t.rootId === cascadeId)
    .sort((a, b) => String(a.createdAt || '').localeCompare(String(b.createdAt || '')));

  const kidSig = kids.map(k => `${k.id}:${k.stepCount}:${k.running ? 1 : 0}`).join(',');
  const kidKey = `${cascadeId}|${kidSig}`;
  const kidHit = KID_CACHE.get(kidKey);
  // 缓存里的块在下面配对时会被 splice，取用时必须深拷贝，否则第二次读就缺块
  let blocks = (kidHit && Date.now() - kidHit.at < KID_TTL) ? JSON.parse(JSON.stringify(kidHit.blocks)) : null;
  if (!blocks) blocks = [];      // [{order, role, items}]，按子代理创建顺序固定，避免每轮顺序抖动
  if (!kidHit || Date.now() - kidHit.at >= KID_TTL) await Promise.all(kids.map(async (kid, order) => {
    try {
      const [meta, r] = await Promise.all([
        childMeta(cfg, kid.id),
        lsRpc(cfg, 'GetCascadeTrajectorySteps', { cascadeId: kid.id }),
      ]);
      const steps = r.steps || [];
      const items = [];
      steps.forEach((s, i) => { for (const it of stepToItems(s, `${kid.id}:s${i}`, kid.id)) items.push(it); });
      if (!items.length) return;
      // 子代理不再把几十上百条子步骤塞进父会话：只留一条可展开的摘要（名字里带步数与状态）
      const roleName = meta.role || shortTitle(kid.title) || 'subagent';
      const done = !kid.running;
      // 子代理的报错：重试会产生一串 "API error (attempt N)"，去重后最多留两张卡
      const errSeen = new Map();
      let errCount = 0, errLast = null;
      steps.forEach(s => {
        if (!String(s.type || '').endsWith('ERROR_MESSAGE') || !s.errorMessage) return;
        const em = s.errorMessage.error || s.errorMessage || {};
        const txt = humanErrorText(em).trim();
        if (!txt) return;
        errCount += 1;
        errLast = { txt, at: toMs((s.metadata || {}).createdAt) || toMs(kid.createdAt) };
        const key = txt.replace(/^API error \(attempt \d+\):\s*/, '');
        if (!errSeen.has(key)) errSeen.set(key, errLast);
      });
      const uniq = [...errSeen.values()];
      const errItems = [];
      uniq.slice(0, uniq.length > 1 ? 1 : 2).forEach((e, i) => {
        errItems.push({
          id: `${kid.id}:err${i}`, role: 'assistant', kind: 'error', status: 'failed',
          text: `Error from ${meta.typeName || 'subagent'} (${roleName})\n\n${e.txt}`, at: e.at,
        });
      });
      if (errCount > errItems.length && errLast) {
        errItems.push({
          id: `${kid.id}:err-sum`, role: 'assistant', kind: 'error', status: 'failed',
          text: `Error from ${meta.typeName || 'subagent'} (${roleName})：共 ${errCount} 次失败\n\n最后一次：${errLast.txt.replace(/^API error \(attempt \d+\):\s*/, '')}`,
          at: errLast.at,
        });
      }
      blocks.push({ order, role: meta.role || '', items: [{
        id: `${kid.id}:summary`, role: 'activity', kind: 'mcpToolCall', text: '',
        status: done ? 'completed' : 'inProgress', at: toMs(kid.createdAt),
        tool: {
          // 反重力桌面是「过去式动词 + 名字」一行（Started/Finished ⊙ 名字），手机照抄这一行，
          // 步数与状态挪到详情里，标题保持一个名字的宽度。
          name: `${done ? 'Finished' : 'Started'} \u2299 ${roleName}`,
          badge: `${steps.length} \u6b65 \u00b7 ${done ? '\u5df2\u5b8c\u6210' : '\u8fdb\u884c\u4e2d'}`,
          typeName: meta.typeName || '',
          input: '',
          output: childDigest(items, steps.length),
        },
      }, ...errItems] });
    } catch { /* 单个子代理取不到不影响父会话 */ }
  }));
  blocks.sort((a, b) => a.order - b.order);
  if (!kidHit || Date.now() - kidHit.at >= KID_TTL) {
    KID_CACHE.set(kidKey, { at: Date.now(), blocks });
    if (KID_CACHE.size > 40) { const first = KID_CACHE.keys().next().value; KID_CACHE.delete(first); }
  }

  let traj;
  try {
    traj = await trajectoryOf(cfg, cascadeId);
  } catch (e) {
    // 会话在桌面里被删/被合并后，语言服务会对它回 404：标记成「已消失」，别再让手机端无限重连
    if (/HTTP 404/.test(String(e.message || ''))) {
      goneMark(cascadeId);
      const err = new Error('会话已被 Antigravity 删除或合并');
      err.code = 'GONE';
      throw err;
    }
    throw e;
  }
  const turns = [];
  let cur = null;
  const push = item => {
    if (item.kind === 'userMessage' || !cur) {
      cur = { id: `turn-${turns.length + 1}`, status: 'completed', startedAt: null, completedAt: null, messages: [] };
      turns.push(cur);
    }
    cur.messages.push(item);
    if (item.at) { if (cur.startedAt == null) cur.startedAt = item.at; cur.completedAt = item.at; }
  };

  const requests = [];
  // 对不上 role 的子代理（通常是 worker 自己派生的孙子代理）不能补在整段对话末尾——
  // 那会把上一次运行的卡片塞进最新的回合里（用户反馈"刚开始新一轮就显示上次的调用信息"）。
  // 记住最后一个 invoke_subagent 步之后的落点，把它们插在那里。
  let kidAnchor = null;
  traj.steps.forEach((step, i) => {
    for (const item of stepToItems(step, `s${i}`, cascadeId)) push(item);
    if (String(step.type || '').endsWith('ASK_QUESTION') && step.askQuestion && step.status !== 'CORTEX_STEP_STATUS_DONE') {
      const qs = Array.isArray(step.askQuestion.questions) ? step.askQuestion.questions : [];
      if (qs.length) {
        requests.push({
          id: `${cascadeId}|${i}`,
          method: 'item/tool/requestUserInput',
          supported: true,
          params: {
            questions: qs.map((q, qi) => ({
              id: `q${qi}`,
              question: String((q && q.question) || ''),
              multiSelect: Boolean(q && (q.isMultiSelect || q.is_multi_select || q.multiSelect || q.multi_select || q.allowMultiple)),
              options: (Array.isArray(q && q.options) ? q.options : []).map(o => ({
                label: typeof o === 'string' ? o : ((o && (o.text || o.label || o.value)) || ''),
              })).filter(o => o.label),
            })),
          },
        });
      }
    }
    if (String(step.type || '').endsWith('INVOKE_SUBAGENT') && step.invokeSubagent) {
      const subs = Array.isArray(step.invokeSubagent.subagents) ? step.invokeSubagent.subagents : [step.invokeSubagent];
      for (const sub of subs) {
        const role = sub.role || '';
        if (!blocks.length) continue;
        const hit = blocks.findIndex(b => b.role && b.role === role);
        // 角色对不上就按创建顺序取下一个：子代理块的位置必须只由「第几个 invoke_subagent」决定，
        // 否则新步一到就会被搬到别处，delta 每次都重编整段（手机上表现为一直闪）。
        const [block] = blocks.splice(hit >= 0 ? hit : 0, 1);
        // 子代理自己的 createdAt 在 DB 里常常是空的 → 时间轴会出现 00:00:00 的倒序；
        // 缺时间就沿用父轨迹这一步的时间，保证整条时间线单调。
        const stepAt = toMs((step.metadata || {}).createdAt) || 0;
        for (const item of block.items) { if (!item.at) item.at = stepAt; push(item); }
      }
      if (cur) kidAnchor = { turn: cur, index: cur.messages.length };
    }
  });
  // 剩余（role 对不上的）子代理：插在最后一个 invoke_subagent 之后；没有锚点才落到末尾。
  const strayItems = [];
  for (const block of blocks) for (const item of block.items) strayItems.push(item);
  if (strayItems.length) {
    const anchorAt = kidAnchor && kidAnchor.turn && kidAnchor.turn.messages.length
      ? (kidAnchor.turn.messages[kidAnchor.turn.messages.length - 1].at || 0) : 0;
    for (const item of strayItems) if (!item.at && anchorAt) item.at = anchorAt;
    if (kidAnchor && kidAnchor.turn) kidAnchor.turn.messages.splice(kidAnchor.index, 0, ...strayItems);
    else for (const item of strayItems) push(item);
  }

  // 首屏只保留最近 windowTurns 轮，并按消息预算从尾部再收一次（至少留一轮）。
  let startTurn = Math.max(0, turns.length - windowTurns(cascadeId));
  let budget = windowBudget(cascadeId);
  let k = turns.length;
  while (k > startTurn) {
    const n = turns[k - 1].messages.length;
    if (budget - n < 0 && k < turns.length) break;
    budget -= n;
    k -= 1;
  }
  startTurn = Math.max(startTurn, k);
  // 点一次「加载更早」至少要真的多给一轮，否则遇到单轮超长会话会点了没反应。
  const minKeep = 2 + (WINDOWS.get(cascadeId) || 0);
  if (turns.length - startTurn < minKeep) startTurn = Math.max(0, turns.length - minKeep);
  const shown = turns.slice(startTurn);
  const trimmed = startTurn > 0;

  // 每次 update_steps 都会产出一份清单，桌面只渲染最后一份（其余是隐藏的中间态）。
  // 首屏只画最近 80 条，清单往往已被划到更早的位置，所以把它挂到最后一条消息之后，
  // 手机上一进来就能看到"现在做到第几步"。
  let lastPlan = null;
  let lastPlanTurn = -1;
  turns.forEach((t, ti) => {
    for (const m of t.messages) if (m.kind === 'plan' && Array.isArray(m.plan)) { lastPlan = m; lastPlanTurn = ti; }
  });
  turns.forEach(t => { t.messages = t.messages.filter(m => m.kind !== 'plan'); });
  // 工作过程折叠（放在窗口计算前，消息少了首屏也轻）
  for (const t of turns) t.messages = compactActivityRuns(mergeFileChanges(collapseRepeats(insertWorkSummaries(t.messages))));
  // 清单卡放回它所属那一轮的开头（就贴在用户提问下面），跟反重力桌面一致；
  // 之前挂到最后一条消息之后，会让「时间轴」看起来乱掉（清单比后面的活动还早）。
  // 清单所属那一轮可能已经滑出窗口（长会话里 update_steps 常常在更早的位置）。
  // 那时把清单钉在窗口第一轮的开头，保证"现在做到第几步"始终看得见，也不会打乱这一轮的先后。
  if (lastPlan) {
    const ownTurn = lastPlanTurn >= 0 ? turns[lastPlanTurn] : null;
    if (ownTurn && lastPlanTurn >= startTurn) {
      const planAt = lastPlan.at || 0;
      let at = ownTurn.messages.findIndex(m => m.at && m.at >= planAt);
      if (at < 0) at = ownTurn.messages.length;
      ownTurn.messages.splice(at, 0, lastPlan);
    } else if (shown[0]) {
      const at = shown[0].messages.length ? 1 : 0;
      shown[0].messages.splice(at, 0, lastPlan);
    }
  }
  // 运行状态以本次轨迹读取为准（DB 的 status 有时滞后），DB 只作补充。
  const runningNow = traj.status === 'CASCADE_RUN_STATUS_RUNNING' || !!(self && self.running);
  turns.forEach((t, i) => {
    t.status = runningNow && i === turns.length - 1 ? 'inProgress' : 'completed';
    if (t.status === 'inProgress') t.completedAt = null;
  });
  // 回合用时交给前端原生 footer（remote.js 的 remote-turn-status 已按 startedAt/completedAt 计算），
  // 这里不再注入重复的"用时"卡片。
  // 正在跑的回合尾巴上放一条"现在在做什么"，否则手机上最后一条永远是已完成的卡片，
  // 看起来像是上一次对话的内容（用户反馈）。
  if (runningNow && turns.length) {
    const last = turns[turns.length - 1];
    const tail = [...last.messages].reverse().find(m => m.role === 'activity')
      || [...last.messages].reverse().find(m => m.role === 'assistant');
    const label = (tail && ((tail.tool && tail.tool.name) || '正在推理')) || '正在推理';
    const spent = '正在执行';
    last.messages.push({
      id: `${cascadeId}:live`, role: 'activity', kind: 'reasoning', status: 'inProgress', text: '',
      at: Date.now(),
      tool: {
        name: '正在工作…',
        input: '',
        output: `${spent}，最近一步：${String(label).slice(0, 80)}`,
      },
    });
  }

  // 时间轴归一：个别条目（子代理摘要、清单卡、补插的活动）没有时间或比前一条早，
  // 手机上就会出现"倒着走"的观感。这里按轮做一次单调化，缺时间就补上一次已知时间。
  for (const t of turns) {
    let last = 0;
    for (const m of t.messages) {
      const at = Number(m.at) || 0;
      if (!at || at < last) m.at = last || at;
      last = Number(m.at) || last;
    }
  }

  const firstUser = turns.flatMap(t => t.messages).find(m => m.kind === 'userMessage');
  // 会话页显示「这个对话真正的模型」：优先该会话自己的设置，其次轨迹里的真值；
  // 绝不套用全局默认（那会让所有历史会话都显示成同一个模型）。
  // 偏好只在「比最后一次发送更新」时才算数：桌面上改过模型之后，桥里的旧偏好必须让位给轨迹。
  const allPrefs = prefsMap();
  const defaultPrefs = allPrefs._default || {};
  const rawPrefs = allPrefs[cascadeId] || {};
  // 容差 3 分钟：从面板点发送时先写偏好、几秒后才产生 USER_INPUT，否则每次都被判成过期。
  const prefsStale = !rawPrefs.at || (traj.lastUserAt && rawPrefs.at + 180000 < traj.lastUserAt);
  const ownPrefs = prefsStale ? {} : rawPrefs;
  // 轨迹里「真正在跑」的模型优先于 Orchestrator 路由名（桌面也是这么显示的）
  const shownModel = traj.shownModel || traj.effective || traj.model;
  const base = modelBaseOf(ownPrefs.model) || modelBaseOf(shownModel) || null;
  const serverPresetMode = PRESET_TO_MODE[(self && self.permissionPreset) || '']
    || PRESET_TO_MODE[traj.permissionPreset || '']
    || null;
  const explicitPolicyMode = traj.autoPolicy === 'CASCADE_COMMANDS_AUTO_EXECUTION_EAGER' ? 'full-access'
    : traj.autoPolicy === 'CASCADE_COMMANDS_AUTO_EXECUTION_OFF' ? 'read-only'
    : traj.autoPolicy === 'CASCADE_COMMANDS_AUTO_EXECUTION_AUTO' ? 'auto-decide'
    : null;
  const mode = serverPresetMode
    || ownPrefs.permissionMode
    || explicitPolicyMode
    || readHostDefaultPermissionMode()
    || defaultPrefs.permissionMode
    || 'full-access';
  return {
    id: cascadeId,
    historyComplete: !trimmed,
    hasEarlierMessages: trimmed,
    historyRevision: shown.length,
    title: title || (self && self.title) || (firstUser ? shortTitle(firstUser.text) : '未命名会话'),
    cwd: (self && self.cwd) || '',
    status: runningNow ? 'inProgress' : 'completed',
    model: base,
    effort: ownPrefs.effort || traj.shownEffort || effortOf(shownModel),
    permissionMode: mode,
    serviceTier: null,
    goalAvailability: 'unsupported',
    turns: shown.map(t => ({ ...t, startedAt: t.startedAt ?? null, completedAt: t.completedAt ?? null })),
    requests,
  };
}

// ─────────────────────────────── HTTP ───────────────────────────────

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.json': 'application/json; charset=utf-8',
  '.ico': 'image/x-icon',
};

function webRoot() {
  const candidates = [
    path.join(__dirname, '..', 'web'),
    path.join(__dirname, 'web'),
  ];
  return candidates.find(p => fs.existsSync(p)) || candidates[0];
}

const GZIP_THRESHOLD_BYTES = 4 * 1024;

function computeWeakEtag(buf) {
  const h = crypto.createHash('sha1').update(buf).digest('base64url').slice(0, 20);
  return `W/"${buf.length.toString(16)}-${h}"`;
}

function etagMatches(ifNoneMatch, etag) {
  if (!ifNoneMatch || !etag) return false;
  const raw = String(ifNoneMatch).trim();
  if (!raw) return false;
  if (raw === '*') return true;
  const norm = s => String(s || '').trim().replace(/^W\//i, '');
  const target = norm(etag);
  return raw.split(',').some(part => norm(part) === target);
}

function send(res, code, body, headers = {}, opts = {}) {
  const isBuf = Buffer.isBuffer(body);
  const type = isBuf ? 'application/octet-stream' : typeof body === 'string' ? 'text/plain; charset=utf-8' : 'application/json; charset=utf-8';
  const rawBuf = isBuf ? body : Buffer.from(typeof body === 'string' ? body : JSON.stringify(body), 'utf8');
  const req = res && res.req;
  const isGet = Boolean(req && String(req.method || '').toUpperCase() === 'GET');
  const wantEtag = Boolean(opts && opts.etag && isGet && code === 200);
  let etag = '';
  if (wantEtag) {
    etag = headers.etag || headers.ETag || computeWeakEtag(rawBuf);
    const inm = req && req.headers && req.headers['if-none-match'];
    if (etagMatches(inm, etag)) {
      res.writeHead(304, {
        'cache-control': 'private, no-cache',
        etag,
        vary: 'Accept-Encoding',
        'x-content-type-options': 'nosniff',
        ...headers,
      });
      res.end();
      return;
    }
  }
  const accept = String((req && req.headers && req.headers['accept-encoding']) || '');
  const ct = String(headers['content-type'] || headers['Content-Type'] || type);
  const compressible = !isBuf || /^(text\/|application\/(json|javascript|xml)|image\/svg\+xml)/i.test(ct);
  const gz = compressible && rawBuf.length >= GZIP_THRESHOLD_BYTES && /\bgzip\b/i.test(accept);
  const baseHeaders = {
    'content-type': type,
    'cache-control': etag ? 'private, no-cache' : 'no-store',
    'x-content-type-options': 'nosniff',
    ...(etag ? { etag } : {}),
  };
  if (!gz) {
    res.writeHead(code, {
      ...baseHeaders,
      'content-length': rawBuf.length,
      ...headers,
    });
    res.end(rawBuf);
    return;
  }
  // 异步 gzip（level 4）释放主线程事件循环
  return new Promise(resolve => {
    zlib.gzip(rawBuf, { level: 4 }, (err, gzBuf) => {
      if (res.writableEnded || res.destroyed) return resolve();
      if (err || !gzBuf) {
        res.writeHead(code, {
          ...baseHeaders,
          'content-length': rawBuf.length,
          ...headers,
        });
        res.end(rawBuf);
        return resolve();
      }
      res.writeHead(code, {
        ...baseHeaders,
        'content-length': gzBuf.length,
        'content-encoding': 'gzip',
        vary: 'Accept-Encoding',
        ...headers,
      });
      res.end(gzBuf);
      resolve();
    });
  });
}

function fail(res, code, message) { return send(res, code, { status: 'failed', message }); }

function readBody(req, limit = 1 << 20) {
  return new Promise((resolve, reject) => {
    let len = 0;
    let failed = false;
    const chunks = [];
    req.on('data', c => {
      len += c.length;
      if (failed) {
        if (len > limit + 65536) req.destroy();
        return;
      }
      if (len > limit) {
        failed = true;
        reject(new Error('body too large'));
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => {
      if (failed) return;
      const raw = Buffer.concat(chunks).toString('utf8');
      if (!raw) return resolve({});
      try { resolve(JSON.parse(raw)); } catch (e) { reject(new Error('invalid json')); }
    });
    req.on('error', e => { if (!failed) reject(e); });
  });
}

let AGY_UPDATER = null;
function getAgyUpdater(cfg) {
  if (!AGY_UPDATER) {
    AGY_UPDATER = createAgyUpdater({
      dataDir: DATA,
      log,
      getLsInfo: async () => {
        try { return await getLS(cfg || loadConfig()); } catch { return null; }
      },
    });
  }
  return AGY_UPDATER;
}

let QUEUED_STORE = null;
function getQueuedStore() {
  if (!QUEUED_STORE) {
    QUEUED_STORE = createQueuedMessageStore({ dataDir: DATA, log });
    QUEUED_STORE.load();
  }
  return QUEUED_STORE;
}

let V2_ENGINE = null;
function v2Engine() {
  if (!V2_ENGINE) {
    V2_ENGINE = createTimelineV2({
      lsRpc, sessionIndex, readProjects, projectForPath, modelTable, baseById,
      nameOfEnum, modelBaseOf, effortOf, familyOfModel, ORCH_BY_FAMILY,
      PRESET_TO_MODE, readHostDefaultPermissionMode, prefsMap, photoAttachment, uriToPath, shortPath,
      readUri, prettyJson, textOf, cmdPurpose, humanErrorText, shortTitle,
      toMs, goneMark, goneHas, childMeta, resolveSideQuestionMeta,
      listBackgroundTasks: cachedBackgroundTasks,
      getSwarmSummary: swarmBoard.getSwarmSummary,
      getSwarmMembers: swarmBoard.getSwarmMembers,
      log,
    });
  }
  return V2_ENGINE;
}

function verifyWriteCsrf(req, s) {
  const auth = String((req && req.headers && req.headers.authorization) || '');
  if (/^Bearer\s+/i.test(auth) || (req && req.headers && req.headers['x-agy-token'])) return true;
  if (!s || !s.csrf) return true;
  const hdr = String((req && req.headers && req.headers['x-csrf-token']) || '').trim();
  return sec.safeEqualStr(hdr, s.csrf);
}
const verifyV2WriteAuth = verifyWriteCsrf;

function collectFileRoots(extraCwd) {
  const roots = [];
  for (const p of readProjects()) if (p && p.folder) roots.push(p.folder);
  if (extraCwd) roots.push(extraCwd);
  if (DB_CACHE && Array.isArray(DB_CACHE.rows)) {
    for (const row of DB_CACHE.rows) {
      try {
        const uris = JSON.parse((row && row.workspace_uris) || '[]');
        if (Array.isArray(uris)) {
          for (const u of uris) { const a = absOfUri(u); if (a) roots.push(a); }
        }
      } catch {}
    }
  }
  return { dataDir: DATA, roots };
}

async function resolveFilesBatchV2(cfg, body) {
  const threadId = String((body && body.threadId) || '');
  const paths = Array.isArray(body && body.paths) ? body.paths.slice(0, 48) : [];
  let cwd = String((body && body.cwd) || '');
  if (!cwd && threadId) {
    try {
      const hit = (await sessionIndex(cfg)).find(t => t.id === threadId);
      if (hit && hit.cwd) cwd = hit.cwd;
    } catch { /* 忽略 */ }
  }
  const safeRoots = collectFileRoots(cwd);
  const okFile = p => { try { return Boolean(p) && fs.existsSync(p) && fs.statSync(p).isFile(); } catch { return false; } };
  const results = {};
  for (const rawPath of paths) {
    const key = String(rawPath || '');
    if (!key) continue;
    let abs = resolveReference(key, cwd);
    if (!okFile(abs)) abs = worktreeFallback(abs) || abs;
    if (!okFile(abs)) {
      results[key] = { ok: false, missing: true, unavailableReason: '文件不存在或已随临时工作树清理' };
      continue;
    }
    const origName = path.basename(abs);
    if (!sec.isSafeServePath(abs, cfg, safeRoots)) {
      const mirrored = mirrorTempImageIfAllowed(abs, cfg);
      if (mirrored) {
        abs = mirrored.abs;
      } else {
        results[key] = { ok: false, forbidden: true, unavailableReason: '路径不在允许访问的工作区范围内' };
        continue;
      }
    }
    const h = rememberFile(abs);
    const meta = fileMeta(abs);
    meta.name = origName || meta.name;
    const isImage = /^image\//i.test(meta.mime);
    const isHtml = /^\.(?:html?|xhtml)$/i.test(path.extname(abs));
    const tidSeg = threadId || '_';
    results[key] = {
      ok: true,
      file: {
        name: meta.name,
        size: meta.size,
        mime: meta.mime,
        downloadUrl: `/api/sessions/${tidSeg}/files/${h}`,
        ...(isHtml ? { previewUrl: `/api/sessions/${tidSeg}/preview/${h}/${encodeURIComponent(meta.name)}` } : {}),
        isImage,
      },
    };
  }
  return { status: 'ok', results };
}

// ─────────────────────────────── AGY 实时额度 (/api/v2/quota) ───────────────────────────────

const AGY_QUOTA_TTL_MS = 30 * 1000;
let AGY_QUOTA_CACHE = { at: 0, snapshot: null };

const AGY_QUOTA_POOL_META = {
  shared_gemini_main: { label: 'Gemini 共享池', shortLabel: 'Gemini', order: 0 },
  shared_gemini_neon: { label: 'Gemini 4 Neon', shortLabel: 'Neon', order: 1 },
  shared_gemini_carbon: { label: 'Gemini 4 Carbon', shortLabel: 'Carbon', order: 2 },
  shared_gemini_argon: { label: 'Gemini 4 Argon / Orchestrator', shortLabel: 'Argon', order: 3 },
  shared_3p_pool: { label: 'Claude / GPT-OSS 第三方共享池', shortLabel: 'Claude/3P', order: 4 },
};
const AGY_QUOTA_DECORATIVE_TAG_RE = /^(new|beta|preview|alpha|experimental|recommended|updated|hot|popular|最新|预览|預覽|推荐|推薦)$/i;
const AGY_QUOTA_EFFORT_PAREN_RE = /^(.*?)\s*[(（]\s*(extra\s*high|x[-_]?high|low|medium|high|minimal|none|max|ultra)\s*[)）]\s*$/i;
const AGY_QUOTA_EFFORT_SUFFIX_RE = /^(.*?)[\s_-]+(extra\s*high|x[-_]?high|low|medium|high|minimal|none|max|ultra)$/i;

function agyNumOrNull(v) {
  if (v === undefined || v === null || v === '') return null;
  const n = typeof v === 'number' ? v : (typeof v === 'string' && /^-?\d+(\.\d+)?$/.test(v.trim()) ? Number(v.trim()) : NaN);
  return Number.isFinite(n) ? n : null;
}

function agyFractionToPct(fraction) {
  if (fraction === null || fraction === undefined || !Number.isFinite(Number(fraction))) return null;
  const clamped = Math.max(0, Math.min(1, Number(fraction)));
  return Math.round(clamped * 1000) / 10;
}

function agyResetsInSec(iso, nowMs) {
  if (!iso || typeof iso !== 'string') return null;
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? Math.max(0, Math.round((ms - nowMs) / 1000)) : null;
}

function parseAgyAccount(userStatusRes) {
  const us = (userStatusRes && (userStatusRes.userStatus || userStatusRes)) || null;
  if (!us || typeof us !== 'object') return null;
  const name = typeof us.name === 'string' ? us.name.trim() : '';
  const email = typeof us.email === 'string' ? us.email.trim() : '';
  if (!name && !email) return null;
  return { name: name || null, email: email || null };
}

function parseAgyPlanAndCredits(userStatusRes) {
  const us = (userStatusRes && (userStatusRes.userStatus || userStatusRes)) || null;
  if (!us || typeof us !== 'object') return { plan: null, planMeta: null, credits: null };
  const userTier = (us.userTier && typeof us.userTier === 'object') ? us.userTier : {};
  const planStatus = (us.planStatus && typeof us.planStatus === 'object') ? us.planStatus : {};
  const planInfo = (planStatus.planInfo && typeof planStatus.planInfo === 'object') ? planStatus.planInfo : {};
  const rawTierName = String(userTier.name || planInfo.planName || '').trim();
  const rawTeamsTier = typeof planInfo.teamsTier === 'string' ? planInfo.teamsTier.trim() : '';
  const tierIdStr = String(userTier.id || '').trim();
  const isGoogleAiTier = /^g1-/i.test(tierIdStr)
    || /^google\s+ai/i.test(String(userTier.name || '').trim())
    || (Array.isArray(userTier.availableCredits) && userTier.availableCredits.some(c => c && /GOOGLE_ONE_AI/i.test(String(c.creditType || ''))));
  let promptAvailable = agyNumOrNull(planStatus.availablePromptCredits);
  let promptMonthly = agyNumOrNull(planInfo.monthlyPromptCredits);
  let flowAvailable = agyNumOrNull(planStatus.availableFlowCredits);
  let flowMonthly = agyNumOrNull(planInfo.monthlyFlowCredits);
  // Google AI (g1-*) 套餐按 5h/7d 窗口配额计费，旧版 Codeium/Windsurf 固定占位值 500/50000 与 100/150000 需过滤
  if (isGoogleAiTier) {
    if (promptAvailable === 500 && promptMonthly === 50000) {
      promptAvailable = null;
      promptMonthly = null;
    }
    if (flowAvailable === 100 && flowMonthly === 150000) {
      flowAvailable = null;
      flowMonthly = null;
    }
  }
  const hasAnyCredits = promptAvailable !== null || promptMonthly !== null || flowAvailable !== null || flowMonthly !== null;
  const credits = hasAnyCredits
    ? { promptAvailable, promptMonthly, flowAvailable, flowMonthly }
    : null;
  const hasTierEvidence = Boolean(
    rawTierName || tierIdStr || rawTeamsTier || hasAnyCredits
  );
  if (!hasTierEvidence) return { plan: null, planMeta: null, credits };
  let tierKey = 'custom';
  let tierName = rawTierName || rawTeamsTier || '未知套餐';
  let planName = String(planInfo.planName || tierName).trim() || tierName;
  if (/ultra/i.test(rawTierName) || /ultra/i.test(tierIdStr) || /pro_ultimate|teams_tier_ultra/i.test(rawTeamsTier)) {
    tierKey = 'ultra';
    const sub = rawTierName.match(/ultra\s*([0-9a-zA-Z\-_]+)/i);
    tierName = (sub && !['plan', 'tier'].includes(sub[1].toLowerCase())) ? `Google AI Ultra (${sub[1]})` : 'Google AI Ultra';
    planName = (sub && !['plan', 'tier'].includes(sub[1].toLowerCase())) ? `Ultra (${sub[1]})` : 'Ultra';
  } else if (/pro/i.test(rawTierName) || /pro/i.test(tierIdStr) || /^teams_tier_pro$/i.test(rawTeamsTier)) {
    tierKey = 'pro';
    tierName = 'Google AI Pro';
    planName = 'Pro';
  } else if (/plus/i.test(rawTierName) || /plus/i.test(tierIdStr) || /^teams_tier_plus$/i.test(rawTeamsTier)) {
    tierKey = 'plus';
    tierName = 'Google AI Plus';
    planName = 'Plus';
  } else if (/free/i.test(rawTierName) || /free/i.test(tierIdStr) || /^teams_tier_free$/i.test(rawTeamsTier)) {
    tierKey = 'free';
    tierName = 'Free';
    planName = 'Free';
  }
  const plan = { tierKey, tierName, planName, teamsTier: rawTeamsTier || null };
  return { plan, planMeta: { ...plan, tierId: tierIdStr || null }, credits };
}

function agyAllowedTierSet(planMeta) {
  if (!planMeta || typeof planMeta !== 'object') return null;
  const tk = String(planMeta.tierKey || '').trim().toLowerCase();
  const tid = String(planMeta.tierId || '').trim().toLowerCase();
  const tt = String(planMeta.teamsTier || '').trim().toLowerCase();
  if ((!tk || tk === 'unknown') && !tid && !tt) return null;
  const set = new Set();
  if (tid) set.add(tid);
  if (tt) set.add(tt);
  if (tk && tk !== 'unknown' && tk !== 'custom') set.add(tk);
  const isUltra = tk === 'ultra' || tid === 'g1-ultra-tier' || tt === 'teams_tier_pro_ultimate' || tt === 'teams_tier_ultra';
  const isPro = !isUltra && (tk === 'pro' || tid === 'g1-pro-tier' || tt === 'teams_tier_pro');
  if (isUltra) {
    ['ultra', 'g1-ultra-tier', 'teams_tier_pro_ultimate', 'teams_tier_ultra', 'ultimate', 'teams_tier_pro', 'g1-pro-tier', 'pro'].forEach(v => set.add(v));
  } else if (isPro) {
    ['pro', 'g1-pro-tier', 'teams_tier_pro'].forEach(v => set.add(v));
  } else if (tk === 'plus' || tid === 'g1-plus-tier' || tt === 'teams_tier_plus') {
    ['plus', 'g1-plus-tier', 'teams_tier_plus'].forEach(v => set.add(v));
  } else if (tk === 'free' || tid === 'free-tier' || tt === 'teams_tier_free') {
    ['free', 'free-tier', 'teams_tier_free'].forEach(v => set.add(v));
  }
  return set.size > 0 ? set : null;
}

function classifyAgyModelUnavailable(item, planMeta) {
  if (!item || typeof item !== 'object') return false;
  const tagTitle = typeof item.tagTitle === 'string' ? item.tagTitle.trim() : '';
  const isTagUnavail = Boolean(tagTitle) && !AGY_QUOTA_DECORATIVE_TAG_RE.test(tagTitle)
    && /unavailable|disabled|不可用|无权限|無權限/i.test(tagTitle);
  let tierBlocked = false;
  if (Array.isArray(item.allowedTiers) && item.allowedTiers.length > 0) {
    const allowed = agyAllowedTierSet(planMeta);
    if (allowed) tierBlocked = !item.allowedTiers.some(v => allowed.has(String(v || '').trim().toLowerCase()));
  }
  return Boolean(
    item.disabled === true || item.enabled === false || item.unavailable === true
    || item.isUnavailable === true || item.status === 'unavailable' || isTagUnavail || tierBlocked
  );
}

function parseAgyQuotaFraction(rawQuota, { unavailable = false, allowProto3Zero = false } = {}) {
  if (!rawQuota || typeof rawQuota !== 'object') return { fraction: null, hasValue: false, isExhausted: false };
  for (const c of [rawQuota.remainingFraction, rawQuota.remaining_fraction, rawQuota.fraction]) {
    if (typeof c === 'number' && Number.isFinite(c)) {
      const f = Math.max(0, Math.min(1, c));
      return { fraction: f, hasValue: true, isExhausted: f === 0 };
    }
  }
  for (const rawAmt of [rawQuota.remainingAmount, rawQuota.remaining_amount, rawQuota.remaining]) {
    const amt = agyNumOrNull(rawAmt);
    if (amt !== null) {
      if (amt <= 0) return { fraction: 0, hasValue: true, isExhausted: true };
      const total = agyNumOrNull(rawQuota.limit ?? rawQuota.totalAmount ?? rawQuota.total);
      if (total !== null && total > 0) {
        const f = Math.max(0, Math.min(1, amt / total));
        return { fraction: f, hasValue: true, isExhausted: f === 0 };
      }
      return { fraction: null, hasValue: false, isExhausted: false };
    }
  }
  const resetStr = rawQuota.resetTime || rawQuota.reset_time;
  const hasValidReset = typeof resetStr === 'string' && resetStr.trim().length > 0 && Number.isFinite(Date.parse(resetStr));
  if (allowProto3Zero && !unavailable && rawQuota.disabled !== true && hasValidReset) {
    return { fraction: 0, hasValue: true, isExhausted: true };
  }
  return { fraction: null, hasValue: false, isExhausted: false };
}

function agyNormLookup(s) {
  return String(s || '').toLowerCase().replace(/\([^)]*\)/g, ' ')
    .replace(/\b(low|medium|high|xhigh|minimal|extra\s*high)\b/gi, ' ')
    .replace(/[^a-z0-9.\u4e00-\u9fa5]+/g, ' ').replace(/\s+/g, ' ').trim();
}

function agyFoldProduct(item) {
  const rawId = String(item.modelId || (item.modelOrAlias && item.modelOrAlias.model) || item.model || '').trim();
  let label = String(item.label || item.displayName || item.modelDisplayName || '').trim();
  if (label) {
    const mp = AGY_QUOTA_EFFORT_PAREN_RE.exec(label);
    if (mp) label = mp[1].trim();
    else {
      const ms = AGY_QUOTA_EFFORT_SUFFIX_RE.exec(label);
      if (ms) label = ms[1].trim();
    }
  }
  if (!label && rawId) {
    const mi = /^(.+?)[-_](extra[-_]?high|x[-_]?high|low|medium|high|minimal|none|max|ultra)$/i.exec(rawId);
    label = mi ? mi[1].trim() : rawId;
  }
  if (!label) label = 'Unknown';
  const slug = label.toLowerCase().replace(/[^a-z0-9.\u4e00-\u9fa5]+/g, '-').replace(/^-+|-+$/g, '') || rawId.toLowerCase() || 'unknown';
  return { productKey: slug, productLabel: label };
}

function agySharedGroupKeyOf(raw, fallbackSlug) {
  const text = typeof raw === 'object'
    ? [raw.modelId, raw.model, raw.label, raw.displayName, raw.modelDisplayName, raw.modelOrAlias && raw.modelOrAlias.model, raw.groupId, raw.description].filter(Boolean).join(' ')
    : String(raw || '');
  const s = text.toLowerCase().trim();
  const geminiFamilies = [
    s.includes('neon') || s.includes('gemini-4-neon') || s.includes('m534') || s.includes('m537'),
    s.includes('carbon') || s.includes('gemini-4-carbon') || s.includes('m670') || s.includes('m427'),
    s.includes('argon') || s.includes('gemini-4-argon') || s.includes('m668') || s.includes('m681'),
    s.includes('helium') || s.includes('gemini-helium'),
    s.includes('hydrogen') || s.includes('gemini-4-hydrogen') || s.includes('flash'),
  ].filter(Boolean).length;
  if (geminiFamilies >= 2) return 'shared_gemini_main';
  if (s.includes('neon') || s.includes('gemini-4-neon') || s.includes('m534') || s.includes('m537')) return 'shared_gemini_neon';
  if (s.includes('carbon') || s.includes('gemini-4-carbon') || s.includes('m670') || s.includes('m427')) return 'shared_gemini_carbon';
  if (s.includes('argon') || s.includes('gemini-4-argon') || s.includes('m668') || s.includes('m681')
    || /\bgemini-pro-orchestrator(?:-(?:argon|g1(?:-pro)?))?(?![a-z0-9-])/.test(s)) return 'shared_gemini_argon';
  if (s.includes('3p') || s.includes('claude') || s.includes('opus') || s.includes('sonnet') || s.includes('gpt-oss') || /\bgpt\b/.test(s)) return 'shared_3p_pool';
  if (s.includes('helium') || s.includes('gemini-helium')
    || s.includes('hydrogen') || s.includes('gemini-4-hydrogen') || s.includes('flash')
    || (s.includes('pro') && (s.includes('gemini-3') || s.includes('gemini-4')))) return 'shared_gemini_main';
  const clean = String(fallbackSlug || '').replace(/[^a-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '');
  return clean ? `shared_${clean}` : 'shared_other';
}

function agyExtractSummaryModels(g) {
  if (Array.isArray(g.modelIds) && g.modelIds.length) return g.modelIds.map(String).filter(Boolean);
  const desc = typeof g.description === 'string' ? g.description.trim() : '';
  const m = desc.match(/models\s+within\s+this\s+group\s*:\s*([^\n\r]+)/i);
  return m ? m[1].split(/[,，、;；]+/).map(x => x.trim()).filter(Boolean) : [];
}

function agyBucketMeta(windowStr, bucketId) {
  const w = String(windowStr || bucketId || '').toLowerCase();
  if (w.includes('5h') || w.includes('5_hour') || w.includes('hour')) return { id: '5h', label: '5h 窗口', rank: 0 };
  if (w.includes('24h') || w.includes('daily') || w.includes('day')) return { id: '24h', label: '24h 窗口', rank: 1 };
  if (w.includes('7d') || w.includes('weekly') || w.includes('week')) return { id: '7d', label: '7d 窗口', rank: 2 };
  return { id: String(bucketId || w || 'quota'), label: '当前窗口', rank: 10 };
}

function agySelectPrimaryBucket(buckets) {
  const list = Array.isArray(buckets) ? buckets.filter(Boolean) : [];
  if (!list.length) return null;
  const priced = list.filter(b => b.remainingPct !== null && Number.isFinite(b.remainingPct));
  if (!priced.length) return list[0];
  return priced.slice().sort((a, b) => {
    const d = a.remainingPct - b.remainingPct;
    if (Math.abs(d) > 1e-6) return d;
    if (a._rank !== b._rank) return a._rank - b._rank;
    return String(a.id).localeCompare(String(b.id));
  })[0];
}

function agyNormalizeAvailableModels(availRes) {
  const root = (availRes && (availRes.response || availRes)) || {};
  const map = (root.models && typeof root.models === 'object') ? root.models : {};
  const enumMeta = new Map();
  const fallbackConfigs = [];
  for (const [fullId, v] of Object.entries(map)) {
    if (!v || typeof v !== 'object') continue;
    const enumId = String(v.model || '').trim();
    if (enumId) enumMeta.set(enumId, { modelId: fullId, displayName: v.displayName || fullId });
    if (v.isHistorical === true || MODEL_SKIP.test(fullId)) continue;
    if (v.quotaInfo || v.displayName) {
      fallbackConfigs.push({ ...v, modelId: fullId, label: v.displayName || fullId, modelOrAlias: enumId ? { model: enumId } : undefined });
    }
  }
  return { enumMeta, fallbackConfigs };
}

function agyParseSummaryGroups(quotaSummaryRes, nowMs) {
  const root = (quotaSummaryRes && (quotaSummaryRes.response || quotaSummaryRes)) || null;
  const rawGroups = Array.isArray(root && root.groups) ? root.groups : [];
  return rawGroups.map((g, idx) => {
    const title = String(g.displayName || g.name || g.groupId || `配额组 ${idx + 1}`).trim();
    const explicitModels = agyExtractSummaryModels(g);
    const hints = [g.groupId, title, g.description, ...explicitModels].filter(Boolean).join(' ');
    const fallbackId = `group_${String(g.groupId || agyNormLookup(title).replace(/\s+/g, '-') || idx)}`;
    const id = agySharedGroupKeyOf(hints, '') === 'shared_other' ? fallbackId : agySharedGroupKeyOf(hints, '');
    const buckets = (Array.isArray(g.buckets) ? g.buckets : []).map((b, bIdx) => {
      const pf = parseAgyQuotaFraction(b, { unavailable: Boolean(b && b.disabled), allowProto3Zero: false });
      const meta = agyBucketMeta(b && b.window, (b && (b.bucketId || b.id)) || `bucket-${bIdx}`);
      const iso = (b && (b.resetTime || b.reset_time)) ? String(b.resetTime || b.reset_time) : null;
      const validIso = (iso && Number.isFinite(Date.parse(iso))) ? iso : null;
      return {
        id: meta.id, label: meta.label, _rank: meta.rank,
        remainingPct: agyFractionToPct(pf.fraction),
        resetsAt: validIso, resetsInSec: agyResetsInSec(validIso, nowMs),
      };
    });
    return { id, title, explicitModels, normModels: explicitModels.map(agyNormLookup).filter(Boolean), buckets };
  });
}

function buildAgyQuotaSnapshot({ userStatusRes, quotaSummaryRes, availModelsRes, nowMs = Date.now() }) {
  const us = (userStatusRes && (userStatusRes.userStatus || userStatusRes)) || null;
  const account = parseAgyAccount(userStatusRes);
  const { plan, planMeta, credits } = parseAgyPlanAndCredits(userStatusRes);
  const { enumMeta, fallbackConfigs } = agyNormalizeAvailableModels(availModelsRes);
  const rawUserConfigs = Array.isArray(us && us.cascadeModelConfigData && us.cascadeModelConfigData.clientModelConfigs)
    ? us.cascadeModelConfigData.clientModelConfigs : [];
  const rawConfigs = rawUserConfigs.length > 0 ? rawUserConfigs : fallbackConfigs;
  const summaryGroups = agyParseSummaryGroups(quotaSummaryRes, nowMs);

  const products = new Map();
  for (const rawCfg of rawConfigs) {
    if (!rawCfg || typeof rawCfg !== 'object' || rawCfg.isHistorical === true) continue;
    const enumId = String((rawCfg.modelOrAlias && rawCfg.modelOrAlias.model) || '').trim();
    const meta = enumId ? enumMeta.get(enumId) : null;
    const item = meta ? { ...rawCfg, modelId: rawCfg.modelId || meta.modelId, label: rawCfg.label || meta.displayName } : rawCfg;
    const fold = agyFoldProduct(item);
    const unavailable = classifyAgyModelUnavailable(item, planMeta);
    const qi = (item.quotaInfo && typeof item.quotaInfo === 'object') ? item.quotaInfo : {};
    const pf = parseAgyQuotaFraction(qi, { unavailable, allowProto3Zero: true });
    const resetIso = (typeof (qi.resetTime || qi.reset_time) === 'string' && Number.isFinite(Date.parse(qi.resetTime || qi.reset_time)))
      ? String(qi.resetTime || qi.reset_time) : null;
    const defaultGroupId = agySharedGroupKeyOf(item, fold.productKey);
    const normLabel = agyNormLookup(fold.productLabel || item.label || item.modelId);
    const matched = summaryGroups.find(sg => sg.normModels.some(en => en && (normLabel === en || normLabel.includes(en) || en.includes(normLabel))) || sg.id === defaultGroupId) || null;
    const groupId = matched ? matched.id : defaultGroupId;
    const pk = `${groupId}::${fold.productKey}`;
    let prod = products.get(pk);
    if (!prod) {
      prod = { groupId, productLabel: fold.productLabel, hasAvail: false, minFrac: null, earliestIso: null, earliestMs: Infinity };
      products.set(pk, prod);
    }
    if (!unavailable) prod.hasAvail = true;
    if (!unavailable && pf.hasValue && (prod.minFrac === null || pf.fraction < prod.minFrac)) prod.minFrac = pf.fraction;
    if (!unavailable && resetIso) {
      const rms = Date.parse(resetIso);
      if (rms < prod.earliestMs) { prod.earliestMs = rms; prod.earliestIso = resetIso; }
    }
  }
  return finalizeAgyQuotaSnapshot({ summaryGroups, products, rawConfigs, account, plan, credits, nowMs });
}

function finalizeAgyQuotaSnapshot({ summaryGroups, products, rawConfigs, account = null, plan, credits, nowMs }) {
  const poolMap = new Map();
  const ensure = (id, titleHint, sg) => {
    let p = poolMap.get(id);
    if (!p) {
      const preset = AGY_QUOTA_POOL_META[id] || null;
      const sgTitle = sg && sg.title && !/^(group_|shared_)/.test(sg.title) ? sg.title : '';
      const label = (preset && preset.label) || sgTitle || titleHint || id;
      const shortLabel = (preset && preset.shortLabel) || (label.length > 18 ? `${label.slice(0, 17)}…` : label);
      p = {
        id, label, shortLabel,
        _order: preset ? preset.order : 100 + poolMap.size,
        buckets: sg ? sg.buckets.map(b => ({ ...b })) : [],
        models: [], _prods: [],
      };
      poolMap.set(id, p);
    }
    return p;
  };

  for (const sg of summaryGroups) ensure(sg.id, sg.title, sg);
  for (const prod of products.values()) {
    const sg = summaryGroups.find(x => x.id === prod.groupId) || null;
    const p = ensure(prod.groupId, prod.productLabel, sg);
    if (!p.models.includes(prod.productLabel)) p.models.push(prod.productLabel);
    p._prods.push(prod);
  }
  for (const sg of summaryGroups) {
    const p = poolMap.get(sg.id);
    if (p && p.models.length === 0 && sg.explicitModels.length) {
      for (const m of sg.explicitModels) if (!p.models.includes(m)) p.models.push(m);
    }
  }

  const groups = [...poolMap.values()].sort((a, b) => a._order - b._order).map(p => {
    const allUnavail = p._prods.length > 0 && p._prods.every(pr => !pr.hasAvail);
    if (allUnavail) {
      return {
        id: p.id, label: p.label, shortLabel: p.shortLabel,
        remainingPct: null, exhausted: false, unavailable: true,
        resetsAt: null, resetsInSec: null, buckets: [], models: p.models,
      };
    }
    const availProds = p._prods.filter(pr => pr.hasAvail);
    const validFracs = availProds.map(pr => pr.minFrac).filter(v => v !== null);
    const minFrac = validFracs.length ? Math.min(...validFracs) : null;
    let earliestIso = null, earliestMs = Infinity;
    for (const pr of availProds) {
      if (pr.earliestIso && pr.earliestMs < earliestMs) { earliestMs = pr.earliestMs; earliestIso = pr.earliestIso; }
    }
    if (p.buckets.length === 0 && (minFrac !== null || earliestIso)) {
      const isArgon = p.id === 'shared_gemini_argon';
      p.buckets.push({
        id: isArgon ? '7d' : 'quota', label: isArgon ? '7d 窗口' : '当前窗口', _rank: isArgon ? 2 : 10,
        remainingPct: agyFractionToPct(minFrac), resetsAt: earliestIso, resetsInSec: agyResetsInSec(earliestIso, nowMs),
      });
    } else if (p.buckets.length > 0 && p.buckets.every(b => b.remainingPct === null) && minFrac !== null) {
      p.buckets[0].remainingPct = agyFractionToPct(minFrac);
      if (!p.buckets[0].resetsAt && earliestIso) {
        p.buckets[0].resetsAt = earliestIso;
        p.buckets[0].resetsInSec = agyResetsInSec(earliestIso, nowMs);
      }
    }
    const pb = agySelectPrimaryBucket(p.buckets);
    const cleanBuckets = p.buckets.map(({ _rank, ...rest }) => rest);
    const remainingPct = pb ? pb.remainingPct : null;
    return {
      id: p.id, label: p.label, shortLabel: p.shortLabel,
      remainingPct, exhausted: remainingPct === 0, unavailable: false,
      resetsAt: pb ? pb.resetsAt : null, resetsInSec: pb ? pb.resetsInSec : null,
      buckets: cleanBuckets, models: p.models,
    };
  });

  const source = summaryGroups.length && rawConfigs.length ? 'quota_summary_and_configs'
    : summaryGroups.length ? 'quota_summary_only'
    : rawConfigs.length ? 'model_configs_only' : 'empty';
  return { ok: true, fetchedAt: new Date(nowMs).toISOString(), stale: false, source, account, plan, credits, groups };
}

function refreshAgyQuotaCountdowns(snap, nowMs, overrides = {}) {
  return {
    ...snap,
    ...overrides,
    groups: (snap.groups || []).map(g => ({
      ...g,
      resetsInSec: g.resetsAt ? agyResetsInSec(g.resetsAt, nowMs) : null,
      buckets: (g.buckets || []).map(b => ({
        ...b,
        resetsInSec: b.resetsAt ? agyResetsInSec(b.resetsAt, nowMs) : null,
      })),
    })),
  };
}

let AGY_ACCOUNTS = null;
function getAgyAccountManager() {
  if (!AGY_ACCOUNTS) {
    AGY_ACCOUNTS = createAgyAccountManager({ log });
  }
  return AGY_ACCOUNTS;
}

function invalidateLsAndQuotaCache(cfg) {
  LS = null;
  LS_CHECKED_AT = 0;
  LS_FAILED_AT = 0;
  AGY_QUOTA_CACHE = { at: 0, snapshot: null };
  if (cfg && cfg.languageServer) {
    cfg.languageServer = null;
  }
}

async function waitForLsReadyAfterSwitch(cfg, targetEmail, timeoutMs = 18000) {
  const want = String(targetEmail || '').trim().toLowerCase();
  const deadline = Date.now() + timeoutMs;
  const startedAt = Date.now();
  invalidateLsAndQuotaCache(cfg);
  while (Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 600));
    invalidateLsAndQuotaCache(cfg);
    try {
      const ls = await getLS(cfg);
      if (!ls || !ls.ok) continue;
      const statusRes = await lsRpc(cfg, 'GetUserStatus', {});
      const acct = parseAgyAccount(statusRes);
      const gotEmail = acct && acct.email ? acct.email.trim().toLowerCase() : '';
      if (gotEmail && (!want || gotEmail === want || Date.now() - startedAt > 7000)) {
        const quota = await fetchAgyQuota(cfg, { force: true });
        const matched = !want || gotEmail === want;
        return {
          lsVerified: matched,
          quota,
          warning: matched ? '' : `language_server 当前仍返回账号 ${gotEmail}，可能被桌面 SSH 窗口重新接管`,
        };
      }
    } catch {}
  }
  return {
    lsVerified: false,
    quota: null,
    warning: 'language_server 正在重启加载新凭据，请几秒后点击刷新查看最新额度',
  };
}

async function fetchAgyQuota(cfg, { force = false } = {}) {
  const nowMs = Date.now();
  if (!force && AGY_QUOTA_CACHE.snapshot && nowMs - AGY_QUOTA_CACHE.at < AGY_QUOTA_TTL_MS) {
    return refreshAgyQuotaCountdowns(AGY_QUOTA_CACHE.snapshot, nowMs, { stale: false });
  }
  const [statusRes, summaryRes, modelsRes] = await Promise.allSettled([
    lsRpc(cfg, 'GetUserStatus', {}),
    lsRpc(cfg, 'RetrieveUserQuotaSummary', {}),
    lsRpc(cfg, 'GetAvailableModels', { forceRefresh: false }),
  ]);
  const userStatusVal = statusRes.status === 'fulfilled' ? statusRes.value : null;
  const summaryVal = summaryRes.status === 'fulfilled' ? summaryRes.value : null;
  const availVal = modelsRes.status === 'fulfilled' ? modelsRes.value : null;
  const summaryRoot = (summaryVal && (summaryVal.response || summaryVal)) || null;
  const hasSummaryGroups = Array.isArray(summaryRoot && summaryRoot.groups) && summaryRoot.groups.length > 0;

  if (!userStatusVal && !hasSummaryGroups) {
    const errMsg = (statusRes.status === 'rejected' && statusRes.reason && statusRes.reason.message)
      || '获取 Antigravity 额度失败';
    log(`额度拉取失败：${errMsg}`);
    if (AGY_QUOTA_CACHE.snapshot) {
      return refreshAgyQuotaCountdowns(AGY_QUOTA_CACHE.snapshot, nowMs, { stale: true, error: errMsg });
    }
    return {
      ok: false,
      fetchedAt: new Date(nowMs).toISOString(),
      stale: false,
      source: 'unavailable',
      error: errMsg,
      account: null,
      plan: null,
      credits: null,
      groups: [],
    };
  }

  const snapshot = buildAgyQuotaSnapshot({
    userStatusRes: userStatusVal,
    quotaSummaryRes: summaryVal,
    availModelsRes: availVal,
    nowMs,
  });
  AGY_QUOTA_CACHE = { at: nowMs, snapshot };
  if (snapshot && snapshot.ok && snapshot.account && snapshot.account.email) {
    try {
      getAgyAccountManager().syncAccountMeta({
        email: snapshot.account.email,
        name: snapshot.account.name || '',
        planName: (snapshot.plan && snapshot.plan.planName) || '',
        tierName: (snapshot.plan && snapshot.plan.tierName) || '',
      });
    } catch {}
  }
  return snapshot;
}

async function handleV2Route(req, res, cfg, route, url, s) {
  if (res && !res.req && req) res.req = req;
  if (s && s.ticketOnly && !isUploadTicketRoute(req.method, route)) {
    return fail(res, 403, '上传票据仅限上传接口使用');
  }
  if (req.method === 'GET' && route === '/api/v2/swarm-ui') {
    const secCtx = req && req._secCtx;
    let safePath = '/' + String((url && url.pathname) || route).replace(/^\/+/, '').replace(/\/+$/, '');
    if (secCtx && !secCtx.matchedInUrl && secCtx.prefix && !safePath.startsWith(secCtx.prefix + '/')) {
      safePath = `${secCtx.prefix}${safePath}`;
    }
    const loc = `${safePath}/${(url && url.search) || ''}`;
    res.writeHead(302, { location: loc, 'cache-control': 'no-store' });
    res.end();
    return true;
  }
  if (req.method === 'GET' && (route === '/api/v2/swarm-ui/' || route === '/api/v2/swarm-ui/index.html')) {
    const page = swarmBoard.serveIndexHtml();
    return send(res, page.status, page.body, { 'content-type': page.contentType, 'cache-control': 'no-store' });
  }
  if (req.method === 'GET' && route === '/api/v2/swarm-ui/preload.js') {
    return send(res, 200, swarmBoard.servePreloadJs(), {
      'content-type': 'application/javascript; charset=utf-8',
      'cache-control': 'no-store',
    });
  }
  if (req.method === 'GET' && route === '/api/v2/swarm-ui/api/swarm') {
    return send(res, 200, swarmBoard.handleApiSwarm(url.searchParams), { 'cache-control': 'no-store' });
  }
  if (req.method === 'GET' && route === '/api/v2/swarm-ui/api/frame') {
    const frame = swarmBoard.handleApiFrame(url.searchParams);
    if (!frame || !frame.ok) return fail(res, 404, 'not found');
    return send(res, 200, frame.buffer, {
      'content-type': frame.contentType,
      'cache-control': 'private, max-age=3600',
    });
  }
  if (req.method === 'GET' && route.startsWith('/api/v2/swarm-ui/')) {
    const mSwAsset = /^\/api\/v2\/swarm-ui\/([^/]+)$/.exec(route);
    if (!mSwAsset) return fail(res, 404, 'not found');
    let assetName = '';
    try { assetName = decodeURIComponent(mSwAsset[1]); } catch { return fail(res, 404, 'not found'); }
    const asset = swarmBoard.serveStatic(assetName);
    if (!asset) return fail(res, 404, 'not found');
    return send(res, asset.status, asset.body, { 'content-type': asset.contentType, 'cache-control': 'no-store' });
  }
  if (req.method === 'GET' && route === '/api/v2/quota') {
    const rf = url.searchParams.get('refresh');
    const force = rf === '1' || rf === 'true';
    return send(res, 200, await fetchAgyQuota(cfg, { force }));
  }
  if (req.method === 'GET' && route === '/api/v2/accounts') {
    try {
      const mgr = getAgyAccountManager();
      const cachedSnap = AGY_QUOTA_CACHE && AGY_QUOTA_CACHE.snapshot;
      const curEmail = cachedSnap && cachedSnap.account && cachedSnap.account.email ? cachedSnap.account.email : '';
      const curPlan = cachedSnap && cachedSnap.plan ? cachedSnap.plan : null;
      return send(res, 200, await mgr.listAccounts({ currentLsEmail: curEmail, currentLsPlan: curPlan }));
    } catch (e) {
      return fail(res, e.status || 500, e.message || '读取账号列表失败');
    }
  }
  if (req.method === 'POST' && route === '/api/v2/accounts/switch') {
    if (!verifyWriteCsrf(req, s)) return fail(res, 403, 'CSRF 校验失败，请刷新页面重试');
    if (s && s.role === 'readonly') return fail(res, 403, '当前为只读访问密钥，禁止切换账号');
    let body = {};
    try { body = await readBody(req); } catch (e) { return fail(res, 400, e.message || '请求体不是 JSON'); }
    try {
      const mgr = getAgyAccountManager();
      const result = await mgr.switchAccount({
        accountId: body && body.accountId,
        syncCli: body && body.syncCli !== false,
        syncLs: body && body.syncLs !== false,
        restartLs: body && body.restartLs !== false,
        onLsRestarted: ({ targetEmail }) => waitForLsReadyAfterSwitch(cfg, targetEmail),
      });
      return send(res, 200, result);
    } catch (e) {
      return fail(res, e.status || 500, e.message || '切换账号失败');
    }
  }
  if (req.method === 'POST' && route === '/api/v2/accounts/login/start') {
    if (!verifyWriteCsrf(req, s)) return fail(res, 403, 'CSRF 校验失败，请刷新页面重试');
    if (s && s.role === 'readonly') return fail(res, 403, '当前为只读访问密钥，禁止添加账号');
    let body = {};
    try { body = await readBody(req); } catch (e) { return fail(res, 400, e.message || '请求体不是 JSON'); }
    try {
      const mgr = getAgyAccountManager();
      return send(res, 200, await mgr.startLogin({ label: body && body.label }));
    } catch (e) {
      return fail(res, e.status || 500, e.message || '启动 Google 登录引导失败');
    }
  }
  if (req.method === 'POST' && route === '/api/v2/accounts/login/complete') {
    if (!verifyWriteCsrf(req, s)) return fail(res, 403, 'CSRF 校验失败，请刷新页面重试');
    if (s && s.role === 'readonly') return fail(res, 403, '当前为只读访问密钥，禁止添加账号');
    let body = {};
    try { body = await readBody(req); } catch (e) { return fail(res, 400, e.message || '请求体不是 JSON'); }
    try {
      const mgr = getAgyAccountManager();
      const result = await mgr.completeLogin({
        loginId: body && body.loginId,
        code: body && body.code,
        label: body && body.label,
        switchNow: body && body.switchNow !== false,
        onLsRestarted: ({ targetEmail }) => waitForLsReadyAfterSwitch(cfg, targetEmail),
      });
      return send(res, 200, result);
    } catch (e) {
      return fail(res, e.status || 500, e.message || '完成 Google 授权失败');
    }
  }
  if (req.method === 'POST' && route === '/api/v2/accounts/login/cancel') {
    if (!verifyWriteCsrf(req, s)) return fail(res, 403, 'CSRF 校验失败，请刷新页面重试');
    if (s && s.role === 'readonly') return fail(res, 403, '当前为只读访问密钥，禁止操作登录会话');
    let body = {};
    try { body = await readBody(req); } catch (e) { return fail(res, 400, e.message || '请求体不是 JSON'); }
    return send(res, 200, getAgyAccountManager().cancelLogin({ loginId: body && body.loginId }));
  }
  if (req.method === 'POST' && route === '/api/v2/accounts/meta') {
    if (!verifyWriteCsrf(req, s)) return fail(res, 403, 'CSRF 校验失败，请刷新页面重试');
    if (s && s.role === 'readonly') return fail(res, 403, '当前为只读访问密钥，禁止修改账号备注');
    let body = {};
    try { body = await readBody(req); } catch (e) { return fail(res, 400, e.message || '请求体不是 JSON'); }
    try {
      return send(res, 200, await getAgyAccountManager().updateAccountMeta({
        accountId: body && body.accountId,
        label: body && body.label,
      }));
    } catch (e) {
      return fail(res, e.status || 500, e.message || '更新账号备注失败');
    }
  }
  if (req.method === 'POST' && route === '/api/v2/accounts/delete') {
    if (!verifyWriteCsrf(req, s)) return fail(res, 403, 'CSRF 校验失败，请刷新页面重试');
    if (s && s.role === 'readonly') return fail(res, 403, '当前为只读访问密钥，禁止删除账号');
    let body = {};
    try { body = await readBody(req); } catch (e) { return fail(res, 400, e.message || '请求体不是 JSON'); }
    try {
      return send(res, 200, await getAgyAccountManager().deleteAccount({
        accountId: body && body.accountId,
      }));
    } catch (e) {
      return fail(res, e.status || 500, e.message || '删除账号失败');
    }
  }
  if (req.method === 'GET' && route === '/api/v2/powertools/status') {
    return send(res, 200, {
      status: 'ok',
      ...powertoolsBridge.detectInstallation(),
      rates: powertoolsBridge.getRatesStatus(),
    });
  }
  if (req.method === 'GET' && route === '/api/v2/powertools/settings') {
    return send(res, 200, {
      status: 'ok',
      settings: powertoolsBridge.getSettings(),
      rates: powertoolsBridge.getRatesStatus(),
    });
  }
  if (req.method === 'POST' && route === '/api/v2/powertools/settings') {
    if (!verifyWriteCsrf(req, s)) return fail(res, 403, 'CSRF 校验失败，请刷新页面重试');
    if (s && s.role === 'readonly') return fail(res, 403, '当前为只读访问密钥，禁止修改遥测设置');
    let body = {};
    try { body = await readBody(req); } catch (e) { return fail(res, 400, e.message || '请求体不是 JSON'); }
    const settings = powertoolsBridge.updateSettings(body || {});
    return send(res, 200, {
      status: 'ok',
      settings,
      rates: powertoolsBridge.getRatesStatus(),
    });
  }
  if (req.method === 'POST' && route === '/api/v2/powertools/refresh') {
    if (!verifyWriteCsrf(req, s)) return fail(res, 403, 'CSRF 校验失败，请刷新页面重试');
    if (s && s.role === 'readonly') return fail(res, 403, '当前为只读访问密钥，禁止刷新定价与汇率');
    const refreshed = await powertoolsBridge.refreshRates({ force: true });
    return send(res, 200, {
      status: 'ok',
      ...refreshed,
      rates: powertoolsBridge.getRatesStatus(),
    });
  }
  if (req.method === 'GET' && route === '/api/v2/system/updates') {
    const force = url.searchParams.get('force') === '1' || url.searchParams.get('refresh') === '1';
    const updater = getAgyUpdater(cfg);
    const snap = await updater.checkUpdates({ force });
    return send(res, 200, snap);
  }
  if (req.method === 'POST' && route === '/api/v2/system/updates/check') {
    if (!verifyWriteCsrf(req, s)) return fail(res, 403, 'CSRF 校验失败，请刷新页面重试');
    const updater = getAgyUpdater(cfg);
    const snap = await updater.checkUpdates({ force: true });
    return send(res, 200, snap);
  }
  if (req.method === 'POST' && route === '/api/v2/system/updates/upgrade') {
    if (!verifyWriteCsrf(req, s)) return fail(res, 403, 'CSRF 校验失败，请刷新页面重试');
    if (s && s.role === 'readonly') return fail(res, 403, '当前为只读访问密钥，禁止触发系统升级');
    let body = {};
    try { body = await readBody(req); } catch (e) { return fail(res, 400, e.message || '请求体不是 JSON'); }
    const target = String((body && body.target) || '').trim();
    const updater = getAgyUpdater(cfg);
    const r = updater.startUpgrade(target);
    if (!r.ok) return fail(res, r.statusCode || 400, r.error || '无法启动升级');
    return send(res, r.statusCode || 202, r.snapshot);
  }
  if (req.method === 'POST' && route === '/api/v2/system/updates/cleanup') {
    if (!verifyWriteCsrf(req, s)) return fail(res, 403, 'CSRF 校验失败，请刷新页面重试');
    if (s && s.role === 'readonly') return fail(res, 403, '当前为只读访问密钥，禁止清理旧版本');
    const updater = getAgyUpdater(cfg);
    const resClean = updater.runCleanupOldVersions();
    return send(res, 200, {
      status: 'ok',
      removedCount: resClean.removed.length,
      freedBytes: resClean.freedBytes,
      freedLabel: resClean.freedLabel,
      ...resClean.snapshot,
    });
  }
  if (req.method === 'GET' && route === '/api/v2/threads') {
    const q = url.searchParams.get('q') || '';
    const limit = Number(url.searchParams.get('limit')) || 100;
    const rawArch = url.searchParams.get('includeArchived') || url.searchParams.get('archived') || '';
    const includeArchived = rawArch === '1' || rawArch === 'true';
    return send(res, 200, await v2Engine().listThreadsV2(cfg, { q, limit, includeArchived }), {}, { etag: true });
  }
  if (req.method === 'GET' && route === '/api/v2/slash-commands') {
    const threadId = String(url.searchParams.get('threadId') || '').trim();
    const projectId = String(url.searchParams.get('projectId') || '').trim();
    const cwd = String(url.searchParams.get('cwd') || url.searchParams.get('path') || '').trim();
    const rf = url.searchParams.get('refresh');
    const force = rf === '1' || rf === 'true';
    const commands = await getSlashCommands(cfg, { threadId, projectId, cwd, force });
    return send(res, 200, { status: 'ok', commands }, {}, { etag: true });
  }
  const mSide = /^\/api\/v2\/side-question\/([^/]+)$/.exec(route);
  if (req.method === 'GET' && mSide) {
    try {
      const thread = await v2Engine().getSideQuestionThreadV2(cfg, decodeURIComponent(mSide[1]));
      return send(res, 200, { status: 'ok', thread }, {}, { etag: true });
    } catch (e) {
      if (e.code === 'GONE') return send(res, 410, { status: 'gone', code: 'gone', message: e.message });
      throw e;
    }
  }
  const mSub = /^\/api\/v2\/subagent\/([^/]+)$/.exec(route);
  if (req.method === 'GET' && mSub) {
    const rawTail = url.searchParams.get('tailSteps');
    const tailNum = (rawTail !== null && rawTail !== '') ? Number(rawTail) : 200;
    const tailSteps = Math.max(20, Math.min(1200, Number.isFinite(tailNum) && tailNum > 0 ? Math.floor(tailNum) : 200));
    const bsRaw = url.searchParams.get('beforeStep');
    const beforeStep = (bsRaw !== null && bsRaw !== '' && Number.isFinite(Number(bsRaw))) ? Number(bsRaw) : null;
    const fsRaw = url.searchParams.get('fromStep');
    const fromStep = (fsRaw !== null && fsRaw !== '' && Number.isFinite(Number(fsRaw))) ? Number(fsRaw) : null;
    const cRaw = url.searchParams.get('compact');
    const compact = cRaw !== '0' && cRaw !== 'false';
    try {
      const subId = decodeURIComponent(mSub[1]);
      const thread = await v2Engine().getSubagentThreadV2(cfg, subId, { tailSteps, beforeStep, fromStep, compact });
      await attachPowertools(thread, subId, { skipSubagents: true });
      return send(res, 200, { status: 'ok', thread }, {}, { etag: true });
    } catch (e) {
      if (e.code === 'GONE') return send(res, 410, { status: 'gone', code: 'gone', message: e.message });
      throw e;
    }
  }
  const mStep = /^\/api\/v2\/steps\/([^/]+)\/([^/]+)$/.exec(route);
  if (req.method === 'GET' && mStep) {
    let cascadeId = '';
    try { cascadeId = decodeURIComponent(mStep[1]); } catch { return fail(res, 400, 'invalid cascadeId'); }
    if (!/^\d+$/.test(mStep[2])) return fail(res, 400, 'invalid stepIndex');
    const stepIndex = Number(mStep[2]);
    if (!Number.isSafeInteger(stepIndex) || stepIndex < 0) return fail(res, 400, 'invalid stepIndex');
    try {
      const engine = v2Engine();
      if (typeof engine.getStepDetailV2 !== 'function') return fail(res, 501, 'step detail not supported');
      const step = await engine.getStepDetailV2(cfg, cascadeId, stepIndex);
      if (!step) return fail(res, 404, 'step not found');
      return send(res, 200, { status: 'ok', step }, {}, { etag: true });
    } catch (e) {
      if (e && e.code === 'GONE') return send(res, 410, { status: 'gone', code: 'gone', message: e.message });
      if (e && e.code === 'INVALID_ARG') return fail(res, 400, e.message || 'invalid stepIndex');
      if (e && (e.code === 'NOT_FOUND' || e.status === 404)) return fail(res, 404, e.message || 'step not found');
      throw e;
    }
  }
  const mThr = /^\/api\/v2\/threads\/([^/]+)$/.exec(route);
  if (req.method === 'GET' && mThr) {
    const id = decodeURIComponent(mThr[1]);
    const bsRaw = url.searchParams.get('beforeStep');
    const beforeStep = (bsRaw !== null && bsRaw !== '' && Number.isFinite(Number(bsRaw))) ? Number(bsRaw) : null;
    const fsRaw = url.searchParams.get('fromStep');
    const fromStep = (fsRaw !== null && fsRaw !== '' && Number.isFinite(Number(fsRaw))) ? Number(fsRaw) : null;
    const tailSteps = Number(url.searchParams.get('tailSteps')) || 600;
    const cRaw = url.searchParams.get('compact');
    const compact = cRaw !== '0' && cRaw !== 'false';
    try {
      const thread = await v2Engine().getThreadV2(cfg, id, { beforeStep, fromStep, tailSteps, compact });
      await attachPowertools(thread, id);
      if (thread) thread.queuedMessages = getQueuedStore().listPublic(id);
      return send(res, 200, { status: 'ok', thread }, {}, { etag: true });
    } catch (e) {
      if (e.code === 'GONE') return send(res, 410, { status: 'gone', code: 'gone', message: e.message });
      throw e;
    }
  }
  if (req.method === 'GET' && route === '/api/v2/uploads/ping') {
    return send(res, 200, {
      status: 'ok',
      uploadTicket: Boolean(s && s.ticketOnly),
      chunkSize: UPLOAD_CHUNK_SIZE,
    });
  }
  if (req.method === 'POST' && route === '/api/v2/uploads/ticket') {
    if (!s) return fail(res, 401, '登录已失效，请重新登录');
    if (s.ticketOnly) return fail(res, 403, '上传票据不可用于重新签发票据');
    if (!verifyWriteCsrf(req, s)) return fail(res, 403, 'CSRF 校验失败，请刷新页面重试');
    if (s.role === 'readonly') return fail(res, 403, '当前为只读访问密钥，禁止签发上传票据');
    return send(res, 200, { status: 'ok', ...issueUploadTicket() });
  }
  if (req.method === 'POST' && route === '/api/v2/uploads') {
    if (!(s && s.ticketOnly) && !verifyWriteCsrf(req, s)) return fail(res, 403, 'CSRF 校验失败，请刷新页面重试');
    if (s && s.role === 'readonly') return fail(res, 403, '当前为只读访问密钥，禁止上传文件');
    const rawName = url.searchParams.get('name') || req.headers['x-file-name'] || 'attachment.bin';
    const rawMime = url.searchParams.get('mime') || req.headers['content-type'] || 'application/octet-stream';
    try {
      const saved = await saveBinaryUploadStream(req, rawName, rawMime);
      return send(res, 200, { status: 'ok', file: saved });
    } catch (e) {
      return fail(res, e.statusCode || 400, e.message || '上传失败');
    }
  }
  if (req.method === 'POST' && route === '/api/v2/uploads/init') {
    if (!(s && s.ticketOnly) && !verifyWriteCsrf(req, s)) return fail(res, 403, 'CSRF 校验失败，请刷新页面重试');
    if (s && s.role === 'readonly') return fail(res, 403, '当前为只读访问密钥，禁止上传文件');
    let body;
    try { body = await readBody(req); } catch { return fail(res, 400, '请求体不是 JSON'); }
    try {
      const info = initChunkUpload(body || {});
      return send(res, 200, { status: 'ok', ...info });
    } catch (e) {
      return fail(res, e.statusCode || 400, e.message || '初始化分片上传失败');
    }
  }
  const mChunk = /^\/api\/v2\/uploads\/([0-9a-f]{16,40})\/chunk$/i.exec(route);
  if (req.method === 'POST' && mChunk) {
    if (!(s && s.ticketOnly) && !verifyWriteCsrf(req, s)) return fail(res, 403, 'CSRF 校验失败，请刷新页面重试');
    if (s && s.role === 'readonly') return fail(res, 403, '当前为只读访问密钥，禁止上传文件');
    const offset = url.searchParams.get('offset') ?? req.headers['x-upload-offset'] ?? '0';
    try {
      const r = await appendChunkUpload(mChunk[1], offset, req);
      return send(res, 200, { status: 'ok', ...r });
    } catch (e) {
      if (e && e.extra) {
        return send(res, e.statusCode || 400, { status: 'error', message: e.message || '分片上传失败', ...e.extra });
      }
      return fail(res, e.statusCode || 400, e.message || '分片上传失败');
    }
  }
  const mComplete = /^\/api\/v2\/uploads\/([0-9a-f]{16,40})\/complete$/i.exec(route);
  if (req.method === 'POST' && mComplete) {
    if (!(s && s.ticketOnly) && !verifyWriteCsrf(req, s)) return fail(res, 403, 'CSRF 校验失败，请刷新页面重试');
    if (s && s.role === 'readonly') return fail(res, 403, '当前为只读访问密钥，禁止上传文件');
    try {
      const saved = completeChunkUpload(mComplete[1]);
      return send(res, 200, { status: 'ok', file: saved });
    } catch (e) {
      return fail(res, e.statusCode || 400, e.message || '完成上传失败');
    }
  }
  const mAbort = /^\/api\/v2\/uploads\/([0-9a-f]{16,40})$/i.exec(route);
  if (req.method === 'DELETE' && mAbort) {
    if (!(s && s.ticketOnly) && !verifyWriteCsrf(req, s)) return fail(res, 403, 'CSRF 校验失败，请刷新页面重试');
    if (s && s.role === 'readonly') return fail(res, 403, '当前为只读访问密钥，禁止取消上传');
    abortChunkUpload(mAbort[1]);
    return send(res, 200, { status: 'ok' });
  }
  if (req.method === 'POST' && route === '/api/v2/files/resolve') {
    let body;
    try { body = await readBody(req); } catch { return fail(res, 400, '请求体不是 JSON'); }
    return send(res, 200, await resolveFilesBatchV2(cfg, body));
  }
  const mQImg = /^\/api\/v2\/threads\/([^/]+)\/queue\/([^/]+)\/image\/(\d+)$/.exec(route);
  if (req.method === 'GET' && mQImg) {
    const tid = decodeURIComponent(mQImg[1]);
    const qid = decodeURIComponent(mQImg[2]);
    const idx = Number(mQImg[3]);
    const img = getQueuedStore().getImageFile(tid, qid, idx);
    if (!img) return fail(res, 404, '图片不存在');
    return send(res, 200, img.buf, {
      'content-type': img.mime || 'image/jpeg',
      'cache-control': 'private, max-age=3600',
    });
  }
  const mQList = /^\/api\/v2\/threads\/([^/]+)\/queue$/.exec(route);
  if (mQList && req.method === 'GET') {
    const tid = decodeURIComponent(mQList[1]);
    return send(res, 200, { status: 'ok', items: getQueuedStore().listPublic(tid) });
  }
  if (mQList && req.method === 'POST') {
    if (!verifyWriteCsrf(req, s)) return fail(res, 403, 'CSRF 校验失败，请刷新页面重试');
    if (s && s.role === 'readonly') return fail(res, 403, '当前为只读访问密钥，禁止排队发送消息');
    const tid = decodeURIComponent(mQList[1]);
    let body = {};
    try { body = await readBody(req, 16 << 20); } catch (e) { return fail(res, 400, e.message || '请求体不是 JSON'); }
    try {
      const resQ = getQueuedStore().enqueue(tid, {
        text: body.text ?? body.message ?? body.prompt ?? '',
        images: Array.isArray(body.images) ? body.images : [],
        files: normalizeUploadedFiles(Array.isArray(body.files) ? body.files : []),
        textBlocks: normalizeTextBlocks(Array.isArray(body.textBlocks) ? body.textBlocks : []),
        slashCommand: body.slashCommand && typeof body.slashCommand === 'object' ? body.slashCommand : null,
        model: body.model,
        effort: body.effort,
        permissionMode: body.permissionMode,
      });
      return send(res, 200, { status: 'ok', ...resQ });
    } catch (e) {
      return fail(res, 400, e.message || '加入后续消息失败');
    }
  }
  const mQItem = /^\/api\/v2\/threads\/([^/]+)\/queue\/([^/]+)(?:\/(send|edit|delete))?$/.exec(route);
  if (mQItem && (req.method === 'POST' || req.method === 'PATCH' || req.method === 'DELETE')) {
    if (!verifyWriteCsrf(req, s)) return fail(res, 403, 'CSRF 校验失败，请刷新页面重试');
    if (s && s.role === 'readonly') return fail(res, 403, '当前为只读访问密钥，禁止操作后续消息');
    const tid = decodeURIComponent(mQItem[1]);
    const qid = decodeURIComponent(mQItem[2]);
    const sub = mQItem[3] || '';
    const store = getQueuedStore();
    if (req.method === 'DELETE' || sub === 'delete') {
      const removed = store.remove(tid, qid);
      if (!removed) return fail(res, 404, '后续消息不存在或已发送');
      return send(res, 200, { status: 'ok', ...removed });
    }
    if (sub === 'send') {
      try {
        const sent = await store.dispatchItem(tid, qid, (id, text, opts) => sendUserMessage(cfg, id, text, opts), { isAuto: false });
        if (!sent) return fail(res, 404, '后续消息不存在或已发送');
        return send(res, 200, { status: 'ok', ...sent });
      } catch (e) {
        return fail(res, e.statusCode || 502, e.message || '立即发送失败');
      }
    }
    if (req.method === 'PATCH' || sub === 'edit') {
      let body = {};
      try { body = await readBody(req, 16 << 20); } catch (e) { return fail(res, 400, e.message || '请求体不是 JSON'); }
      try {
        const patch = {};
        if (body.text !== undefined) patch.text = body.text;
        if (Array.isArray(body.images)) patch.images = body.images;
        if (Array.isArray(body.files)) patch.files = normalizeUploadedFiles(body.files);
        if (Array.isArray(body.textBlocks)) patch.textBlocks = normalizeTextBlocks(body.textBlocks);
        if (body.slashCommand !== undefined) patch.slashCommand = body.slashCommand;
        if (body.model !== undefined) patch.model = body.model;
        if (body.effort !== undefined) patch.effort = body.effort;
        if (body.permissionMode !== undefined) patch.permissionMode = body.permissionMode;
        const updated = store.update(tid, qid, patch);
        if (!updated) return fail(res, 404, '后续消息不存在或已发送');
        return send(res, 200, { status: 'ok', ...updated });
      } catch (e) {
        return fail(res, 400, e.message || '修改后续消息失败');
      }
    }
  }
  const mAct = /^\/api\/v2\/threads\/([^/]+)\/(send|respond|interrupt|settings|pin)$/.exec(route);
  if (req.method === 'POST' && mAct) {
    if (!verifyWriteCsrf(req, s)) return fail(res, 403, 'CSRF 校验失败，请刷新页面重试');
    if (s && s.role === 'readonly') return fail(res, 403, '当前为只读访问密钥，禁止执行修改或发送指令');
    const id = decodeURIComponent(mAct[1]);
    const act = mAct[2];
    let body = {};
    try { body = await readBody(req, act === 'send' ? (16 << 20) : (1 << 20)); } catch (e) { return fail(res, 400, e.message || '请求体不是 JSON'); }
    if (act === 'pin') {
      try {
        const resPin = await setConversationPinned(cfg, id, Boolean(body.pinned));
        return send(res, 200, { status: 'ok', id: resPin.id, pinned: resPin.pinned });
      } catch (e) {
        return fail(res, e.httpStatus || 502, `置顶操作失败：${e.message}`);
      }
    }
    if (act === 'send') {
      const text = body.text ?? body.message ?? body.prompt ?? '';
      const images = Array.isArray(body.images) ? body.images : [];
      const files = normalizeUploadedFiles(Array.isArray(body.files) ? body.files : []);
      const textBlocks = normalizeTextBlocks(Array.isArray(body.textBlocks) ? body.textBlocks : []);
      if (!String(text).trim() && !images.length && !files.length && !textBlocks.length) return fail(res, 400, '消息内容为空');
      const opts = {
        model: body.model,
        effort: body.effort,
        permissionMode: body.permissionMode,
        images,
        files,
        textBlocks,
        slashCommand: body.slashCommand || null,
      };
      if (opts.model || opts.effort || opts.permissionMode) savePrefs(id, { model: opts.model, effort: opts.effort, permissionMode: opts.permissionMode });
      const result = await sendUserMessage(cfg, id, text, opts);
      return send(res, 200, { status: 'ok', result });
    }
    if (act === 'respond') {
      try {
        const r = await respondAsk(cfg, body.approvalId, body.answers || {}, {
          expectedCascadeId: id,
          mode: body.mode || '',
          sendOpts: {
            model: body.model,
            effort: body.effort,
            permissionMode: body.permissionMode,
          },
        });
        return send(res, 200, r);
      } catch (e) {
        log(`V2 回答失败: ${e.message}`);
        const code = Number.isInteger(e.statusCode)
          ? e.statusCode
          : (/input not registered/i.test(e.message) ? 409 : 502);
        const msg = code === 400
          ? e.message
          : (code === 409 ? '这个问题当前无法原生提交，请尝试直接回复消息' : `回答失败：${e.message}`);
        return fail(res, code, msg);
      }
    }
    if (act === 'interrupt') {
      await lsRpc(cfg, 'CancelCascadeInvocation', { cascadeId: id });
      invalidateTrajCache();
      return send(res, 200, { status: 'ok' });
    }
    if (act === 'settings') {
      const patch = {};
      if (body.model !== undefined || body.base !== undefined) {
        const full = fullModelOf(body.model || body.base, body.effort);
        patch.model = modelBaseOf(full);
        patch.effort = effortOf(full, body.effort);
      }
      if (body.effort !== undefined && patch.effort === undefined) patch.effort = body.effort;
      if (body.permissionMode !== undefined) patch.permissionMode = body.permissionMode;
      savePrefs(id === '_default' ? null : id, patch);
      if (id !== '_default' && patch.permissionMode) {
        await syncConversationPermissionPreset(cfg, id, patch.permissionMode);
      }
      const p = prefsOf(id === '_default' ? null : id);
      return send(res, 200, { status: 'ok', model: p.model || null, effort: p.effort || null, permissionMode: p.permissionMode || readHostDefaultPermissionMode() || 'full-access' });
    }
  }
  if (/^\/api\/v2\/events\//.test(route)) return fail(res, 400, '事件流需要 WebSocket 升级');
  return false;
}

function serveStudio(res, cfg) {
  const file = path.join(webRoot(), 'studio.html');
  if (!fs.existsSync(file)) return serveIndex(res, cfg);
  const html = fs.readFileSync(file, 'utf8').replace(/__TITLE__/g, cfg.ui.title || 'Antigravity 远程');
  return send(res, 200, html, { 'content-type': MIME['.html'] });
}

function serveApp(res, cfg) {
  const file = path.join(webRoot(), 'app.html');
  if (!fs.existsSync(file)) return serveIndex(res, cfg);
  const html = fs.readFileSync(file, 'utf8').replace(/__TITLE__/g, cfg.ui.title || '反重力');
  return send(res, 200, html, { 'content-type': MIME['.html'] });
}

function serveIndex(res, cfg) {
  const file = path.join(webRoot(), 'index.html');
  if (fs.existsSync(file)) {
    const html = fs.readFileSync(file, 'utf8').replace(/__TITLE__/g, cfg.ui.title);
    return send(res, 200, html, { 'content-type': MIME['.html'] });
  }
  return send(res, 200, `<!doctype html><meta charset="utf-8"><title>${cfg.ui.title}</title>
<h3>${cfg.ui.title}</h3><p>尚未放置 Codey 远程前端（remote.js / remote.css / index.html）。</p>
<p>把 Codey 的 remote.css、remote.js 放到 ${webRoot()}，桥就会按同一契约提供 /remote/* 与 WS 事件。</p>`);
}

const WX_QR_SESSIONS = new Map();
const WX_QR_TTL_MS = 120 * 1000;
const WX_QR_MAX_SESSIONS = 30;

function wxQrNodeHost(cfg) {
  const configured = cfg && ((cfg.security && cfg.security.hostId) || cfg.hostId || cfg.nodeId);
  const raw = String(configured || os.hostname() || 'localhost').trim().toLowerCase();
  return raw || 'localhost';
}

function pruneWxQrSessions(now = Date.now()) {
  for (const [id, rec] of WX_QR_SESSIONS.entries()) {
    if (!rec || now >= rec.expiresAt) WX_QR_SESSIONS.delete(id);
  }
  while (WX_QR_SESSIONS.size >= WX_QR_MAX_SESSIONS) {
    const oldest = WX_QR_SESSIONS.keys().next().value;
    if (oldest === undefined) break;
    WX_QR_SESSIONS.delete(oldest);
  }
}

function handleWxQrCreate(req, res, cfg, ctx) {
  if (ctx.isProxied) {
    audit(req, 'wx-qr-create-denied', 'proxied');
    return send(res, 403, { ok: false, code: 'lan_only', message: '微信扫码登录仅允许局域网直连访问' });
  }
  const now = Date.now();
  pruneWxQrSessions(now);
  const qrId = crypto.randomBytes(16).toString('base64url');
  const pollSecret = crypto.randomBytes(24).toString('base64url');
  const expiresAt = now + WX_QR_TTL_MS;
  const ua = String((req.headers && req.headers['user-agent']) || '-').slice(0, 200);
  WX_QR_SESSIONS.set(qrId, {
    qrId,
    pollSecret,
    ip: ctx.clientIp,
    ua,
    createdAt: now,
    expiresAt,
    status: 'pending',
    wxOpenId: null,
    approvedAt: 0,
  });
  const qrPayload = 'agy-wxqr://v1?host=' + encodeURIComponent(wxQrNodeHost(cfg)) + '&id=' + qrId;
  audit(req, 'wx-qr-create', `id=${qrId.slice(0, 8)}`);
  return send(res, 200, { ok: true, qrId, pollSecret, expiresAt, qrPayload });
}

function handleWxQrStatus(req, res, cfg, ctx, url, qrId) {
  if (ctx.isProxied) {
    return send(res, 403, { ok: false, code: 'lan_only', message: '微信扫码登录仅允许局域网直连访问' });
  }
  const rec = WX_QR_SESSIONS.get(qrId);
  if (!rec) {
    return send(res, 404, { ok: false, code: 'qr_not_found', message: '扫码会话不存在或已过期' });
  }
  const poll = String(url.searchParams.get('poll') || '');
  if (!poll || !sec.safeEqualStr(poll, rec.pollSecret)) {
    return send(res, 403, { ok: false, code: 'poll_secret_invalid', message: '轮询凭证校验失败' });
  }
  if (rec.status === 'consumed') {
    return send(res, 200, { ok: true, status: 'consumed' });
  }
  const now = Date.now();
  if (rec.status === 'pending' && now >= rec.expiresAt) {
    rec.status = 'expired';
  } else if (rec.status === 'approved' && now >= Math.max(rec.expiresAt, (rec.approvedAt || 0) + 15000)) {
    rec.status = 'expired';
  }
  if (rec.status === 'approved') {
    // 原子核销：先置为 consumed，防并发轮询重复签发会话
    rec.status = 'consumed';
    const auth = ensureAuth(cfg);
    const sid = crypto.randomBytes(32).toString('hex');
    const csrf = crypto.randomBytes(32).toString('base64url');
    const ttlSec = sessionTtlSec(cfg, false);
    const sessions = loadSessions();
    sessions[sid] = {
      ip: ctx.clientIp,
      ua: req.headers['user-agent'] || '',
      createdAt: now,
      lastSeen: now,
      csrf,
      authType: 'wx-qr',
      keyId: null,
      role: 'full',
      isProxied: false,
      prefix: ctx.prefix || '',
    };
    saveSessions(sessions);
    audit(req, 'wx-qr-login', `id=${qrId.slice(0, 8)}${rec.wxOpenId ? ' wx=' + String(rec.wxOpenId).slice(0, 16) : ''}`);
    log(`微信扫码登录成功 ip=${ctx.clientIp} id=${qrId.slice(0, 8)}`);
    return send(res, 200, {
      ok: true,
      status: 'approved',
      authenticated: true,
      username: auth.username,
      csrfToken: csrf,
    }, {
      'set-cookie': buildSidCookie(sid, ttlSec, ctx),
    });
  }
  return send(res, 200, { ok: true, status: rec.status, expiresAt: rec.expiresAt });
}

async function handleWxQrApprove(req, res, cfg, ctx) {
  // 双保险强制鉴权：可信代理/本机回环 + 必须配置且严格匹配 X-Bridge-Origin-Secret（不受 requireOriginSecret 开关影响）
  const fromTrusted = Boolean(ctx.isTrustedProxy || ctx.socketIp === '127.0.0.1');
  const expectedSecret = (cfg && cfg.security && typeof cfg.security.originSecret === 'string')
    ? cfg.security.originSecret : '';
  const gotSecret = String((req.headers && req.headers['x-bridge-origin-secret']) || '');
  if (!fromTrusted || !expectedSecret.trim() || !gotSecret || !sec.safeEqualStr(gotSecret, expectedSecret)) {
    audit(req, 'wx-qr-approve-denied', `socket=${ctx.socketIp} trusted=${fromTrusted} hasSecret=${Boolean(expectedSecret.trim())}`);
    return send(res, 403, { ok: false, code: 'wx_qr_forbidden', message: '扫码回调鉴权失败' });
  }
  let body;
  try { body = await readBody(req, 16384); } catch {
    return send(res, 400, { ok: false, code: 'invalid_json', message: '请求体不是有效 JSON' });
  }
  const qrId = String((body && body.qrId) || '').trim();
  const action = String((body && body.action) || '').trim();
  if (!qrId) return send(res, 400, { ok: false, code: 'missing_qr_id', message: '缺少 qrId' });
  if (action !== 'preview' && action !== 'approve' && action !== 'reject') {
    return send(res, 400, { ok: false, code: 'invalid_action', message: '无效的操作类型' });
  }
  const rec = WX_QR_SESSIONS.get(qrId);
  if (!rec) return send(res, 404, { ok: false, code: 'qr_not_found', message: '二维码不存在或已过期' });
  const now = Date.now();
  const isExpired = rec.status === 'expired' || now >= rec.expiresAt;
  if (action === 'preview') {
    if (isExpired) return send(res, 410, { ok: false, code: 'qr_expired', message: '二维码已过期，请在电脑端刷新' });
    return send(res, 200, {
      ok: true,
      qrId: rec.qrId,
      status: rec.status,
      ip: rec.ip,
      ua: rec.ua,
      createdAt: rec.createdAt,
      expiresAt: rec.expiresAt,
    });
  }
  if (isExpired) {
    if (rec.status === 'pending') rec.status = 'expired';
    return send(res, 410, { ok: false, code: 'qr_expired', message: '二维码已过期，请在电脑端刷新' });
  }
  if (rec.status !== 'pending') {
    return send(res, 409, { ok: false, code: 'qr_already_handled', status: rec.status, message: '该二维码已被处理，请重新扫码' });
  }
  const wxOpenId = body && body.wxOpenId ? String(body.wxOpenId).slice(0, 128) : '';
  rec.status = action === 'approve' ? 'approved' : 'rejected';
  if (action === 'approve') rec.approvedAt = now;
  if (wxOpenId) rec.wxOpenId = wxOpenId;
  audit(req, action === 'approve' ? 'wx-qr-approve' : 'wx-qr-reject', `id=${qrId.slice(0, 8)}${wxOpenId ? ' wx=' + wxOpenId.slice(0, 16) : ''}`);
  log(`微信扫码${action === 'approve' ? '已确认授权' : '已拒绝'} id=${qrId.slice(0, 8)} targetIp=${rec.ip}`);
  return send(res, 200, { ok: true, status: rec.status });
}

async function handleRemoteLogin(req, res, cfg, ctx) {
  let body;
  try { body = await readBody(req); } catch (e) { return fail(res, 400, e.message); }
  const auth = ensureAuth(cfg);
  const ip = ctx.clientIp;
  const locks = loadLockouts();
  const now = Date.now();
  const rec = locks[ip];
  if (rec && rec.until > now) {
    audit(req, 'login-locked', `until=${new Date(rec.until).toISOString()}`);
    return fail(res, 429, `失败次数过多，请 ${Math.ceil((rec.until - now) / 60000)} 分钟后再试`);
  }
  const recordFail = reason => {
    const expired = Boolean(rec && rec.until > 0 && rec.until <= now);
    const prevFails = (rec && !expired) ? (Number(rec.fails) || 0) : 0;
    const next = { fails: prevFails + 1, until: 0 };
    if (next.fails >= cfg.auth.lockAfterFailures) next.until = now + cfg.auth.lockMinutes * 60000;
    locks[ip] = next;
    saveLockouts(locks);
    audit(req, 'login-failed', `reason=${reason} fails=${next.fails}`);
  };

  const rawKey = typeof body.key === 'string' ? body.key.trim() : '';
  const mode = body.mode === 'key' || (!body.mode && Boolean(rawKey)) ? 'key' : 'password';
  const totpState = sec.loadTotp(DATA);
  const totpCode = String(body.totp == null ? '' : body.totp).trim();
  let keyRec = null;

  if (mode === 'key') {
    const kv = sec.verifyKey(DATA, rawKey);
    if (!kv.ok) {
      recordFail(`key-${kv.reason}`);
      const msg = kv.reason === 'revoked' ? '该 Access Key 已被吊销'
        : kv.reason === 'expired' ? '该 Access Key 已过期' : 'Access Key 无效';
      return send(res, 401, { status: 'failed', code: 'key_invalid', message: msg });
    }
    keyRec = kv.record;
    if (totpState.enabled && keyRec.requireTotp) {
      if (!totpCode) {
        return send(res, 401, { status: 'failed', code: 'totp_required', needTotp: true, message: '请输入 6 位动态验证码' });
      }
      const tv = sec.verifyActiveTotp(DATA, totpCode);
      if (!tv.ok) {
        recordFail(`totp-${tv.reason}`);
        return send(res, 401, { status: 'failed', code: 'totp_invalid', needTotp: true, message: '动态验证码无效或已过期' });
      }
    }
  } else {
    if (ctx.isProxied && cfg.security && cfg.security.publicKeyOnly) {
      audit(req, 'login-denied-key-only');
      return send(res, 403, { status: 'failed', code: 'key_only', message: '公网入口仅允许使用 Access Key 登录' });
    }
    if (!verifyAuth(auth, body.username, body.password)) {
      recordFail('bad-password');
      return fail(res, 401, '账号或密码不正确');
    }
    if (totpState.enabled) {
      if (!totpCode) {
        return send(res, 401, { status: 'failed', code: 'totp_required', needTotp: true, message: '请输入 6 位动态验证码' });
      }
      const tv = sec.verifyActiveTotp(DATA, totpCode);
      if (!tv.ok) {
        recordFail(`totp-${tv.reason}`);
        return send(res, 401, { status: 'failed', code: 'totp_invalid', needTotp: true, message: '动态验证码无效或已过期' });
      }
    }
  }

  delete locks[ip];
  saveLockouts(locks);
  const sid = crypto.randomBytes(32).toString('hex');
  const csrf = crypto.randomBytes(32).toString('base64url');
  const authType = mode === 'key' ? 'key' : 'password';
  const role = keyRec ? (keyRec.role || 'full') : 'full';
  const keyId = keyRec ? keyRec.id : null;
  const ttlSec = sessionTtlSec(cfg, ctx.isProxied);
  const expiresAt = new Date(now + ttlSec * 1000).toISOString();
  const sessions = loadSessions();
  sessions[sid] = {
    ip, ua: req.headers['user-agent'] || '', createdAt: now, lastSeen: now, csrf,
    authType, keyId, role, isProxied: Boolean(ctx.isProxied), prefix: ctx.prefix || '',
  };
  saveSessions(sessions);
  if (keyRec) sec.touchKeyUsage(DATA, keyRec.id, ip);
  audit(req, 'login-ok', `type=${authType}${keyId ? ' key=' + keyId : ''} role=${role}`);
  try { fs.unlinkSync(P.pair()); } catch {}
  log(`登录成功 ip=${ip} type=${authType} role=${role}${ctx.isProxied ? ' (proxied)' : ''}`);
  return send(res, 200, {
    authenticated: true, username: auth.username, role, keyId, token: sid, csrfToken: csrf, expiresAt,
  }, {
    'set-cookie': buildSidCookie(sid, ttlSec, ctx),
  });
}

async function handle(req, res, cfg) {
  if (res && !res.req && req) res.req = req;
  const ctx = requestCtx(req, cfg);
  if (!ctx.isTrustedProxy && !cidrAllowed(ctx.socketIp, cfg)) {
    audit(req, 'deny-cidr', `socket=${ctx.socketIp}`);
    return fail(res, 403, '来源地址不在允许的局域网段内');
  }

  const url = new URL(req.url, 'http://localhost');
  const prefix = ctx.prefix || '';
  const route = ctx.route || '/';

  // 局域网直传短期单用途票据（仅放行 6 个上传端点，绕过 originSecret 与 sessionOf）
  const rawUploadTicket = String((req.headers && req.headers['x-upload-ticket']) || '').trim();
  if (isUploadTicketRoute(req.method, route) && rawUploadTicket) {
    const ticketRec = verifyUploadTicket(rawUploadTicket);
    if (!ticketRec) {
      audit(req, 'deny-upload-ticket', route);
      return fail(res, 401, '上传票据无效或已过期');
    }
    const ticketSession = { role: 'upload_ticket', ticketOnly: true, csrf: '' };
    try {
      const handled = await handleV2Route(req, res, cfg, route, url, ticketSession);
      if (handled !== false) return handled;
    } catch (e) {
      log(`上传票据请求失败 ${route}: ${e.message}`);
      return fail(res, 502, e.message);
    }
    return fail(res, 404, 'not found');
  }

  if (!sec.verifyOriginSecret(req, cfg, ctx)) {
    audit(req, 'deny-origin-secret', `socket=${ctx.socketIp}`);
    return send(res, 403, { status: 'failed', code: 'origin_secret_invalid', message: '反代回源密钥校验失败' });
  }
  if (req.method === 'GET' && ctx.needsTrailingSlash) {
    res.writeHead(302, { location: `${prefix}/${url.search}`, 'cache-control': 'no-store' });
    return res.end();
  }

  if (route === '/healthz') {
    const px = systemProxy();
    if (px.enable && px.server && px.reachable === null) px.reachable = await probeProxy(px.server);
    return send(res, 200, { ok: true, app: APP, version: VERSION, proxy: px });
  }
  // 浏览器每次都来要图标，不给它就会 401 刷屏
  if (req.method === 'GET' && route === '/favicon.ico') { res.writeHead(204, { 'cache-control': 'public, max-age=86400' }); return res.end(); }
  if (req.method === 'GET' && (route === '/dsh' || route === '/dsh/' || route === '/dsh.html')) {
    const file = path.join(webRoot(), 'dsh.html');
    if (fs.existsSync(file)) return send(res, 200, fs.readFileSync(file), { 'content-type': 'text/html; charset=utf-8' });
    return fail(res, 404, 'not found');
  }
  if (req.method === 'GET' && route === '/remote/auth-info') {
    const totp = sec.loadTotp(DATA);
    const allowPasswordLogin = !(ctx.isProxied && Boolean(cfg.security && cfg.security.publicKeyOnly));
    return send(res, 200, {
      ok: true,
      totpEnabled: Boolean(totp.enabled),
      allowKeyLogin: true,
      allowPasswordLogin,
      allowWxQrLogin: !ctx.isProxied,
      isProxied: Boolean(ctx.isProxied),
      basePrefix: prefix,
    });
  }
  // 令牌直链：仅局域网直连（非可信反代）允许把 ?t=<sid> 换成 sid Cookie 再重定向，公网反代禁止 URL 传令牌。
  if (req.method === 'GET' && !ctx.isProxied && (route === '/' || route === '/index.html' || route === '/classic'
      || route === '/classic/' || route === '/codey' || route === '/codey/'
      || route === '/app' || route === '/app/' || route === '/new' || route === '/dsh-ui')) {
    const tok = url.searchParams.get('t') || url.searchParams.get('token');
    if (tok && !parseCookies(req).sid) {
      const valid = validateSessionRecord(tok, loadSessions()[tok], cfg, ctx);
      if (valid) {
        const dest = (route === '/' || route === '/index.html') ? `${prefix}/` : `${prefix}${route}`;
        res.writeHead(302, {
          location: dest,
          'set-cookie': buildSidCookie(tok, sessionTtlSec(cfg, false), ctx),
          'cache-control': 'no-store',
        });
        return res.end();
      }
    }
  }
  if (req.method === 'GET' && (route === '/app' || route === '/app/' || route === '/new' || route === '/dsh-ui')) {
    return serveApp(res, cfg);
  }
  if (route === '/' || route === '/index.html') {
    return serveStudio(res, cfg);
  }
  if (route === '/classic' || route === '/classic/' || route === '/codey' || route === '/codey/') {
    return serveIndex(res, cfg);
  }

  // 静态白名单：全新 Studio 资源、Codey 兼容资源及 /assets/*（带 plugin/assets 回退）
  if (req.method === 'GET' && /^\/(studio\.css|studio-(render|app)\.js|remote\.(js|css)|assets\/.+)$/.test(route)) {
    const rel = route.replace(/^\//, '');
    if (rel.includes('..') || rel.includes('\\')) return fail(res, 400, 'invalid path');
    let file = path.join(webRoot(), rel);
    if (!fs.existsSync(file) && rel.startsWith('assets/')) {
      const assetsRoot = path.resolve(__dirname, '..', 'assets');
      const alt = path.resolve(assetsRoot, rel.slice('assets/'.length));
      if (alt.startsWith(assetsRoot + path.sep) && fs.existsSync(alt)) file = alt;
    }
    if (fs.existsSync(file) && fs.statSync(file).isFile()) {
      const ext = path.extname(file);
      return send(res, 200, fs.readFileSync(file), { 'content-type': MIME[ext] || 'application/octet-stream' }, { etag: true });
    }
    return fail(res, 404, 'not found');
  }

  // 登录
  if (route === '/remote/login' && req.method === 'POST') {
    return handleRemoteLogin(req, res, cfg, ctx);
  }
  // 局域网微信扫码登录（免登录三路由）
  if (route === '/remote/wx-qr/create' && req.method === 'POST') {
    return handleWxQrCreate(req, res, cfg, ctx);
  }
  if (route === '/remote/wx-qr/approve' && req.method === 'POST') {
    return handleWxQrApprove(req, res, cfg, ctx);
  }
  const mWxQr = /^\/remote\/wx-qr\/status\/([^/]+)$/.exec(route);
  if (mWxQr && req.method === 'GET') {
    let qrId = '';
    try { qrId = decodeURIComponent(mWxQr[1]); } catch {
      return send(res, 400, { ok: false, code: 'invalid_qr_id', message: '无效的二维码标识' });
    }
    return handleWxQrStatus(req, res, cfg, ctx, url, qrId);
  }

  // 会话信息 / 登出 / 前端报错上报
  if (route === '/remote/client-log' && req.method === 'POST') {
    const sLog = sessionOf(req, cfg, ctx);
    if (!sLog) return fail(res, 401, '登录已失效，请重新登录');
    if (!CLIENT_LOG_LIMITER.allow(sLog.sid)) return fail(res, 429, '日志上报过于频繁，请稍后再试');
    let body;
    try { body = await readBody(req, 4096); } catch (e) {
      const tooLarge = /too large/i.test(String(e && e.message));
      return send(res, tooLarge ? 413 : 400, { status: 'failed', message: tooLarge ? '日志体超过 4096 字节限制' : '请求体不是 JSON' }, tooLarge ? { connection: 'close' } : {});
    }
    const ua = String(req.headers['user-agent'] || '-').replace(/\s+/g, ' ').slice(0, 160);
    const line = `${new Date().toISOString()}\t${ctx.clientIp}\t${ua}\t${JSON.stringify(body).slice(0, 4000)}\n`;
    try { fs.appendFileSync(P.clientLog(), line); } catch {}
    return send(res, 200, { ok: true });
  }
  if (route === '/remote/session') {
    const s = sessionOf(req, cfg, ctx);
    if (!s) return fail(res, 401, '登录已失效，请重新登录');
    if (!s.csrf) {
      const sessions0 = loadSessions();
      s.csrf = crypto.randomBytes(32).toString('base64url');
      if (sessions0[s.sid]) { sessions0[s.sid].csrf = s.csrf; saveSessions(sessions0); }
    }
    return send(res, 200, {
      authenticated: true,
      username: readJSON(P.auth(), {}).username,
      role: s.role || 'full',
      keyId: s.keyId || null,
      authType: s.authType || 'password',
      token: s.sid,
      csrfToken: s.csrf || '',
      expiresAt: s.expiresAt,
    });
  }
  if (route === '/remote/logout' && req.method === 'POST') {
    const s = sessionOf(req, cfg, ctx);
    if (s) {
      if (!verifyWriteCsrf(req, s)) return fail(res, 403, 'CSRF 校验失败，请刷新页面重试');
      const sessions = loadSessions();
      delete sessions[s.sid];
      saveSessions(sessions);
      audit(req, 'logout');
    }
    const clearCookies = [buildSidCookie('', 0, ctx)];
    if (prefix) clearCookies.push(buildSidCookie('', 0, ctx, '/'));
    return send(res, 200, { status: 'ok' }, {
      'set-cookie': clearCookies.length === 1 ? clearCookies[0] : clearCookies,
    });
  }

  // 以下都要登录
  const s = sessionOf(req, cfg, ctx);
  if (!s) {
    audit(req, 'unauthorized', route);
    return fail(res, 401, '登录已失效，请重新登录');
  }
  touchSessionLastSeen(s.sid);

  try {
    if (route.startsWith('/api/v2/')) {
      const handled = await handleV2Route(req, res, cfg, route, url, s);
      if (handled !== false) return handled;
    }
    if (route === '/dsh/threads') {
      // DSH（DeepSeek Harness）会话列表：直接读 ~/.dsh/sessions 下的 v4 jsonl.zstd
      const rows = dsh.search(url.searchParams.get('q') || '');
      return send(res, 200, rows.map(r => ({
        id: r.id, title: r.title, cwd: r.cwd || r.group, updatedAt: r.updatedAt, messages: r.messages,
      })));
    }
    const mDsh = /^\/dsh\/threads\/([^/]+)$/.exec(route);
    if (mDsh) {
      const t = dsh.threadState(decodeURIComponent(mDsh[1]), {
        full: url.searchParams.get('full') === '1',
        turns: Number(url.searchParams.get('turns')) || 0,
        messages: Number(url.searchParams.get('messages')) || 0,
      });
      if (!t) return fail(res, 404, '会话不存在');
      return send(res, 200, t);
    }
    if (route === '/remote/threads') {
      // Codey 前端期待裸数组：[{id,title,cwd,updatedAt,running}]
      const rawArch = url.searchParams.get('includeArchived') || url.searchParams.get('archived') || '';
      const includeArchived = rawArch === '1' || rawArch === 'true';
      const threads = await listThreads(cfg, Number(url.searchParams.get('limit')) || cfg.ui.defaultThreadListLimit, { includeArchived });
      return send(res, 200, threads.map(t => ({
        id: t.id, title: t.title, cwd: t.cwd, updatedAt: toMs(t.updatedAt),
        running: t.status === 'running' || t.running === true,
      })));
    }
    if (route === '/remote/projects') {
      // 真项目来自 ~/.gemini/config/projects（桌面左侧项目树的同一份数据）。
      // 不属于任何项目的会话由前端放进「最近」分组，不再按 cwd 造伪项目。
      const list = readProjects()
        .filter(p => p.id !== 'default-cli-project' && !p.isSidecar)
        .map(p => ({ id: p.id, name: p.name, cwd: p.folder || '', rootPaths: p.rootPaths, updatedAt: null }));
      return send(res, 200, list);
    }
    if (route === '/remote/models') {
      // 基础模型来自语言服务 GetAvailableModels；思维档位由前端选，发送时再拼成完整 id
      await modelTable(cfg);
      const bases = MODEL_TABLE.bases.length ? MODEL_TABLE.bases : MODEL_BASES.map(m => ({ ...m, enum: {} }));
      const defBase = bases.find(b => b.id === modelBaseOf(MODEL_TABLE.defaultId || AGY_DEFAULT_MODEL)) || bases[0];
      return send(res, 200, {
        status: 'ok',
        native_selection_only: true,
        clear_models: false,
        default_model: defBase.id,
        models: bases.map(b => b.id),
        model_metadata: bases.map(b => ({
          model: b.id,
          model_display_name: b.label,
          route_name: '反重力',
          supported_reasoning_efforts: b.efforts,
          default_reasoning_effort: b.defaultEffort || null,
        })),
        source: 'antigravity',
      });
    }
    if (route === '/remote/defaults') {
      await modelTable(cfg);
      const dp = prefsOf(null);
      // 没手选过就跟反重力自己的默认一致（GetAvailableModels.defaultAgentModelId，当前是 gemini-4-neon-high）
      const dm = fullModelOf(dp.model, dp.effort) || MODEL_TABLE.defaultId || AGY_DEFAULT_MODEL;
      return send(res, 200, {
        status: 'ok',
        default_model: modelBaseOf(dm),
        model: modelBaseOf(dm),
        effort: effortOf(dm, dp.effort) || 'high',
        permissionMode: readHostDefaultPermissionMode() || dp.permissionMode || 'full-access',
        serviceTier: dp.serviceTier || null,
      });
    }
    const m = /^\/remote\/threads\/([^/]+)(\/steps)?$/.exec(route);
    if (m) {
      try {
        return send(res, 200, { status: 'ok', thread: await threadState(cfg, m[1]) });
      } catch (e) {
        if (e.code === 'GONE') {
          return send(res, 410, { status: 'gone', code: 'gone', message: e.message });
        }
        throw e;
      }
    }
    if (route === '/remote/files/resolve' && req.method === 'POST') {
      if (!verifyWriteCsrf(req, s)) return fail(res, 403, 'CSRF 校验失败，请刷新页面重试');
      let body;
      try { body = await readBody(req); } catch { return fail(res, 400, '请求体不是 JSON'); }
      return send(res, 200, await resolveFileReference(cfg, body));
    }
    const fm = /^\/api\/sessions\/([^/]+)\/files\/([0-9a-f]{64})$/i.exec(route);
    if (fm && (req.method === 'GET' || req.method === 'HEAD')) return serveFileRef(res, cfg, fm[1], fm[2]);
    const pm = /^\/api\/sessions\/([^/]+)\/preview\/([0-9a-f]{64})(?:\/(.*))?$/i.exec(route);
    if (pm && (req.method === 'GET' || req.method === 'HEAD')) return serveHtmlPreview(res, cfg, pm[1], pm[2], pm[3] || '');
    if (route === '/remote/action' && req.method === 'POST') {
      if (!verifyWriteCsrf(req, s)) return fail(res, 403, 'CSRF 校验失败，请刷新页面重试');
      let body;
      try { body = await readBody(req); } catch { return fail(res, 400, '请求体不是 JSON'); }
      if (s && s.role === 'readonly' && (body && body.action) !== 'history') {
        return fail(res, 403, '当前为只读访问密钥，禁止执行修改或发送指令');
      }
      return remoteAction(res, cfg, body);
    }
    if (route === '/remote/create' && req.method === 'POST') {
      if (!verifyWriteCsrf(req, s)) return fail(res, 403, 'CSRF 校验失败，请刷新页面重试');
      if (s && s.role === 'readonly') {
        return fail(res, 403, '当前为只读访问密钥，禁止执行修改或发送指令');
      }
      let body;
      try { body = await readBody(req, 16 << 20); } catch (e) { return fail(res, 400, (e && e.message) || '请求体不是 JSON'); }
      return remoteCreate(res, cfg, body);
    }
    if (/^\/remote\/events\//.test(route)) return fail(res, 400, '事件流需要 WebSocket 升级');
  } catch (e) {
    log(`RPC 失败 ${route}: ${e.message}`);
    return fail(res, 502, e.message);
  }
  return fail(res, 404, 'not found');
}

// 兼容旧版 CORTEX_STEP_TYPE_ASK_QUESTION 与 Antigravity 2.x CORTEX_STEP_TYPE_GENERIC(ask_question)
function extractAskStepData(step) {
  if (!step || typeof step !== 'object') return null;
  const t = String(step.type || '');
  if (t.endsWith('ASK_QUESTION') && step.askQuestion) {
    const qs = Array.isArray(step.askQuestion.questions) ? step.askQuestion.questions : [];
    return { source: 'ask_question', questions: qs };
  }
  if (t.endsWith('GENERIC') && step.generic && typeof step.generic === 'object') {
    const g = step.generic;
    const args = (g.args && typeof g.args === 'object') ? g.args : {};
    const toolName = String(
      (step.metadata && step.metadata.toolCall && step.metadata.toolCall.name)
      || g.toolName || g.name || ''
    ).trim();
    let rawQs = args.questions;
    if (typeof rawQs === 'string') {
      try { rawQs = JSON.parse(rawQs); } catch { rawQs = null; }
    }
    if (!Array.isArray(rawQs) && toolName === 'ask_question') {
      const argJson = step.metadata && step.metadata.toolCall && step.metadata.toolCall.argumentsJson;
      if (typeof argJson === 'string' && argJson.trim()) {
        try {
          const parsedArgs = JSON.parse(argJson);
          if (Array.isArray(parsedArgs && parsedArgs.questions)) rawQs = parsedArgs.questions;
          else if (typeof (parsedArgs && parsedArgs.questions) === 'string') rawQs = JSON.parse(parsedArgs.questions);
        } catch { /* ignore */ }
      }
    }
    if (Array.isArray(rawQs) && rawQs.length) {
      const looksLikeQuestions = toolName === 'ask_question'
        || rawQs.every(q => q && typeof q === 'object' && typeof q.question === 'string' && Array.isArray(q.options));
      if (looksLikeQuestions) return { source: 'generic', questions: rawQs };
    }
  }
  return null;
}

// /remote/action：前端点开会话、加载更早历史、改设置、发消息都走这里。
// 将前端提交的 answers ({ q0: "选项" | ["选项A", "补充"] }) 对齐到 askQuestion 的每道题。
function buildAskResponses(qs, answers) {
  const labelOf = o => (typeof o === 'string' ? o.trim() : String((o && (o.text || o.label || o.value)) || '').trim());
  const idOf = (o, idx) => ((o && typeof o === 'object' && o.id != null) ? String(o.id) : String(idx));
  return (Array.isArray(qs) ? qs : []).map((q, qi) => {
    const opts = Array.isArray(q && q.options) ? q.options : [];
    const rawPicked = answers ? answers[`q${qi}`] : '';
    const pickedList = Array.isArray(rawPicked)
      ? rawPicked.map(v => String(v || '').trim()).filter(Boolean)
      : (String(rawPicked || '').trim() ? [String(rawPicked).trim()] : []);
    const selectedOptionIds = [];
    const selectedLabels = [];
    const writeIns = [];
    for (const val of pickedList) {
      const hit = opts.findIndex((o, idx) => labelOf(o) === val || idOf(o, idx) === val);
      if (hit >= 0) {
        const oid = idOf(opts[hit], hit);
        if (!selectedOptionIds.includes(oid)) {
          selectedOptionIds.push(oid);
          selectedLabels.push(labelOf(opts[hit]));
        }
      } else {
        writeIns.push(val);
      }
    }
    const skipped = !selectedOptionIds.length && !writeIns.length;
    return {
      response: {
        ...q,
        selectedOptionIds,
        writeInResponse: writeIns.join(', '),
        skipped,
      },
      summary: {
        index: qi,
        question: String((q && q.question) || `问题 ${qi + 1}`).trim(),
        selectedLabels,
        writeIn: writeIns.join('；'),
        skipped,
      },
    };
  });
}

function formatAskAnswersMessage(summaries) {
  const list = Array.isArray(summaries) ? summaries : [];
  const answered = list.filter(s => s && !s.skipped);
  if (!answered.length) return '';
  if (list.length === 1) {
    const s = list[0];
    const parts = [];
    if (s.selectedLabels.length) parts.push(s.selectedLabels.join('；'));
    if (s.writeIn) parts.push(`补充：${s.writeIn}`);
    return `${s.question}：${parts.join('；')}`;
  }
  const lines = ['我的选择如下：'];
  for (const s of list) {
    const parts = [];
    if (s.selectedLabels.length) parts.push(s.selectedLabels.join('；'));
    if (s.writeIn) parts.push(`补充：${s.writeIn}`);
    const val = parts.length ? parts.join('；') : '（未选择 / 按默认）';
    lines.push(`${s.index + 1}. ${s.question}：${val}`);
  }
  return lines.join('\n');
}

// 回答反重力的 ask_question：approvalId 形如 "<cascadeId>|<stepIndex>"，
// answers 是 {q0:"选项文本" | ["选项A", "补充"], q1:"..."}。
// 当原生等待句柄活跃时走 HandleCascadeUserInteraction；
// 当极速模式已自动跳过（step 已 DONE）或桌面窗口未注册监听（input not registered）时，
// 自动无缝回退为结构化用户消息发送，确保手机端始终可选可交。
async function respondAsk(cfg, approvalId, answers, opts = {}) {
  const raw = String(approvalId || '');
  const cut = raw.lastIndexOf('|');
  if (cut < 0) {
    const err = new Error('请求标识无效');
    err.statusCode = 400;
    throw err;
  }
  const cascadeId = raw.slice(0, cut);
  const stepIndex = Number(raw.slice(cut + 1));
  if (!Number.isInteger(stepIndex) || stepIndex < 0) {
    const err = new Error('步骤索引无效');
    err.statusCode = 400;
    throw err;
  }
  if (opts.expectedCascadeId && opts.expectedCascadeId !== cascadeId) {
    const err = new Error('请求标识与当前会话不匹配');
    err.statusCode = 400;
    throw err;
  }
  let step = null;
  try {
    const r0 = await lsRpc(cfg, 'GetCascadeTrajectorySteps', { cascadeId, stepOffset: stepIndex });
    step = (r0.steps && r0.steps[0]) || null;
  } catch { step = null; }
  if (!step) {
    const steps = (await lsRpc(cfg, 'GetCascadeTrajectorySteps', { cascadeId })).steps || [];
    step = steps[stepIndex] || null;
  }
  const askData = extractAskStepData(step);
  if (!askData) {
    const err = new Error('这条问题已经不存在了，请刷新会话查看最新状态');
    err.statusCode = 404;
    throw err;
  }
  const qs = askData.questions;
  const built = buildAskResponses(qs, answers);
  const responses = built.map(x => x.response);
  const summaries = built.map(x => x.summary);
  const answeredCount = summaries.filter(s => !s.skipped).length;
  const stepDone = step.status === 'CORTEX_STEP_STATUS_DONE';
  const preferReply = stepDone || opts.mode === 'reply';

  if (!preferReply) {
    const stepInfo = (step && step.metadata && step.metadata.sourceTrajectoryStepInfo && typeof step.metadata.sourceTrajectoryStepInfo === 'object')
      ? step.metadata.sourceTrajectoryStepInfo
      : null;
    let trajectoryId = String((stepInfo && stepInfo.trajectoryId) || '').trim();
    const targetStepIndex = (stepInfo && Number.isInteger(stepInfo.stepIndex) && stepInfo.stepIndex >= 0)
      ? stepInfo.stepIndex
      : stepIndex;
    if (!trajectoryId) {
      try {
        const all = await lsRpc(cfg, 'GetAllCascadeTrajectories', {});
        const summary = all && all.trajectorySummaries && all.trajectorySummaries[cascadeId];
        if (summary && typeof summary.trajectoryId === 'string' && summary.trajectoryId.trim()) {
          trajectoryId = summary.trajectoryId.trim();
        }
      } catch { /* ignore */ }
    }
    if (!trajectoryId) trajectoryId = cascadeId;
    try {
      await lsRpc(cfg, 'HandleCascadeUserInteraction', {
        cascadeId,
        interaction: {
          trajectoryId,
          stepIndex: targetStepIndex,
          askQuestion: { responses, cancelled: false },
        },
      });
      invalidateTrajCache();
      log(`已原生回答 ${cascadeId} 第 ${targetStepIndex} 步的 ${answeredCount}/${responses.length} 个问题（trajectory=${trajectoryId}）`);
      return { status: 'ok', mode: 'native', answered: answeredCount, total: responses.length };
    } catch (e) {
      const msg = String((e && e.message) || '');
      const canFallback = /input not registered|not found|already|completed|expired|no pending|invalid|precondition|unsupported|not an? ask/i.test(msg);
      if (!canFallback || opts.allowFallback === false) throw e;
      log(`原生回答 ${cascadeId}#${targetStepIndex} 不可用（${msg}），自动回退为结构化回复消息`);
    }
  }

  const replyText = formatAskAnswersMessage(summaries);
  if (!replyText) {
    const err = new Error('请至少选择一个选项或输入自定义回答');
    err.statusCode = 400;
    throw err;
  }
  const sendRes = await sendUserMessage(cfg, cascadeId, replyText, opts.sendOpts || {});
  log(`已通过结构化回复发送 ${cascadeId} 第 ${stepIndex} 步的 ${answeredCount}/${responses.length} 个选项`);
  return {
    status: 'ok',
    mode: 'message_fallback',
    answered: answeredCount,
    total: responses.length,
    text: replyText,
    model: sendRes.model || null,
    permissionMode: sendRes.permissionMode || null,
  };
}

// ─── 文件引用解析：Codey 前端点开消息里的文件时会 POST /remote/files/resolve ───
const FILE_MIME = {
  '.md': 'text/markdown; charset=utf-8', '.markdown': 'text/markdown; charset=utf-8',
  '.mdx': 'text/markdown; charset=utf-8', '.mdown': 'text/markdown; charset=utf-8', '.mkd': 'text/markdown; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8', '.log': 'text/plain; charset=utf-8',
  '.json': 'application/json; charset=utf-8', '.jsonl': 'application/x-ndjson; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8', '.cjs': 'text/javascript; charset=utf-8',
  '.ts': 'text/plain; charset=utf-8', '.py': 'text/plain; charset=utf-8',
  '.html': 'text/html; charset=utf-8', '.htm': 'text/html; charset=utf-8', '.xhtml': 'application/xhtml+xml; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.map': 'application/json; charset=utf-8', '.wasm': 'application/wasm',
  '.woff': 'font/woff', '.woff2': 'font/woff2', '.ttf': 'font/ttf', '.otf': 'font/otf', '.eot': 'application/vnd.ms-fontobject',
  '.yml': 'text/plain; charset=utf-8', '.yaml': 'text/plain; charset=utf-8',
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif',
  '.webp': 'image/webp', '.svg': 'image/svg+xml', '.ico': 'image/x-icon', '.bmp': 'image/bmp', '.avif': 'image/avif',
  '.pdf': 'application/pdf',
  '.mp3': 'audio/mpeg', '.wav': 'audio/wav', '.ogg': 'audio/ogg', '.m4a': 'audio/mp4',
  '.aac': 'audio/aac', '.flac': 'audio/flac',
  '.mp4': 'video/mp4', '.webm': 'video/webm', '.mov': 'video/quicktime', '.m4v': 'video/x-m4v', '.ogv': 'video/ogg', '.mkv': 'video/x-matroska',
  // 二进制/工程包：反重力桌面里这些也会渲染成可点的文件，手机端同样给下载链接
  '.pkgx': 'application/octet-stream', '.pkg': 'application/octet-stream',
  '.bin': 'application/octet-stream', '.so': 'application/octet-stream',
  '.apk': 'application/vnd.android.package-archive', '.hap': 'application/octet-stream', '.zip': 'application/zip',
  '.7z': 'application/x-7z-compressed', '.tar': 'application/x-tar',
  '.gz': 'application/gzip', '.iso': 'application/octet-stream',
  '.exe': 'application/vnd.microsoft.portable-executable',
  '.dll': 'application/vnd.microsoft.portable-executable',
  '.csv': 'text/csv; charset=utf-8', '.xml': 'application/xml; charset=utf-8',
  '.toml': 'text/plain; charset=utf-8', '.ini': 'text/plain; charset=utf-8',
  '.sh': 'text/x-shellscript; charset=utf-8', '.bat': 'text/plain; charset=utf-8',
  '.cmd': 'text/plain; charset=utf-8', '.ps1': 'text/plain; charset=utf-8',
};
const FILES_FLUSH_DEBOUNCE_MS = 300;
let FILES_MAP = null;
let FILES_LOADED_PATH = '';
let FILES_DIRTY = false;
let FILES_FLUSH_TIMER = null;
let FILES_FLUSH_SEQ = 0;
let FILES_FLUSH_INFLIGHT = null;

function ensureFilesMapLoaded() {
  const file = P.files();
  if (FILES_MAP && FILES_LOADED_PATH === file) return FILES_MAP;
  const raw = readJSON(file, {});
  FILES_MAP = (raw && typeof raw === 'object' && !Array.isArray(raw)) ? raw : {};
  FILES_LOADED_PATH = file;
  FILES_DIRTY = false;
  return FILES_MAP;
}

function fileStore() { return ensureFilesMapLoaded(); }
function fileHash(abs) { return crypto.createHash('sha256').update(abs).digest('hex'); }

async function flushFilesStoreAsync() {
  if (FILES_FLUSH_TIMER) { clearTimeout(FILES_FLUSH_TIMER); FILES_FLUSH_TIMER = null; }
  if (FILES_FLUSH_INFLIGHT) return FILES_FLUSH_INFLIGHT;
  if (!FILES_DIRTY || !FILES_MAP) return false;
  const run = (async () => {
    let wrote = false;
    while (FILES_DIRTY && FILES_MAP) {
      const file = FILES_LOADED_PATH || P.files();
      const snapshot = JSON.stringify(FILES_MAP, null, 2) + '\n';
      FILES_DIRTY = false;
      FILES_FLUSH_SEQ += 1;
      const tmp = `${file}.tmp.${process.pid}.${FILES_FLUSH_SEQ}`;
      try {
        await fs.promises.mkdir(path.dirname(file), { recursive: true });
        await fs.promises.writeFile(tmp, snapshot, { encoding: 'utf8', mode: 0o600 });
        try { await fs.promises.chmod(tmp, 0o600); } catch {}
        await fs.promises.rename(tmp, file);
        wrote = true;
      } catch (e) {
        FILES_DIRTY = true;
        try { await fs.promises.unlink(tmp); } catch {}
        log(`files.json 异步写入失败：${e.message}`);
        throw e;
      }
    }
    return wrote;
  })();
  FILES_FLUSH_INFLIGHT = run;
  try {
    return await run;
  } finally {
    if (FILES_FLUSH_INFLIGHT === run) FILES_FLUSH_INFLIGHT = null;
  }
}

function flushFilesStoreSync() {
  if (FILES_FLUSH_TIMER) { clearTimeout(FILES_FLUSH_TIMER); FILES_FLUSH_TIMER = null; }
  if (!FILES_DIRTY || !FILES_MAP) return false;
  const file = FILES_LOADED_PATH || P.files();
  FILES_FLUSH_SEQ += 1;
  const tmp = `${file}.tmp.${process.pid}.${FILES_FLUSH_SEQ}`;
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(tmp, JSON.stringify(FILES_MAP, null, 2) + '\n', { encoding: 'utf8', mode: 0o600 });
    try { fs.chmodSync(tmp, 0o600); } catch {}
    fs.renameSync(tmp, file);
    FILES_DIRTY = false;
    return true;
  } catch (e) {
    try { fs.unlinkSync(tmp); } catch {}
    log(`files.json 同步刷盘失败：${e.message}`);
    return false;
  }
}

function scheduleFilesFlush(delayMs = FILES_FLUSH_DEBOUNCE_MS) {
  if (FILES_FLUSH_TIMER) clearTimeout(FILES_FLUSH_TIMER);
  FILES_FLUSH_TIMER = setTimeout(() => {
    FILES_FLUSH_TIMER = null;
    flushFilesStoreAsync().catch(() => {});
  }, delayMs);
  if (typeof FILES_FLUSH_TIMER.unref === 'function') FILES_FLUSH_TIMER.unref();
}

function rememberFile(abs) {
  const h = fileHash(abs);
  const m = ensureFilesMapLoaded();
  if (m[h] !== abs) {
    m[h] = abs;
    FILES_DIRTY = true;
    scheduleFilesFlush();
  }
  return h;
}

function resetFilesStoreForTest() {
  if (FILES_FLUSH_TIMER) { clearTimeout(FILES_FLUSH_TIMER); FILES_FLUSH_TIMER = null; }
  FILES_MAP = null;
  FILES_LOADED_PATH = '';
  FILES_DIRTY = false;
}
function fileMeta(abs) {
  const st = fs.statSync(abs);
  return {
    name: path.basename(abs),
    size: st.size,
    mime: FILE_MIME[path.extname(abs).toLowerCase()] || 'application/octet-stream',
    downloadUrl: '', // 由调用方按 threadId 填
  };
}
// reference 可能是绝对路径（Windows 盘符/UNC、POSIX /…、~/…）、file:// URI，或相对会话 cwd 的路径
function resolveReference(reference, cwd) {
  let p = String(reference || '').trim();
  if (!p) return '';
  if (/^[a-zA-Z]:[\\/]/.test(p)) return p.replace(/\//g, path.sep);
  if (/^\\\\/.test(p)) return p;
  if (/^file:\/\//i.test(p)) {
    p = uriToPath(p);
    return p ? path.normalize(p) : '';
  }
  if (/^~[\\/]/.test(p)) return path.normalize(path.join(os.homedir(), p.slice(2)));
  if (process.platform !== 'win32' && /^\/(?!\/)/.test(p)) return path.normalize(p);
  if (!cwd) return '';
  const base = /^[a-zA-Z]:[\\/]/.test(cwd) ? cwd.replace(/\//g, path.sep) : cwd;
  const abs = path.isAbsolute(p) ? p : path.join(base, p);
  return path.normalize(abs);
}
// 会话里引用的隔离工作树被回收后，同一个相对路径通常还在主仓库里，
// 这里按 "…\_local\worktrees\workspace\<branch>\<rel>" 反推主仓库路径再试一次。
function worktreeFallback(abs) {
  const m = /^(.*?)[\\/]_local[\\/]worktrees[\\/]workspace[\\/][^\\/]+[\\/](.+)$/i.exec(abs);
  if (!m) return '';
  const cand = path.join(m[1], m[2].replace(/[\\/]/g, path.sep));
  try { return fs.existsSync(cand) && fs.statSync(cand).isFile() ? cand : ''; } catch { return ''; }
}
async function resolveFileReference(cfg, body) {
  const threadId = String(body.threadId || '');
  let cwd = String(body.cwd || '');
  if (!cwd && threadId) {
    try {
      const hit = (await sessionIndex(cfg)).find(t => t.id === threadId);
      if (hit && hit.cwd) cwd = hit.cwd;
    } catch { /* 忽略 */ }
  }
  let abs = resolveReference(body.reference, cwd);
  const ok = p => { try { return Boolean(p) && fs.existsSync(p) && fs.statSync(p).isFile(); } catch { return false; } };
  if (!ok(abs)) abs = worktreeFallback(abs) || abs;
  if (!ok(abs)) {
    // 桌面遇到已删除的文件也只显示一行灰卡；这里同样回一张说明卡，不要留"重新检查"死循环。
    return {
      status: 'ok',
      file: {
        name: String(body.reference || '').split(/[\\/]/).pop() || '会话文件',
        size: 0,
        mime: 'application/octet-stream',
        unavailableReason: '这个文件已不在磁盘上（当时在临时工作树里，已随任务回收）',
      },
    };
  }
  const origName = path.basename(abs);
  if (!sec.isSafeServePath(abs, cfg, collectFileRoots(cwd))) {
    const mirrored = mirrorTempImageIfAllowed(abs, cfg);
    if (mirrored) {
      abs = mirrored.abs;
    } else {
      return {
        status: 'ok',
        file: {
          name: String(body.reference || '').split(/[\\/]/).pop() || '会话文件',
          size: 0,
          mime: 'application/octet-stream',
          unavailableReason: '路径不在允许访问的工作区范围内',
        },
      };
    }
  }
  const h = rememberFile(abs);
  const file = fileMeta(abs);
  file.name = origName || file.name;
  // 和大文件也不再说「请在电脑端查看」：手机端点开就是流式下载（支持 Range、断点续传），
  // 与反重力桌面里那个可点文件一视同仁。只有真的读不了时才给 unavailableReason。
  if (!file.size && file.size !== 0) file.unavailableReason = '文件信息不可读';
  if (threadId) {
    file.downloadUrl = `/api/sessions/${threadId}/files/${h}`;
    if (/^\.(?:html?|xhtml)$/i.test(path.extname(abs))) {
      file.previewUrl = `/api/sessions/${threadId}/preview/${h}/${encodeURIComponent(file.name)}`;
    }
  }
  return { status: 'ok', file };
}
function streamDiskFile(res, abs, hashTag, opts = {}) {
  let st;
  try { st = fs.statSync(abs); } catch { return fail(res, 410, '文件已被移动或删除'); }
  if (!st.isFile()) return fail(res, 400, '不是文件');
  const ext = path.extname(abs).toLowerCase();
  const mime = FILE_MIME[ext] || 'application/octet-stream';
  let forceDownload = Boolean(opts.forceDownload);
  if (!forceDownload) {
    try {
      const reqUrl = res && res.req && res.req.url;
      if (reqUrl) {
        const sp = new URL(reqUrl, 'http://localhost').searchParams;
        const dl = String(sp.get('download') || '').trim().toLowerCase();
        forceDownload = dl === '1' || dl === 'true';
      }
    } catch {}
  }
  const inline = !forceDownload && (Boolean(opts.preferInline) || /^(text\/|image\/|font\/|audio\/|video\/)|^application\/(pdf|json|xml|xhtml\+xml|wasm|javascript)/.test(mime));
  const name = path.basename(abs);
  const reqRange = String((res.req && res.req.headers && res.req.headers.range) || '');
  const tagBase = String(hashTag || '').toLowerCase().slice(0, 16) || 'file';
  const etag = `"${tagBase}-${st.size.toString(16)}-${Math.floor(st.mtimeMs).toString(16)}${forceDownload ? '-dl' : ''}"`;
  const cacheCtrl = (forceDownload || opts.noImmutable) ? 'private, no-cache' : 'private, max-age=86400, immutable';
  if (!reqRange && etagMatches(res.req && res.req.headers && res.req.headers['if-none-match'], etag)) {
    res.writeHead(304, {
      etag,
      'cache-control': cacheCtrl,
      'x-content-type-options': 'nosniff',
    });
    return res.end();
  }
  const asciiFallback = name.replace(/[^\x20-\x7e]/g, '_').replace(/["\\]/g, '_') || 'download';
  const head = {
    'content-type': mime,
    'content-disposition': `${inline ? 'inline' : 'attachment'}; filename="${asciiFallback}"; filename*=UTF-8''${encodeURIComponent(name)}`,
    'accept-ranges': 'bytes',
    'cache-control': cacheCtrl,
    etag,
    'x-content-type-options': 'nosniff',
  };
  let start = 0, end = st.size - 1, code = 200;
  const m = /^bytes=(\d*)-(\d*)$/.exec(reqRange.trim());
  if (m && (m[1] || m[2])) {
    if (m[1]) {
      start = parseInt(m[1], 10);
      end = m[2] ? Math.min(parseInt(m[2], 10), st.size - 1) : st.size - 1;
    } else {
      const n = parseInt(m[2], 10);
      start = Math.max(0, st.size - n);
    }
    if (!(start >= 0) || start > end || start >= st.size) {
      res.writeHead(416, { ...head, 'content-range': `bytes */${st.size}` });
      return res.end();
    }
    code = 206;
  }
  const headers = { ...head, 'content-length': String(end - start + 1) };
  if (code === 206) headers['content-range'] = `bytes ${start}-${end}/${st.size}`;
  res.writeHead(code, headers);
  if (!st.size || (res.req && res.req.method === 'HEAD')) return res.end();
  const stream = fs.createReadStream(abs, { start, end });
  stream.on('error', e => { log(`文件下发失败 ${name}：${e.message}`); try { res.destroy(); } catch {} });
  res.on('close', () => { try { stream.destroy(); } catch {} });
  stream.pipe(res);
}
// 大文件流式下发：支持 Range（手机浏览器断点续传/边下边看），不再把整包读进内存。
async function serveFileRef(res, cfg, threadId, hash) {
  const abs = fileStore()[String(hash).toLowerCase()];
  if (!abs || !fs.existsSync(abs)) return fail(res, 404, '文件不存在或已被移动');
  let extraCwd = '';
  if (threadId && threadId !== '_') {
    try {
      const hit = (await sessionIndex(cfg)).find(t => t.id === threadId);
      if (hit && hit.cwd) extraCwd = hit.cwd;
    } catch {}
  }
  if (!sec.isSafeServePath(abs, cfg, collectFileRoots(extraCwd))) {
    return fail(res, 403, '路径不在允许访问的工作区范围内');
  }
  return streamDiskFile(res, abs, hash);
}
// 目录级 HTML 在线预览静态容器：以 HTML 所在目录为根，按相对路径托管同目录及子目录下的 CSS/JS/图片/字体/JSON 等资源。
async function serveHtmlPreview(res, cfg, threadId, hash, rawSubPath = '') {
  const entryAbs = fileStore()[String(hash).toLowerCase()];
  if (!entryAbs || !fs.existsSync(entryAbs)) return fail(res, 404, '预览文件不存在或已被移动');
  if (!/^\.(?:html?|xhtml)$/i.test(path.extname(entryAbs))) {
    return fail(res, 400, '仅支持对 HTML 文件开启在线预览容器');
  }
  let extraCwd = '';
  if (threadId && threadId !== '_') {
    try {
      const hit = (await sessionIndex(cfg)).find(t => t.id === threadId);
      if (hit && hit.cwd) extraCwd = hit.cwd;
    } catch {}
  }
  const safeRoots = collectFileRoots(extraCwd);
  if (!sec.isSafeServePath(entryAbs, cfg, safeRoots)) {
    return fail(res, 403, '路径不在允许访问的工作区范围内');
  }
  const subRaw = String(rawSubPath || '');
  if (!subRaw) {
    const loc = `/api/sessions/${encodeURIComponent(threadId || '_')}/preview/${String(hash).toLowerCase()}/${encodeURIComponent(path.basename(entryAbs))}`;
    res.writeHead(302, { location: loc, 'cache-control': 'no-store' });
    return res.end();
  }
  const segs = [];
  for (const part of subRaw.split('/')) {
    if (!part) continue;
    let dec;
    try { dec = decodeURIComponent(part); } catch { return fail(res, 400, '无效的预览资源路径'); }
    if (!dec || dec.includes('\0') || dec.includes('\\') || dec.includes('/') || dec === '..') {
      return fail(res, 403, '禁止越出 HTML 预览目录');
    }
    if (dec === '.') continue;
    segs.push(dec);
  }
  const baseDir = path.dirname(entryAbs);
  let realBase;
  try { realBase = fs.realpathSync(baseDir); } catch { return fail(res, 404, '预览目录不存在'); }
  const candidate = segs.length > 0 ? path.resolve(realBase, ...segs) : entryAbs;
  let target = candidate;
  try {
    if (fs.existsSync(target) && fs.statSync(target).isDirectory()) {
      const idx = path.join(target, 'index.html');
      if (fs.existsSync(idx)) target = idx;
    }
  } catch {}
  if (!fs.existsSync(target)) return fail(res, 404, '静态资源不存在');
  let realTarget;
  try { realTarget = fs.realpathSync(target); } catch { return fail(res, 404, '静态资源不可访问'); }
  const baseWithSep = realBase.endsWith(path.sep) ? realBase : realBase + path.sep;
  if (realTarget !== realBase && !realTarget.startsWith(baseWithSep)) {
    return fail(res, 403, '禁止越出 HTML 预览目录');
  }
  if (!sec.isSafeServePath(realTarget, cfg, safeRoots)) {
    return fail(res, 403, '资源路径不在允许访问范围内');
  }
  const relTag = crypto.createHash('sha256').update(`${hash}:${realTarget}`).digest('hex').slice(0, 16);
  return streamDiskFile(res, realTarget, relTag, { preferInline: true, noImmutable: true });
}

async function remoteAction(res, cfg, body) {
  const threadId = body.threadId;
  const action = body.action || '';
  if (!threadId && action !== 'respond') return fail(res, 400, 'threadId 必填');
  if (action === 'history') {
    // 用户点「加载更早对话记录」：先把该会话的窗口往前扩一轮，再回最新状态。
    growWindow(threadId);
    const thread = await threadState(cfg, threadId);
    return send(res, 200, { status: 'ok', thread });
  }
  if (action === 'settings') {
    const patch = {};
    if (body.model !== undefined || body.base !== undefined) {
      const full = fullModelOf(body.model || body.base, body.effort);
      patch.model = modelBaseOf(full);
      patch.effort = effortOf(full, body.effort);
    }
    if (body.effort !== undefined && patch.effort === undefined) patch.effort = body.effort;
    if (body.permissionMode !== undefined) patch.permissionMode = body.permissionMode;
    if (body.serviceTier !== undefined) patch.serviceTier = body.serviceTier;
    savePrefs(threadId === '_default' ? null : threadId, patch);
    if (threadId !== '_default' && patch.permissionMode) {
      await syncConversationPermissionPreset(cfg, threadId, patch.permissionMode);
    }
    const p = prefsOf(threadId === '_default' ? null : threadId);
    return send(res, 200, {
      status: 'ok',
      model: p.model || modelBaseOf(AGY_DEFAULT_MODEL),
      effort: p.effort || 'high',
      permissionMode: p.permissionMode || readHostDefaultPermissionMode() || 'full-access',
      serviceTier: p.serviceTier || null,
    });
  }
  if (action === 'goalRead') {
    return send(res, 200, { status: 'ok', goal: null, availability: 'unsupported' });
  }
  if (action === 'interrupt') {
    try {
      await lsRpc(cfg, 'CancelCascadeInvocation', { cascadeId: threadId });
      invalidateTrajCache();
      return send(res, 200, { status: 'ok' });
    } catch (e) {
      return fail(res, 502, `取消失败：${e.message}`);
    }
  }
  if (action === 'respond') {
    try {
      const st = body.settings || {};
      const r = await respondAsk(cfg, body.approvalId, body.answers || {}, {
        expectedCascadeId: threadId || '',
        mode: body.mode || '',
        sendOpts: {
          model: st.model || body.model,
          effort: st.effort || body.effort,
          permissionMode: st.permissionMode || body.permissionMode,
        },
      });
      return send(res, 200, r);
    } catch (e) {
      log(`回答失败: ${e.message}`);
      const code = Number.isInteger(e.statusCode)
        ? e.statusCode
        : (/input not registered/i.test(e.message) ? 409 : 502);
      return fail(res, code, code === 400 ? e.message : `回答失败：${e.message}`);
    }
  }
  if (action === 'send' || action === 'steer') {
    const text = body.text ?? body.message ?? body.prompt ?? '';
    if (!String(text).trim()) return fail(res, 400, '消息内容为空');
    const st = body.settings || {};
    const opts = {
      model: st.model || body.model,
      effort: st.effort || body.effort,
      permissionMode: st.permissionMode || body.permissionMode,
      slashCommand: body.slashCommand || null,
    };
    if (opts.model || opts.effort || opts.permissionMode) savePrefs(threadId, { model: opts.model, effort: opts.effort, permissionMode: opts.permissionMode });
    try {
      const r = await sendUserMessage(cfg, threadId, text, opts);
      return send(res, 200, { status: 'ok', accepted: true, requestId: body.requestId || null, model: r.model, permissionMode: r.permissionMode });
    } catch (e) {
      log(`发送失败 ${threadId}: ${e.message}`);
      return fail(res, 502, `发送失败：${e.message}`);
    }
  }
  return send(res, 200, { status: 'ok' });
}

async function remoteCreate(res, cfg, body) {
  try {
    const b = body || {};
    const r = await createThread(cfg, b);
    const hasFirstTurn = Boolean(
      String(b.text ?? b.prompt ?? b.message ?? '').trim()
      || (Array.isArray(b.images) && b.images.length)
      || (Array.isArray(b.files) && b.files.length)
      || (Array.isArray(b.textBlocks) && b.textBlocks.length)
    );
    return send(res, 200, {
      status: 'ok',
      id: r.id,
      firstTurn: hasFirstTurn ? 'accepted' : 'skipped',
      projectId: r.projectId || null,
      cwd: r.cwd || null,
      model: r.model || null,
      permissionMode: r.permissionMode || null,
    });
  } catch (e) {
    log(`新建会话失败: ${e.message}`);
    return fail(res, 502, `新建会话失败：${e.message}`);
  }
}

// ─────────────────────────────── WebSocket（最小实现） ───────────────────────────────

function wsAccept(key) {
  // RFC 6455 的固定 GUID：258EAFA5-E914-47DA-95CA-C5AB0DC85B11
  // （之前少写了一个 C，浏览器会因 accept 校验失败直接断开 —— 手机端进会话一片空白就是这个）
  return crypto.createHash('sha1').update(key + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
}
function wsFrame(opcode, payload) {
  const data = Buffer.isBuffer(payload) ? payload : Buffer.from(String(payload), 'utf8');
  const len = data.length;
  let head;
  if (len < 126) head = Buffer.from([0x80 | opcode, len]);
  else if (len < 65536) { head = Buffer.alloc(4); head[0] = 0x80 | opcode; head[1] = 126; head.writeUInt16BE(len, 2); }
  else { head = Buffer.alloc(10); head[0] = 0x80 | opcode; head[1] = 127; head.writeBigUInt64BE(BigInt(len), 2); }
  return Buffer.concat([head, data]);
}

// Codey 前端只接受一次 state（revision 必须为 1），之后必须走 delta：
// revision = baseRevision + 1，patches 为 RFC6902 子集（JSON Pointer 路径 + add/remove/replace）。
function escPtr(k) {
  return String(k).replace(/~/g, '~0').replace(/\//g, '~1');
}

function diffPatches(a, b, path, out = []) {
  if (a === b) return out;
  const arrA = Array.isArray(a);
  const arrB = Array.isArray(b);
  if (arrA && arrB) {
    const n = Math.min(a.length, b.length);
    for (let i = 0; i < n; i++) diffPatches(a[i], b[i], `${path}/${i}`, out);
    for (let i = n; i < b.length; i++) out.push({ op: 'add', path: `${path}/${i}`, value: b[i] });
    for (let i = a.length - 1; i >= b.length; i--) out.push({ op: 'remove', path: `${path}/${i}` });
    return out;
  }
  const objA = a !== null && typeof a === 'object';
  const objB = b !== null && typeof b === 'object';
  if (objA && objB && !arrA && !arrB) {
    for (const k of Object.keys(a)) if (!Object.prototype.hasOwnProperty.call(b, k)) out.push({ op: 'remove', path: `${path}/${escPtr(k)}` });
    for (const k of Object.keys(b)) {
      if (!Object.prototype.hasOwnProperty.call(a, k)) out.push({ op: 'add', path: `${path}/${escPtr(k)}`, value: b[k] });
      else diffPatches(a[k], b[k], `${path}/${escPtr(k)}`, out);
    }
    return out;
  }
  out.push({ op: 'replace', path: path || '', value: b });
  return out;
}

// 轻量变更指纹：轨迹摘要的 stepCount / lastModifiedTime / 子代理、侧问与后台任务状态。
async function threadSignatureWithIndex(cfg, cascadeId) {
  const [idx, bgRes] = await Promise.all([
    sessionIndex(cfg),
    cachedBackgroundTasks(cfg).catch(() => ({ ok: false, tasks: [] })),
  ]);
  const t = idx.find(x => x.id === cascadeId);
  if (!t) return { sig: null, idx, bgRes };
  const kids = idx
    .filter(x => x.id !== cascadeId && (x.parentId === cascadeId || x.rootId === cascadeId))
    .map(k => `${k.id}:${k.stepCount}:${k.running ? 1 : 0}`);
  const sideCandidates = idx.filter(x => x.isSideQuestion && !goneHas(x.id));
  const sqParts = [];
  for (const sq of sideCandidates) {
    let meta = SIDE_Q_META_CACHE.get(sq.id);
    if (!meta || !meta.parentId) {
      meta = await resolveSideQuestionMeta(cfg, sq.id).catch(() => null);
    }
    if (meta && meta.parentId === cascadeId) {
      sqParts.push(`${sq.id}:${sq.stepCount}:${sq.running ? 1 : 0}`);
    }
  }
  const bgParts = ((bgRes && bgRes.tasks) || [])
    .filter(x => x && x.conversationId === cascadeId)
    .map(x => {
      const tk = x.task || {};
      return `${tk.taskId || ''}:${tk.startTime || ''}:${tk.stepIndex != null ? tk.stepIndex : ''}`;
    })
    .sort();
  const sig = `${t.updatedAt}|${t.stepCount}|${t.running ? 1 : 0}|${kids.join(',')}|sq:${sqParts.join(',')}|bg:${bgParts.join(',')}`;
  return { sig, idx, bgRes };
}

async function threadSignature(cfg, cascadeId) {
  const { sig } = await threadSignatureWithIndex(cfg, cascadeId);
  return sig;
}

function attachWsReader(socket, stop, onText) {
  let inBuf = Buffer.alloc(0);
  let fragChunks = [];
  socket.on('data', buf => {
    inBuf = Buffer.concat([inBuf, buf]);
    for (;;) {
      if (inBuf.length < 2) return;
      const fin = (inBuf[0] & 0x80) !== 0;
      const opcode = inBuf[0] & 0x0f;
      const masked = (inBuf[1] & 0x80) !== 0;
      let len = inBuf[1] & 0x7f;
      let off = 2;
      if (len === 126) { if (inBuf.length < off + 2) return; len = inBuf.readUInt16BE(off); off += 2; }
      else if (len === 127) { if (inBuf.length < off + 8) return; len = Number(inBuf.readBigUInt64BE(off)); off += 8; }
      let mask = null;
      if (masked) { if (inBuf.length < off + 4) return; mask = inBuf.subarray(off, off + 4); off += 4; }
      if (inBuf.length < off + len) return;
      const payload = Buffer.from(inBuf.subarray(off, off + len));
      if (mask) for (let i = 0; i < payload.length; i += 1) payload[i] ^= mask[i & 3];
      inBuf = inBuf.subarray(off + len);
      if (opcode === 0x8) { stop(); socket.destroy(); return; }
      if (opcode === 0x9) { try { socket.write(wsFrame(0xa, payload)); } catch {} continue; }
      if (opcode === 0x1 || opcode === 0x0) {
        fragChunks.push(payload);
        if (fin) {
          const full = Buffer.concat(fragChunks).toString('utf8');
          fragChunks = [];
          onText(full);
        }
      }
    }
  });
}

const WS_DEFAULT_TAIL_STEPS = 600;
const WS_MAX_WINDOW_STEPS = 1200;

function computeWsTurnSig(turn) {
  if (!turn || typeof turn !== 'object') return '';
  const raw = turn.status === 'running'
    ? JSON.stringify(turn, (k, v) => (k === 'durationMs' || k === 'thinkingMs') ? undefined : v)
    : JSON.stringify(turn);
  return crypto.createHash('sha1').update(raw).digest('base64url');
}

async function attachPowertools(thread, cascadeId, opts) {
  if (!thread || typeof thread !== 'object') return thread;
  try {
    const pt = await powertoolsBridge.readThreadPowertools(cascadeId, thread, opts);
    if (pt && pt.available && pt.hasData) thread.powertools = pt;
  } catch {}
  return thread;
}

function extractWsPatchFields(thread) {
  const out = {
    title: thread.title,
    status: thread.status,
    running: Boolean(thread.running),
    model: thread.model,
    modelDisplay: thread.modelDisplay,
    effort: thread.effort,
    permissionMode: thread.permissionMode,
    currentFocus: thread.currentFocus,
    activeTaskCount: thread.activeTaskCount,
    runningSubagentCount: thread.runningSubagentCount,
    subagents: thread.subagents,
    backgroundTasks: thread.backgroundTasks,
    swarm: thread.swarm,
    sideQuestions: thread.sideQuestions,
    latestPlan: thread.latestPlan,
    pendingInteractions: thread.pendingInteractions,
  };
  if (Array.isArray(thread && thread.queuedMessages)) out.queuedMessages = thread.queuedMessages;
  if (thread && thread.powertools) out.powertools = thread.powertools;
  return out;
}

function extractWsDeltaMeta(thread, includeAllFileChanges) {
  const meta = {
    ...extractWsPatchFields(thread),
    cwd: thread.cwd,
    projectId: thread.projectId,
    projectName: thread.projectName,
  };
  if (includeAllFileChanges) meta.allFileChanges = thread.allFileChanges;
  return meta;
}

function computeWsRangeKey(range) {
  if (!range || typeof range !== 'object') return '';
  const hasMore = Boolean(range.hasMore != null ? range.hasMore : range.hasEarlier);
  return `${range.loadedFrom ?? ''}:${range.loadedTo ?? ''}:${range.totalSteps ?? ''}:${hasMore ? 1 : 0}`;
}

function createWsV2Tracker() {
  return {
    rev: 0,
    lastTurnSigs: new Map(),
    lastTurnOrderKey: '',
    lastRangeKey: '',
    lastLoadedFrom: null,
    lastMetaSig: '',
    lastAllFileChangesSig: '',
  };
}

function nextWsV2LoadEarlierWindow(state, msg, maxSteps = WS_MAX_WINDOW_STEPS) {
  const cap = Math.max(100, Number(maxSteps) || WS_MAX_WINDOW_STEPS);
  const rawBefore = msg && msg.beforeStep != null ? Number(msg.beforeStep) : NaN;
  const ref = Number.isFinite(rawBefore) ? Math.floor(rawBefore) : (state && state.pinnedFrom != null ? state.pinnedFrom : 0);
  const rawChunk = msg && msg.tailSteps != null ? Number(msg.tailSteps) : NaN;
  const chunk = Math.max(100, Math.min(600, Number.isFinite(rawChunk) && rawChunk > 0 ? Math.floor(rawChunk) : 600));
  const nextFrom = Math.max(0, ref - chunk);
  const total = Number(state && state.lastTotalSteps) || 0;
  const browsingHistory = total > 0 && (total - nextFrom) > cap;
  return { pinnedFrom: nextFrom, browsingHistory, maxSteps: cap };
}

function buildWsV2Frame(tracker, thread, opts = {}) {
  if (!thread || typeof thread !== 'object') return null;
  const force = Boolean(opts && opts.force);
  const turns = Array.isArray(thread.turns) ? thread.turns : [];
  const range = thread.range || null;
  const rangeKey = computeWsRangeKey(range);
  const loadedFrom = (range && range.loadedFrom != null) ? Number(range.loadedFrom) : null;

  const nextTurnSigs = new Map();
  const turnOrder = [];
  const changedTurns = [];
  for (const t of turns) {
    const tid = t && t.id != null ? String(t.id) : '';
    const sig = computeWsTurnSig(t);
    nextTurnSigs.set(tid, sig);
    turnOrder.push(tid);
    if (tracker.lastTurnSigs.get(tid) !== sig) changedTurns.push(t);
  }
  const turnOrderKey = turnOrder.join('\u0001');

  const patchObj = extractWsPatchFields(thread);
  const ptStatus = patchObj.powertools && patchObj.powertools.progress && patchObj.powertools.progress.status;
  const ptLive = ptStatus === 'running' || ptStatus === 'canceling';
  const metaJson = ptLive
    ? JSON.stringify(patchObj, (k, v) => (k === 'elapsedMs' || k === 'phaseElapsedMs') ? undefined : v)
    : JSON.stringify(patchObj);
  const metaSig = crypto.createHash('sha1').update(metaJson).digest('base64url');
  const allFileChangesSig = crypto.createHash('sha1')
    .update(JSON.stringify(thread.allFileChanges || null))
    .digest('base64url');

  const sameFullRange = rangeKey === tracker.lastRangeKey;
  const sameLoadedFrom = loadedFrom === tracker.lastLoadedFrom;
  const turnsUnchanged = turnOrderKey === tracker.lastTurnOrderKey && changedTurns.length === 0;
  const metaChanged = metaSig !== tracker.lastMetaSig;
  const allFileChangesChanged = allFileChangesSig !== tracker.lastAllFileChangesSig;

  if (!force && tracker.rev > 0 && sameFullRange && turnsUnchanged && !metaChanged && !allFileChangesChanged) {
    return null;
  }

  const prevRev = tracker.rev;
  const nextRev = prevRev + 1;
  tracker.rev = nextRev;
  tracker.lastTurnSigs = nextTurnSigs;
  tracker.lastTurnOrderKey = turnOrderKey;
  tracker.lastRangeKey = rangeKey;
  tracker.lastLoadedFrom = loadedFrom;
  tracker.lastMetaSig = metaSig;
  tracker.lastAllFileChangesSig = allFileChangesSig;

  if (prevRev === 0 || force || !sameLoadedFrom) {
    return { type: 'snapshot', rev: nextRev, thread };
  }
  if (sameFullRange && turnsUnchanged) {
    if (allFileChangesChanged) patchObj.allFileChanges = thread.allFileChanges;
    return { type: 'patch', rev: nextRev, patch: patchObj };
  }
  const maxDeltaTurns = Math.max(4, Math.floor(turns.length * 0.5));
  if (sameLoadedFrom && changedTurns.length > 0 && changedTurns.length <= maxDeltaTurns) {
    return {
      type: 'delta',
      rev: nextRev,
      meta: extractWsDeltaMeta(thread, allFileChangesChanged),
      range,
      turnOrder,
      changedTurns,
    };
  }
  return { type: 'snapshot', rev: nextRev, thread };
}

async function runWsV2(socket, cfg, cascadeId, url) {
  let closed = false, timer = null, lastSig = null, lastRunning = true, lastHasBg = false, busy = false;
  const initTail = Math.max(100, Math.min(WS_MAX_WINDOW_STEPS, Number(url.searchParams.get('tailSteps')) || WS_DEFAULT_TAIL_STEPS));
  const tracker = createWsV2Tracker();
  let pinnedFrom = null;
  let browsingHistory = false;
  let lastTotalSteps = 0;
  let lastSubIds = [];
  let pendingForce = false;
  const stop = () => { closed = true; if (timer) { clearTimeout(timer); timer = null; } };
  socket.on('close', stop);
  socket.on('error', stop);

  const schedule = () => {
    if (closed) return;
    if (timer) clearTimeout(timer);
    timer = setTimeout(() => emit(false), lastRunning ? 1800 : (lastHasBg ? 3200 : 6000));
  };

  const emit = async (force = false) => {
    if (closed) return;
    if (busy) { if (force) pendingForce = true; return; }
    busy = true;
    try {
      const sigRes = await threadSignatureWithIndex(cfg, cascadeId).catch(() => ({ sig: null, idx: null, bgRes: null }));
      const sigNow = sigRes.sig;
      const idxSelf = Array.isArray(sigRes.idx) ? sigRes.idx.find(x => x && x.id === cascadeId) : null;
      const estTotal = Math.max(lastTotalSteps, Number(idxSelf && idxSelf.stepCount) || 0);
      if (!browsingHistory && pinnedFrom != null && estTotal > 0 && (estTotal - pinnedFrom) > WS_MAX_WINDOW_STEPS) {
        pinnedFrom = Math.max(0, estTotal - WS_MAX_WINDOW_STEPS);
      }
      const ptStamp = powertoolsBridge.getQuickStamp(cascadeId, lastSubIds);
      const qStamp = getQueuedStore().getStamp(cascadeId);
      const sigKey = sigNow ? `${sigNow}|${pinnedFrom}|${browsingHistory ? 1 : 0}${ptStamp ? '|' + ptStamp : ''}${qStamp ? '|q:' + qStamp : ''}` : null;
      if (!force && tracker.rev > 0 && !lastRunning && sigKey && sigKey === lastSig) return;
      const opts = { compact: true };
      if (pinnedFrom != null) {
        opts.fromStep = pinnedFrom;
        opts.tailSteps = initTail;
        if (browsingHistory) opts.maxSteps = WS_MAX_WINDOW_STEPS;
      } else {
        opts.tailSteps = initTail;
      }
      if (Array.isArray(sigRes.idx)) opts.preloadedIdx = sigRes.idx;
      if (sigRes.bgRes) opts.preloadedBgTasks = sigRes.bgRes;
      const thread = await v2Engine().getThreadV2(cfg, cascadeId, opts);
      await attachPowertools(thread, cascadeId);
      if (thread) thread.queuedMessages = getQueuedStore().listPublic(cascadeId);
      if (closed) return;
      if (thread && thread.range) {
        lastTotalSteps = Math.max(lastTotalSteps, Number(thread.range.totalSteps) || Number(thread.range.loadedTo) || 0);
        if (pinnedFrom == null && thread.range.loadedFrom != null) pinnedFrom = thread.range.loadedFrom;
      }
      lastSubIds = (thread && Array.isArray(thread.subagents))
        ? thread.subagents.filter(x => x && x.id).slice(0, 12).map(x => x.id)
        : [];
      lastRunning = Boolean(thread.running);
      lastHasBg = Array.isArray(thread.backgroundTasks) && thread.backgroundTasks.length > 0;
      const nextPtStamp = powertoolsBridge.getQuickStamp(cascadeId, lastSubIds);
      const nextQStamp = getQueuedStore().getStamp(cascadeId);
      lastSig = sigNow ? `${sigNow}|${pinnedFrom}|${browsingHistory ? 1 : 0}${nextPtStamp ? '|' + nextPtStamp : ''}${nextQStamp ? '|q:' + nextQStamp : ''}` : null;
      const frame = buildWsV2Frame(tracker, thread, { force });
      if (frame) {
        socket.write(wsFrame(0x1, JSON.stringify(frame)));
      }
    } catch (e) {
      log(`V2 事件流 ${cascadeId}: ${e.message}`);
      if (e.code === 'GONE') {
        try {
          socket.write(wsFrame(0x1, JSON.stringify({ type: 'disconnected', message: e.message })));
          socket.write(wsFrame(0x8, Buffer.alloc(0)));
        } catch {}
        stop();
        socket.destroy();
      }
    } finally {
      busy = false;
      if (!closed) {
        if (pendingForce) { pendingForce = false; emit(true); }
        else schedule();
      }
    }
  };

  attachWsReader(socket, stop, text => {
    let msg = null;
    try { msg = JSON.parse(text); } catch { msg = null; }
    if (!msg) return;
    if (msg.type === 'ping') { try { socket.write(wsFrame(0x1, JSON.stringify({ type: 'pong' }))); } catch {} return; }
    if (msg.type === 'loadEarlier') {
      const next = nextWsV2LoadEarlierWindow({ pinnedFrom, lastTotalSteps }, msg, WS_MAX_WINDOW_STEPS);
      pinnedFrom = next.pinnedFrom;
      browsingHistory = next.browsingHistory;
      lastSig = null;
      if (timer) { clearTimeout(timer); timer = null; }
      emit(true);
    }
  });
  await emit(true);
}

function attachWs(server, cfg) {
  server.on('upgrade', async (req, socket) => {
    const ctx = requestCtx(req, cfg);
    if (!ctx.isTrustedProxy && !cidrAllowed(ctx.socketIp, cfg)) {
      audit(req, 'ws-deny-cidr', `socket=${ctx.socketIp}`);
      socket.write('HTTP/1.1 403 Forbidden\r\n\r\n');
      socket.destroy();
      return;
    }
    if (!sec.verifyOriginSecret(req, cfg, ctx)) {
      audit(req, 'ws-deny-origin-secret', `socket=${ctx.socketIp}`);
      socket.write('HTTP/1.1 403 Forbidden\r\n\r\n');
      socket.destroy();
      return;
    }
    const url = new URL(req.url, 'http://localhost');
    const route = ctx.route || '/';
    const mV2 = /^\/api\/v2\/events\/([^/]+)$/.exec(route);
    const mV1 = /^\/remote\/events\/([^/]+)$/.exec(route);
    const m = mV2 || mV1;
    const sess = sessionOf(req, cfg, ctx);
    if (!m || !sess) {
      socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n');
      socket.destroy();
      return;
    }
    const key = req.headers['sec-websocket-key'];
    if (!key) { socket.destroy(); return; }
    socket.write(
      'HTTP/1.1 101 Switching Protocols\r\n' +
      'Upgrade: websocket\r\nConnection: Upgrade\r\n' +
      `Sec-WebSocket-Accept: ${wsAccept(key)}\r\n\r\n`
    );
    const cascadeId = decodeURIComponent(m[1]);
    if (mV2) {
      return runWsV2(socket, cfg, cascadeId, url);
    }

    let closed = false, last = null, rev = 0, seen = null, busy = false, timer = null;
    const stop = () => { closed = true; if (timer) { clearInterval(timer); timer = null; } };
    socket.on('close', stop);
    socket.on('error', stop);

    const emit = async () => {
      if (closed || busy) return;
      busy = true;
      try {
        const sig = await threadSignature(cfg, cascadeId).catch(() => null);
        if (last && sig && sig === seen) return;
        const state = await threadState(cfg, cascadeId);
        if (closed) return;
        if (!last) {
          last = state; rev = 1; seen = sig;
          socket.write(wsFrame(0x1, JSON.stringify({ type: 'state', streamVersion: 2, revision: 1, state })));
          return;
        }
        const patches = diffPatches(last, state, '');
        if (!patches.length) { seen = sig; return; }
        rev += 1;
        socket.write(wsFrame(0x1, JSON.stringify({ type: 'delta', baseRevision: rev - 1, revision: rev, patches })));
        last = state; seen = sig;
      } catch (e) {
        log(`事件流 ${cascadeId}: ${e.message}`);
        if (e.code === 'GONE') {
          try {
            socket.write(wsFrame(0x1, JSON.stringify({ type: 'disconnected', message: e.message })));
            socket.write(wsFrame(0x8, Buffer.alloc(0)));
          } catch {}
          stop();
          socket.destroy();
        }
      } finally { busy = false; }
    };

    attachWsReader(socket, stop, text => {
      let msg = null;
      try { msg = JSON.parse(text); } catch { msg = null; }
      if (msg && msg.type === 'history') { growWindow(cascadeId); seen = null; emit(); }
    });
    await emit();
    if (!closed) timer = setInterval(emit, 3000);
  });
}

// ─────────────────────────────── 端口绑定 ───────────────────────────────

function listenWithScan(cfg) {
  const wanted = Number(cfg.port);
  // 顺延窗口：默认从「配置端口」开始向上找，最多 11 个；显式配置 portScan 时以它为准
  const explicit = Array.isArray(cfg.portScan) && cfg.portScan.length === 2 &&
    !(cfg.portScan[0] === DEFAULTS.portScan[0] && cfg.portScan[1] === DEFAULTS.portScan[1]);
  const [from, to] = explicit ? cfg.portScan : [wanted, wanted + 10];
  const candidates = [wanted];
  for (let p = from; p <= to; p++) if (p !== wanted) candidates.push(p);

  return new Promise((resolve, reject) => {
    let i = 0;
    const tryNext = () => {
      if (i >= candidates.length) return reject(new Error(`端口 ${from}-${to} 全部被占用`));
      const port = candidates[i++];
      const server = http.createServer((req, res) => handle(req, res, cfg).catch(e => fail(res, 500, e.message)));
      server.once('error', err => {
        if (err.code === 'EADDRINUSE') { log(`端口 ${port} 被占用，尝试下一个`); tryNext(); }
        else reject(err);
      });
      server.listen(port, cfg.host, () => resolve({ server, port }));
    };
    tryNext();
  });
}

function lanAddresses() {
  const nets = require('os').networkInterfaces();
  const out = [];
  for (const list of Object.values(nets)) for (const n of list || []) {
    if (n.family === 'IPv4' && !n.internal) out.push(n.address);
  }
  return out;
}

function lanAddressList(port, basePath) {
  const bp = !basePath || basePath === '/' ? '/' : `${basePath.replace(/\/$/, '')}/`;
  const rank = ip => {
    if (/^192\.168\./.test(ip)) return { pri: 0, kind: 'lan', preferred: true };
    if (/^10\./.test(ip)) return { pri: 1, kind: 'lan', preferred: true };
    if (/^172\.(1[6-9]|2\d|3[01])\./.test(ip)) return { pri: 2, kind: 'lan', preferred: true };
    if (/^198\.18\./.test(ip)) return { pri: 9, kind: 'tun', preferred: false };
    return { pri: 5, kind: 'other', preferred: false };
  };
  return lanAddresses().map(ip => {
    const r = rank(ip);
    return { url: `http://${ip}:${port}${bp}`, ip, preferred: r.preferred, kind: r.kind, _pri: r.pri };
  }).sort((a, b) => a._pri - b._pri || a.ip.localeCompare(b.ip))
    .map(({ _pri, ...rest }) => rest);
}

function panelSecurityView(cfg) {
  const totp = sec.loadTotp(DATA);
  const sc = (cfg && cfg.security) || {};
  const rawSecret = typeof sc.originSecret === 'string' ? sc.originSecret : '';
  const preview = rawSecret
    ? (rawSecret.length > 10 ? `${rawSecret.slice(0, 6)}…${rawSecret.slice(-4)}` : `${rawSecret.slice(0, 3)}…`)
    : '';
  return {
    totpEnabled: Boolean(totp.enabled),
    totpPending: Boolean(!totp.enabled && totp.pendingSecret),
    publicKeyOnly: Boolean(sc.publicKeyOnly),
    requireOriginSecret: Boolean(sc.requireOriginSecret),
    originSecretPreview: preview,
    hasOriginSecret: Boolean(rawSecret),
    trustedProxies: Array.isArray(sc.trustedProxies) ? sc.trustedProxies : [],
    publicUrl: String(sc.publicUrl || ''),
  };
}

function revokeKeySessions(keyId) {
  const sessions = loadSessions();
  let count = 0;
  for (const [sid, s] of Object.entries(sessions)) {
    if (s && s.keyId === keyId) { delete sessions[sid]; count += 1; }
  }
  if (count > 0) saveSessions(sessions);
  return count;
}

function checkSidecarToken(req, url) {
  const expected = process.env.ANTIGRAVITY_SIDECAR_UI_TOKEN || '';
  if (!expected) return true;
  const got = String((req.headers && req.headers['x-sidecar-token']) || url.searchParams.get('token') || '');
  return sec.safeEqualStr(got, expected);
}

async function handleSidecarSecurityApi(req, res, cfg, url, p) {
  if (req.method === 'POST' && !checkSidecarToken(req, url)) {
    return fail(res, 403, 'Sidecar 管理令牌校验失败');
  }
  const auth = ensureAuth(cfg);
  const account = (auth && auth.username) || 'admin';
  if (req.method === 'GET' && p === '/api/panel/totp') {
    return send(res, 200, sec.ensurePendingTotp(DATA, account, 'Antigravity Bridge'));
  }
  if (req.method === 'POST' && p === '/api/panel/totp/enable') {
    let body;
    try { body = await readBody(req); } catch { return fail(res, 400, '请求体不是 JSON'); }
    const r = sec.enableTotp(DATA, body && body.code);
    if (!r.ok) return send(res, 400, { ok: false, status: 'failed', message: r.message });
    log('已在控制面板启用 TOTP 二次验证');
    return send(res, 200, { ok: true, enabled: true });
  }
  if (req.method === 'POST' && p === '/api/panel/totp/reset') {
    const r = sec.resetTotp(DATA, account, 'Antigravity Bridge');
    log('已在控制面板重置 TOTP 待绑定密钥');
    return send(res, 200, { ok: true, enabled: false, pendingSecret: r.pendingSecret, otpauthUri: r.otpauthUri });
  }
  if (req.method === 'POST' && p === '/api/panel/totp/disable') {
    sec.disableTotp(DATA);
    log('已在控制面板停用 TOTP 二次验证');
    return send(res, 200, { ok: true, enabled: false });
  }
  if (req.method === 'POST' && p === '/api/panel/keys/create') {
    let body;
    try { body = await readBody(req); } catch { return fail(res, 400, '请求体不是 JSON'); }
    const created = sec.createKey(DATA, body || {});
    log(`已在控制面板创建 Access Key：${created.record.id}（${created.record.role}）`);
    return send(res, 200, { ok: true, key: created.key, record: created.record });
  }
  if (req.method === 'POST' && p === '/api/panel/keys/revoke') {
    let body;
    try { body = await readBody(req); } catch { return fail(res, 400, '请求体不是 JSON'); }
    const r = sec.revokeKey(DATA, body && body.id);
    if (!r.ok) return fail(res, 404, r.message || '未找到指定密钥');
    const revokedSessions = revokeKeySessions(r.record.id);
    log(`已在控制面板吊销 Access Key：${r.record.id}，清理会话 ${revokedSessions} 条`);
    return send(res, 200, { ok: true, revokedSessions });
  }
  if (req.method === 'POST' && p === '/api/panel/sessions/clear') {
    const cleared = Object.keys(loadSessions()).length;
    saveSessions({});
    log(`已在控制面板清空全部会话（共 ${cleared} 条）`);
    return send(res, 200, { ok: true, cleared });
  }
  if (req.method === 'POST' && p === '/api/panel/security') {
    let body;
    try { body = await readBody(req); } catch { return fail(res, 400, '请求体不是 JSON'); }
    cfg.security = cfg.security || { ...DEFAULTS.security };
    if (typeof body.publicKeyOnly === 'boolean') cfg.security.publicKeyOnly = body.publicKeyOnly;
    if (typeof body.requireOriginSecret === 'boolean') cfg.security.requireOriginSecret = body.requireOriginSecret;
    if (Array.isArray(body.trustedProxies)) {
      cfg.security.trustedProxies = body.trustedProxies.map(x => String(x || '').trim()).filter(Boolean);
    } else if (typeof body.trustedProxies === 'string') {
      cfg.security.trustedProxies = body.trustedProxies.split(/[\s,]+/).map(x => x.trim()).filter(Boolean);
    }
    if (typeof body.publicUrl === 'string') cfg.security.publicUrl = body.publicUrl.trim();
    let rotatedSecret;
    if (body.rotateOriginSecret) {
      rotatedSecret = crypto.randomBytes(32).toString('base64url');
      cfg.security.originSecret = rotatedSecret;
    }
    const saved = deepMerge(readJSON(P.config(), {}), { security: cfg.security });
    writeJSON(P.config(), saved);
    log('已在控制面板更新安全策略');
    const out = { ok: true, security: panelSecurityView(cfg) };
    if (rotatedSecret) out.originSecret = rotatedSecret;
    return send(res, 200, out);
  }
  if (req.method === 'POST' && p === '/api/panel/telemetry') {
    let body = {};
    try { body = await readBody(req); } catch { return fail(res, 400, '请求体不是 JSON'); }
    const settings = powertoolsBridge.updateSettings(body || {});
    log('已在控制面板更新遥测显示设置');
    return send(res, 200, { ok: true, settings, rates: powertoolsBridge.getRatesStatus() });
  }
  return false;
}

function startSidecarUiServer(cfg, info) {
  const webPort = Number(process.env.ANTIGRAVITY_SIDECAR_WEB_PORT || 0);
  if (!Number.isInteger(webPort) || webPort <= 0 || webPort === info.port) return null;
  const preloadCandidates = [
    path.join(os.homedir(), '.gemini', 'config', 'node_modules', 'sidecar_sdk', 'preload.js'),
    path.join(os.homedir(), '.gemini', 'antigravity', 'lib', 'node_modules', 'sidecar_sdk', 'preload.js'),
  ];
  const uiServer = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url, `http://127.0.0.1:${webPort}`);
      const p = url.pathname;
      if (req.method === 'GET' && (p === '/' || p === '/panel' || p === '/panel.html')) {
        const fp = path.join(webRoot(), 'panel.html');
        if (!fs.existsSync(fp)) return fail(res, 404, 'panel.html not found');
        return send(res, 200, fs.readFileSync(fp, 'utf8'), { 'content-type': MIME['.html'] });
      }
      if (req.method === 'GET' && p === '/preload.js') {
        const hit = preloadCandidates.find(f => fs.existsSync(f));
        const js = hit ? fs.readFileSync(hit, 'utf8') : '/* no sidecar preload */';
        return send(res, 200, js, { 'content-type': MIME['.js'] });
      }
      if (req.method === 'GET' && p === '/api/panel-status') {
        const px = systemProxy();
        if (px.enable && px.server && px.reachable === null) px.reachable = await probeProxy(px.server);
        const ls = await getLS(cfg).catch(e => ({ ok: false, error: e.message }));
        const auth = readJSON(P.auth(), null);
        const sessMap = loadSessions();
        const activeSessions = Object.entries(sessMap).filter(([sid, s]) => Boolean(validateSessionRecord(sid, s, cfg, null))).length;
        let recentThreads = [];
        try {
          const list = await v2Engine().listThreadsV2(cfg, { limit: 6 });
          recentThreads = (list.threads || []).slice(0, 6).map(t => ({
            id: t.id, title: t.title, projectName: t.projectName || '', running: Boolean(t.running), updatedAt: t.updatedAt || null,
          }));
        } catch {}
        const bp = !cfg.basePath || cfg.basePath === '/' ? '/' : `${cfg.basePath.replace(/\/$/, '')}/`;
        return send(res, 200, {
          ok: true, pid: process.pid, port: info.port, host: cfg.host,
          startedAt: info.startedAt, uptimeSec: Math.floor((Date.now() - info.startedMs) / 1000),
          version: VERSION,
          managedBy: process.env.ANTIGRAVITY_LS_ADDRESS ? 'antigravity-sidecar' : 'standalone',
          localUrl: `http://127.0.0.1:${info.port}${bp}`,
          lanUrls: lanAddressList(info.port, cfg.basePath),
          routes: { studio: '/', classic: '/classic', dsh: '/dsh' },
          proxy: px,
          languageServer: ls && ls.ok ? { ok: true, protocol: lsTargetProtocol(ls), port: lsTargetPort(ls), httpsPort: ls.httpsPort || 0, httpPort: ls.httpPort || 0, version: ls.version || '' } : { ok: false, error: (ls && ls.error) || '未连接' },
          auth: { username: (auth && auth.username) || 'admin' },
          activeSessions, recentThreads,
          security: panelSecurityView(cfg),
          keys: sec.listKeys(DATA),
          powertools: { ...powertoolsBridge.detectInstallation(), rates: powertoolsBridge.getRatesStatus() },
        });
      }
      if (p.startsWith('/api/panel/')) {
        const handled = await handleSidecarSecurityApi(req, res, cfg, url, p);
        if (handled !== false) return handled;
      }
      return fail(res, 404, 'not found');
    } catch (e) {
      return fail(res, 500, e.message);
    }
  });
  uiServer.on('error', err => log(`Sidecar UI 面板监听失败 (127.0.0.1:${webPort}): ${err.message}`));
  uiServer.listen(webPort, '127.0.0.1', () => log(`Sidecar 控制面板已就绪：http://127.0.0.1:${webPort}/`));
  return uiServer;
}

// ─────────────────────────────── 子命令 ───────────────────────────────

// 已有实例在跑就不再抢端口（否则会出现 18888 一个、18889 一个，手机端连到旧代码）
async function aliveInstance() {
  let rt;
  try { rt = JSON.parse(fs.readFileSync(P.runtime(), 'utf8')); } catch { return null; }
  if (!rt || !rt.pid || !rt.port || rt.pid === process.pid) return null;
  try { process.kill(rt.pid, 0); } catch { return null; }
  const body = await new Promise(resolve => {
    const req = http.get({ host: '127.0.0.1', port: rt.port, path: '/healthz', timeout: 4000 }, r => {
      let s = ''; r.setEncoding('utf8'); r.on('data', d => { s += d; }); r.on('end', () => { try { resolve(JSON.parse(s)); } catch { resolve(null); } });
    });
    req.on('timeout', () => { req.destroy(); resolve(null); });
    req.on('error', () => resolve(null));
  });
  return body && body.ok === true && body.app === APP ? rt : null;
}

async function cmdServe() {
  // 兜底：不让一个意外异常把服务带走；崩溃时写日志并退出，交给看护任务立刻拉回
  process.on('uncaughtException', e => {
    const code = e && e.code;
    if (code === 'EPIPE' || code === 'ECONNRESET' || code === 'ERR_STREAM_DESTROYED') {
      // 只是宿主断开 stdout，进程本身还活着：记一笔继续跑，交给看护判断存活。
      try { log(`stdout 已断开（${code}），服务继续运行`); } catch {}
      return;
    }
    try { log(`未捕获异常，进程退出：${e && e.stack || e}`); } catch {}
    process.exit(1);
  });
  process.on('unhandledRejection', e => {
    try { log(`未处理的 Promise 拒绝（已忽略）：${e && e.stack || e}`); } catch {}
  });
  const cfg = loadConfig();
  ensureAuth(cfg);
  const prev = await aliveInstance();
  if (prev) {
    log(`已有实例在运行（pid ${prev.pid}，端口 ${prev.port}），本次启动退出，避免端口顺延到 ${prev.port + 1}`);
    return;
  }
  const { server, port } = await listenWithScan(cfg);
  attachWs(server, cfg);
  const startedAt = new Date().toISOString();
  const startedMs = Date.now();
  writeJSON(P.runtime(), {
    port, host: cfg.host, basePath: cfg.basePath, pid: process.pid, startedAt, version: VERSION,
  });
  const addrs = lanAddresses().map(a => `http://${a}:${port}${cfg.basePath === '/' ? '' : cfg.basePath}`);
  log(`已启动：${cfg.host}:${port}${port !== cfg.port ? `（端口 ${cfg.port} 被占用）` : ''}`);
  for (const a of addrs) log(`局域网地址：${a}`);
  const uiServer = startSidecarUiServer(cfg, { port, startedAt, startedMs });
  const ls = await getLS(cfg);
  log(ls.ok ? `语言服务：${lsTargetProtocol(ls)}://127.0.0.1:${lsTargetPort(ls)}（版本 ${ls.version || '未知'}）` : `语言服务：${ls.error}`);
  const updater = getAgyUpdater(cfg);
  updater.startScheduler();
  const qStore = getQueuedStore();
  qStore.startDispatcher({
    isThreadReadyForFollowup: async tid => {
      const idx = await sessionIndex(cfg).catch(() => []);
      const self = idx.find(x => x.id === tid);
      if (!self) return false;
      if (self.running || self.statusRaw === 'CASCADE_RUN_STATUS_RUNNING' || self.statusRaw === 'CASCADE_RUN_STATUS_WAITING_FOR_USER') {
        return false;
      }
      const t = await v2Engine().getThreadV2(cfg, tid, { tailSteps: 40, compact: true, preloadedIdx: idx }).catch(() => null);
      if (!t || t.running) return false;
      if (Array.isArray(t.pendingInteractions) && t.pendingInteractions.length > 0) return false;
      return true;
    },
    sendFn: (tid, text, opts) => sendUserMessage(cfg, tid, text, opts),
  });
  const shutdown = () => {
    try { qStore.stopDispatcher(); } catch {}
    try { updater.stopScheduler(); } catch {}
    try { flushFilesStoreSync(); } catch {}
    try { flushSessionsSync(); } catch {}
    try { fs.unlinkSync(P.runtime()); } catch {}
    if (uiServer) {
      try { uiServer.close(); } catch {}
      try { if (typeof uiServer.closeAllConnections === 'function') uiServer.closeAllConnections(); } catch {}
    }
    try { server.close(() => process.exit(0)); } catch {}
    try { if (typeof server.closeAllConnections === 'function') server.closeAllConnections(); } catch {}
    setTimeout(() => process.exit(0), 1500).unref();
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

async function cmdPasswd() {
  const cfg = loadConfig();
  const user = ARGS.user || process.env.AGY_BRIDGE_USER || 'admin';
  let pass = ARGS.password || process.env.AGY_BRIDGE_PASSWORD;
  if (!pass) {
    process.stdout.write(`新密码（账号 ${user}）: `);
    pass = await new Promise(r => {
      const stdin = process.stdin;
      stdin.resume();
      stdin.setEncoding('utf8');
      stdin.once('data', d => { stdin.pause(); r(d.trim()); });
    });
  }
  if (!pass || pass.length < 8) { console.error('密码至少 8 位'); process.exit(2); }
  const prevAuth = readJSON(P.auth(), null);
  const auth = createAuth({ username: user, password: pass, iterations: cfg.auth.iterations });
  if (prevAuth) auth.rotatedAt = new Date().toISOString();
  writeJSON(P.auth(), auth, 0o600);
  saveSessions({});
  try { fs.unlinkSync(P.pair()); } catch {}
  audit({ headers: {}, socket: { remoteAddress: '127.0.0.1' } }, 'passwd', `user=${user}`);
  log(`账号已更新为 ${user}，全部会话已失效`);
  console.log(`账号: ${user}\n密码: ${pass}`);
}

function cmdKey() {
  loadConfig();
  const sub = ARGS._[1] || 'list';
  if (sub === 'create') {
    const created = sec.createKey(DATA, {
      label: ARGS.label || ARGS._[2] || 'CLI 密钥',
      role: ARGS.role === 'readonly' ? 'readonly' : 'full',
      days: Number(ARGS.days) || 0,
      requireTotp: Boolean(ARGS['require-totp'] || ARGS.requireTotp),
    });
    console.log(JSON.stringify({ ok: true, key: created.key, record: created.record }, null, 2));
    return;
  }
  if (sub === 'list') {
    console.log(JSON.stringify(sec.listKeys(DATA), null, 2));
    return;
  }
  if (sub === 'revoke') {
    const id = ARGS.id || ARGS._[2];
    if (!id) { console.error('用法: key revoke <id>'); process.exit(2); }
    const r = sec.revokeKey(DATA, id);
    if (!r.ok) { console.error(r.message || '吊销失败'); process.exit(1); }
    const revokedSessions = revokeKeySessions(r.record.id);
    console.log(JSON.stringify({ ok: true, id: r.record.id, revokedSessions, record: r.record }, null, 2));
    return;
  }
  console.error('用法: key <create|list|revoke> [--label NAME] [--role full|readonly] [--days N] [--require-totp]');
  process.exit(2);
}

function cmdConfig() {
  const cfg = loadConfig();
  const sub = ARGS._[1];
  if (!sub || sub === 'get') return console.log(JSON.stringify(cfg, null, 2));
  if (sub === 'set') {
    const key = ARGS._[2], value = ARGS._[3];
    if (!key) { console.error('用法: config set <key> <value>（key 支持 a.b 点路径，值按 JSON 解析）'); process.exit(2); }
    let parsed; try { parsed = JSON.parse(value); } catch { parsed = value; }
    const parts = key.split('.');
    let node = cfg;
    for (const part of parts.slice(0, -1)) { if (typeof node[part] !== 'object' || node[part] === null) node[part] = {}; node = node[part]; }
    node[parts[parts.length - 1]] = parsed;
    writeJSON(P.config(), cfg);
    console.log(`${key} = ${JSON.stringify(parsed)}`);
    return;
  }
  console.error('用法: config [get|set]');
  process.exit(2);
}

async function cmdStatus() {
  const cfg = loadConfig();
  const rt = readJSON(P.runtime(), null);
  const auth = readJSON(P.auth(), null);
  const ls = await getLS(cfg);
  console.log(JSON.stringify({
    app: APP, version: VERSION, dataDir: DATA,
    configuredPort: cfg.port, host: cfg.host, runtime: rt,
    auth: auth ? { username: auth.username, iterations: auth.iterations, createdAt: auth.createdAt, rotatedAt: auth.rotatedAt } : null,
    languageServer: ls.ok ? { protocol: lsTargetProtocol(ls), port: lsTargetPort(ls), httpsPort: ls.httpsPort || 0, httpPort: ls.httpPort || 0, version: ls.version } : { error: ls.error },
    sessions: Object.keys(loadSessions()).length,
  }, null, 2));
}

// ─────────────────────────────── MCP（stdio） ───────────────────────────────

function mcpTools() {
  return [
    {
      name: 'bridge_status',
      description: '查看 LAN 桥的端口、运行状态、语言服务发现结果与账号',
      inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    },
    {
      name: 'bridge_threads',
      description: '列出本机 Antigravity 会话（id/标题/工作区/更新时间）',
      inputSchema: { type: 'object', properties: { limit: { type: 'number' } }, additionalProperties: false },
    },
  ];
}

async function cmdMcp() {
  const cfg = loadConfig();
  let buf = '';
  const sendMsg = obj => process.stdout.write(JSON.stringify(obj) + '\n');
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', async chunk => {
    buf += chunk;
    let idx;
    while ((idx = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, idx).trim();
      buf = buf.slice(idx + 1);
      if (!line) continue;
      let msg;
      try { msg = JSON.parse(line); } catch { continue; }
      if (msg.method === 'initialize') {
        sendMsg({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: '2024-11-05', capabilities: { tools: {} }, serverInfo: { name: APP, version: VERSION } } });
      } else if (msg.method === 'tools/list') {
        sendMsg({ jsonrpc: '2.0', id: msg.id, result: { tools: mcpTools() } });
      } else if (msg.method === 'tools/call') {
        const name = msg.params && msg.params.name;
        try {
          if (name === 'bridge_status') {
            const rt = readJSON(P.runtime(), null);
            const ls = await getLS(cfg);
            sendMsg({ jsonrpc: '2.0', id: msg.id, result: { content: [{ type: 'text', text: JSON.stringify({ runtime: rt, languageServer: ls.ok ? ls : ls.error }, null, 2) }] } });
          } else if (name === 'bridge_threads') {
            const threads = await listThreads(cfg, (msg.params.arguments && msg.params.arguments.limit) || 20);
            sendMsg({ jsonrpc: '2.0', id: msg.id, result: { content: [{ type: 'text', text: JSON.stringify(threads, null, 2) }] } });
          } else {
            sendMsg({ jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: `unknown tool ${name}` } });
          }
        } catch (e) {
          sendMsg({ jsonrpc: '2.0', id: msg.id, result: { isError: true, content: [{ type: 'text', text: e.message }] } });
        }
      } else if (msg.id !== undefined && msg.method) {
        sendMsg({ jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: 'method not found' } });
      }
    }
  });
}

function cmdTotp() {
  const cfg = loadConfig();
  const auth = ensureAuth(cfg);
  const account = (auth && auth.username) || 'admin';
  const sub = ARGS._[1] || 'status';
  if (sub === 'status') {
    const st = sec.loadTotp(DATA);
    console.log(JSON.stringify({
      enabled: st.enabled,
      hasPending: Boolean(!st.enabled && st.pendingSecret),
      issuer: st.issuer,
      account,
      enabledAt: st.enabledAt,
    }, null, 2));
    return;
  }
  if (sub === 'setup') {
    const info = ARGS.reset
      ? sec.resetTotp(DATA, account, 'Antigravity Bridge')
      : sec.ensurePendingTotp(DATA, account, 'Antigravity Bridge');
    console.log(JSON.stringify(info, null, 2));
    return;
  }
  if (sub === 'enable') {
    const code = ARGS.code || ARGS._[2];
    if (!code) { console.error('用法: totp enable <6位验证码>'); process.exit(2); }
    const r = sec.enableTotp(DATA, code);
    if (!r.ok) { console.error(r.message || '启用失败'); process.exit(1); }
    console.log(JSON.stringify(r, null, 2));
    return;
  }
  if (sub === 'disable') {
    console.log(JSON.stringify(sec.disableTotp(DATA), null, 2));
    return;
  }
  console.error('用法: totp <status|setup|enable|disable> [--reset] [--code 123456]');
  process.exit(2);
}

function cmdSessions() {
  loadConfig();
  const sub = ARGS._[1] || 'list';
  if (sub === 'clear') {
    const cleared = Object.keys(loadSessions()).length;
    saveSessions({});
    console.log(JSON.stringify({ ok: true, cleared }, null, 2));
    return;
  }
  if (sub === 'list') {
    const list = Object.entries(loadSessions()).map(([sid, s]) => ({
      sidPrefix: sid.slice(0, 8) + '…',
      ip: s && s.ip,
      authType: (s && s.authType) || 'password',
      role: (s && s.role) || 'full',
      keyId: (s && s.keyId) || null,
      isProxied: Boolean(s && s.isProxied),
      createdAt: s && s.createdAt ? new Date(s.createdAt).toISOString() : null,
      lastSeen: s && s.lastSeen ? new Date(s.lastSeen).toISOString() : null,
    }));
    console.log(JSON.stringify(list, null, 2));
    return;
  }
  console.error('用法: sessions <clear|list>');
  process.exit(2);
}

// 进程正常退出时兜底同步落盘防抖/节流中的内存映射
process.on('exit', () => {
  try { flushFilesStoreSync(); } catch {}
  try { flushSessionsSync(); } catch {}
});

// ─────────────────────────────── main ───────────────────────────────

module.exports = {
  LS_TRAJ_TTL_MS,
  LS_BGTASK_TTL_MS,
  SLASH_CMD_TTL_MS,
  SLASH_CMD_CACHE,
  PROJECTS_CACHE_TTL_MS,
  FILES_FLUSH_DEBOUNCE_MS,
  SESSIONS_FLUSH_INTERVAL_MS,
  GZIP_THRESHOLD_BYTES,
  WS_DEFAULT_TAIL_STEPS,
  WS_MAX_WINDOW_STEPS,
  invalidateTrajCache,
  invalidateBgTaskCache,
  invalidateSlashCmdCache,
  invalidateProjectsCache,
  invalidateModelTableCache,
  cachedBackgroundTasks,
  sessionIndex,
  threadSignature,
  threadSignatureWithIndex,
  mergeAndNormalizeSlashCommands,
  getSlashCommands,
  getSlashCommandEntries,
  parseMcpPromptArgs,
  resolveSlashCommandForSend,
  buildSlashItemsForSend,
  sanitizeBtwLabel,
  normalizeTextBlocks,
  buildSendUserItems,
  buildTextBlocksPlainFallback,
  sendUserMessage,
  createThread,
  extractAskStepData,
  buildAskResponses,
  formatAskAnswersMessage,
  respondAsk,
  resolveSideQuestionMeta,
  SIDE_Q_META_CACHE,
  handleV2Route,
  v2Engine,
  // 性能优化导出（供单测与复用）
  photoAttachment,
  storeMedia,
  uriToPath,
  resolveReference,
  collectFileRoots,
  resolveFilesBatchV2,
  resolveFileReference,
  serveFileRef,
  serveHtmlPreview,
  fileStore,
  fileHash,
  rememberFile,
  flushFilesStoreAsync,
  flushFilesStoreSync,
  resetFilesStoreForTest,
  loadSessions,
  saveSessions,
  touchSessionLastSeen,
  flushSessionsAsync,
  flushSessionsSync,
  resetSessionsCacheForTest,
  readProjects,
  modelTable,
  computeWeakEtag,
  etagMatches,
  send,
  computeWsTurnSig,
  extractWsPatchFields,
  createWsV2Tracker,
  buildWsV2Frame,
  nextWsV2LoadEarlierWindow,
  hubFiles,
  readHubDaemon,
  probeCsrfPort,
  lsRpcOnce,
  getLS,
  resetLsCacheForTest,
  readHostDefaultPermissionMode,
  applyPermission,
  syncConversationPermissionPreset,
  setConversationPinned,
  parseAnnotationPbtxt,
  readLocalAnnotationsMap,
  uploadsDir,
  sanitizeUploadFilename,
  normalizeUploadedFiles,
  formatUploadSize,
  initChunkUpload,
  appendChunkUpload,
  completeChunkUpload,
  abortChunkUpload,
  UPLOAD_TICKETS,
  UPLOAD_TICKET_TTL_MS,
  UPLOAD_TICKET_MAX_LIFE_MS,
  issueUploadTicket,
  verifyUploadTicket,
  isUploadTicketRoute,
  handle,
  createThread,
  remoteCreate,
  sendUserMessage,
  parseAgyAccount,
  parseAgyPlanAndCredits,
  buildAgyQuotaSnapshot,
  powertoolsBridge,
};

if (require.main === module) {
  (async () => {
    switch (CMD) {
      case 'serve': return cmdServe();
      case 'passwd': return cmdPasswd();
      case 'config': return cmdConfig();
      case 'key': return cmdKey();
      case 'totp': return cmdTotp();
      case 'sessions': return cmdSessions();
      case 'status': return cmdStatus();
      case 'mcp': return cmdMcp();
      default:
        console.error(`用法: ${APP} <serve|passwd|config|key|totp|sessions|status|mcp> [--data DIR] [--port N]`);
        process.exit(2);
    }
  })();
}
