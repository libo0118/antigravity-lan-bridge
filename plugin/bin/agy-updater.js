'use strict';

/**
 * Antigravity (App / LS + CLI `agy`) 定时版本检查与手动升级器。
 *
 * - 定时后台查询官方最新版本（默认每 2 小时，可手动点「立即检查」刷新）；
 * - 绝不静默自动升级，只在用户手动点击「升级」后异步执行并回传实时日志与结果；
 * - 兼容 Linux 常驻/SSH 模式、macOS、Windows 以及所有依赖注入单元测试。
 */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const https = require('node:https');
const { execFile, spawn } = require('node:child_process');

const DEFAULT_INTERVAL_MS = Math.max(
  10 * 60 * 1000,
  Number(process.env.AGY_UPDATE_CHECK_MS) || 2 * 60 * 60 * 1000
);
const GETTING_STARTED_URL = 'https://antigravity.google/docs/getting-started.md';
const CHANGELOG_URL = 'https://antigravity.google/docs/changelog.md';
const CLI_MANIFEST_BASE = 'https://antigravity-cli-auto-updater-974169037036.us-central1.run.app/manifests';
const MAX_LOG_CHARS = 12000;

function parseSemver(raw) {
  const m = /(\d+)\.(\d+)\.(\d+)/.exec(String(raw || ''));
  if (!m) return null;
  return [Number(m[1]), Number(m[2]), Number(m[3])];
}

function normalizeSemver(raw) {
  const p = parseSemver(raw);
  return p ? `${p[0]}.${p[1]}.${p[2]}` : '';
}

function compareSemver(a, b) {
  const pa = parseSemver(a);
  const pb = parseSemver(b);
  if (!pa || !pb) return 0;
  for (let i = 0; i < 3; i++) {
    if (pa[i] > pb[i]) return 1;
    if (pa[i] < pb[i]) return -1;
  }
  return 0;
}

function detectCliPlatform(platform = process.platform, arch = process.arch) {
  const a = arch === 'arm64' ? 'arm64' : 'amd64';
  if (platform === 'darwin') return `darwin_${a}`;
  if (platform === 'win32') return `windows_${a}`;
  return `linux_${a}`;
}

function detectAppPlatformKey(platform = process.platform, arch = process.arch) {
  const isArm = arch === 'arm64';
  if (platform === 'darwin') return isArm ? 'darwin-arm' : 'darwin-x64';
  if (platform === 'win32') return isArm ? 'windows-arm' : 'windows-x64';
  return isArm ? 'linux-arm' : 'linux-x64';
}

function parseAppLatestFromGettingStarted(markdown, platformKey = detectAppPlatformKey()) {
  const text = String(markdown || '');
  const escaped = platformKey.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const re = new RegExp(
    `https://storage\\.googleapis\\.com/antigravity-public/antigravity-hub/(\\d+\\.\\d+\\.\\d+)-(\\d+)/${escaped}/[^\\s)"'<>]+`,
    'i'
  );
  const m = re.exec(text);
  if (m) {
    return { version: m[1], buildId: m[2], downloadUrl: m[0] };
  }
  const anyRe = /https:\/\/storage\.googleapis\.com\/antigravity-public\/antigravity-hub\/(\d+\.\d+\.\d+)-(\d+)\/[^\s)"'<>]+/i;
  const any = anyRe.exec(text);
  if (any) {
    return { version: any[1], buildId: any[2], downloadUrl: '' };
  }
  return null;
}

function parseLatestFromChangelog(markdown, sectionTitle) {
  const text = String(markdown || '');
  const idx = text.indexOf(`## ${sectionTitle}`);
  if (idx < 0) return '';
  const slice = text.slice(idx, idx + 4000);
  const m = /###\s+\[?v?(\d+\.\d+\.\d+)/i.exec(slice);
  return m ? m[1] : '';
}

function httpHeadInfo(url, timeoutMs = 15000, maxRedirects = 4) {
  return new Promise((resolve, reject) => {
    const req = https.request(url, { method: 'HEAD', timeout: timeoutMs, headers: { 'user-agent': 'antigravity-lan-bridge/0.1' } }, res => {
      res.resume();
      if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location && maxRedirects > 0) {
        const next = new URL(res.headers.location, url).toString();
        return httpHeadInfo(next, timeoutMs, maxRedirects - 1).then(resolve, reject);
      }
      if (res.statusCode !== 200) return reject(new Error(`HEAD HTTP ${res.statusCode}`));
      const len = Number(res.headers['content-length']) || 0;
      const acceptRanges = String(res.headers['accept-ranges'] || '').toLowerCase().includes('bytes');
      resolve({ url, size: len, acceptRanges });
    });
    req.on('error', reject);
    req.on('timeout', () => req.destroy(new Error('HEAD timeout')));
    req.end();
  });
}

function downloadRangeChunk(url, start, end, chunkPath, onBytes, stallMs = 45000, maxRedirects = 4) {
  return new Promise((resolve, reject) => {
    let settled = false;
    let received = 0;
    const expected = end - start + 1;
    const ws = fs.createWriteStream(chunkPath);
    let stallTimer = null;
    const resetStall = req => {
      if (stallTimer) clearTimeout(stallTimer);
      stallTimer = setTimeout(() => {
        if (settled) return;
        settled = true;
        try { req.destroy(new Error('chunk stall timeout')); } catch { /* ignore */ }
        try { ws.destroy(); } catch { /* ignore */ }
        reject(new Error(`分片超时 (${start}-${end})`));
      }, stallMs);
    };

    const req = https.get(url, {
      headers: { 'user-agent': 'antigravity-lan-bridge/0.1', range: `bytes=${start}-${end}` },
    }, res => {
      if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location && maxRedirects > 0) {
        if (stallTimer) clearTimeout(stallTimer);
        res.resume();
        ws.destroy();
        const next = new URL(res.headers.location, url).toString();
        return downloadRangeChunk(next, start, end, chunkPath, onBytes, stallMs, maxRedirects - 1).then(resolve, reject);
      }
      if (res.statusCode !== 206 && res.statusCode !== 200) {
        if (stallTimer) clearTimeout(stallTimer);
        res.resume();
        ws.destroy();
        settled = true;
        return reject(new Error(`Range HTTP ${res.statusCode}`));
      }
      res.on('data', chunk => {
        if (settled) return;
        received += chunk.length;
        resetStall(req);
        if (typeof onBytes === 'function') onBytes(chunk.length);
        if (!ws.write(chunk)) {
          res.pause();
          ws.once('drain', () => { if (!settled) res.resume(); });
        }
      });
      res.on('error', err => {
        if (settled) return;
        settled = true;
        if (stallTimer) clearTimeout(stallTimer);
        ws.destroy();
        reject(err);
      });
      res.on('end', () => {
        if (settled) return;
        if (stallTimer) clearTimeout(stallTimer);
        ws.end(() => {
          if (settled) return;
          settled = true;
          if (received !== expected) {
            return reject(new Error(`分片长度不匹配 (${received}/${expected})`));
          }
          resolve();
        });
      });
    });
    resetStall(req);
    req.on('error', err => {
      if (settled) return;
      settled = true;
      if (stallTimer) clearTimeout(stallTimer);
      ws.destroy();
      reject(err);
    });
    ws.on('error', err => {
      if (settled) return;
      settled = true;
      if (stallTimer) clearTimeout(stallTimer);
      try { req.destroy(); } catch { /* ignore */ }
      reject(err);
    });
  });
}

async function downloadFileParallel(url, destPath, tmpDir, onLog, concurrency = 6) {
  const head = await httpHeadInfo(url, 15000);
  if (!head.acceptRanges || head.size < 8 * 1024 * 1024) {
    throw new Error('range_unavailable');
  }
  const total = head.size;
  const partSize = Math.ceil(total / concurrency);
  const parts = [];
  for (let i = 0; i < concurrency; i++) {
    const start = i * partSize;
    if (start >= total) break;
    const end = Math.min(total - 1, start + partSize - 1);
    parts.push({ i, start, end, file: path.join(tmpDir, `part-${i}.bin`) });
  }
  let downloaded = 0;
  const startedAt = Date.now();
  let lastLogAt = 0;
  const reportProgress = () => {
    const now = Date.now();
    if (now - lastLogAt < 2000 && downloaded < total) return;
    lastLogAt = now;
    const pct = Math.min(100, Math.round((downloaded / total) * 100));
    const sec = Math.max(0.2, (now - startedAt) / 1000);
    const speed = formatBytesMB(downloaded / sec) + '/s';
    onLog(`并发下载 (${parts.length} 路)：${pct}% · ${formatBytesMB(downloaded)} / ${formatBytesMB(total)} · ${speed}\n`);
  };

  onLog(`开始 ${parts.length} 路并发分片下载（总计 ${formatBytesMB(total)}）…\n`);
  await Promise.all(parts.map(async p => {
    let lastErr = null;
    for (let attempt = 1; attempt <= 3; attempt++) {
      let attemptBytes = 0;
      try {
        await downloadRangeChunk(head.url, p.start, p.end, p.file, n => {
          attemptBytes += n;
          downloaded += n;
          reportProgress();
        });
        return;
      } catch (e) {
        downloaded = Math.max(0, downloaded - attemptBytes);
        lastErr = e;
        if (attempt < 3) {
          onLog(`分片 #${p.i + 1} 重试 (${attempt}/3)：${e.message}\n`);
          await new Promise(r => setTimeout(r, 1500 * attempt));
        }
      }
    }
    throw lastErr || new Error(`分片 #${p.i + 1} 下载失败`);
  }));

  await new Promise((resolve, reject) => {
    const out = fs.createWriteStream(destPath);
    out.on('error', reject);
    (async () => {
      try {
        for (const p of parts) {
          await new Promise((resPipe, rejPipe) => {
            const rs = fs.createReadStream(p.file);
            rs.on('error', rejPipe);
            rs.on('end', resPipe);
            rs.pipe(out, { end: false });
          });
          try { fs.unlinkSync(p.file); } catch { /* ignore */ }
        }
        out.end(resolve);
      } catch (e) {
        out.destroy();
        reject(e);
      }
    })();
  });
  const totalSec = Math.max(0.2, (Date.now() - startedAt) / 1000);
  onLog(`下载完成（${formatBytesMB(total)}，平均 ${formatBytesMB(total / totalSec)}/s）\n`);
}

function httpGetText(url, timeoutMs = 15000, maxRedirects = 4) {
  return new Promise((resolve, reject) => {
    const req = https.get(url, { timeout: timeoutMs, headers: { 'user-agent': 'antigravity-lan-bridge/0.1' } }, res => {
      if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location && maxRedirects > 0) {
        res.resume();
        const next = new URL(res.headers.location, url).toString();
        return httpGetText(next, timeoutMs, maxRedirects - 1).then(resolve, reject);
      }
      if (res.statusCode !== 200) {
        res.resume();
        return reject(new Error(`HTTP ${res.statusCode}`));
      }
      let buf = '';
      res.setEncoding('utf8');
      res.on('data', d => { buf += d; });
      res.on('end', () => resolve(buf));
    });
    req.on('error', reject);
    req.on('timeout', () => {
      req.destroy(new Error('timeout'));
    });
  });
}

function execFileText(cmd, args, opts = {}) {
  return new Promise((resolve, reject) => {
    execFile(cmd, args, { timeout: 10000, maxBuffer: 2 * 1024 * 1024, ...opts }, (err, stdout, stderr) => {
      if (err) {
        err.stdout = stdout || '';
        err.stderr = stderr || '';
        return reject(err);
      }
      resolve({ stdout: String(stdout || ''), stderr: String(stderr || '') });
    });
  });
}

function findAgyCliBin(env = process.env, homedir = os.homedir(), platform = process.platform) {
  const candidates = [];
  if (env && env.AGY_CLI_BIN) candidates.push(env.AGY_CLI_BIN);
  if (platform === 'win32') {
    const localApp = (env && env.LOCALAPPDATA) || path.join(homedir, 'AppData', 'Local');
    candidates.push(path.join(localApp, 'agy', 'bin', 'agy.exe'));
  } else {
    candidates.push(path.join(homedir, '.local', 'bin', 'agy'));
    candidates.push('/usr/local/bin/agy');
    candidates.push('/usr/bin/agy');
  }
  for (const c of candidates) {
    if (!c) continue;
    try {
      if (fs.existsSync(c)) return c;
    } catch { /* ignore */ }
  }
  return '';
}

function dirSizeBytes(targetPath) {
  let total = 0;
  let st;
  try { st = fs.lstatSync(targetPath); } catch { return 0; }
  if (!st.isDirectory()) return st.size || 0;
  let entries = [];
  try { entries = fs.readdirSync(targetPath); } catch { return 0; }
  for (const name of entries) {
    total += dirSizeBytes(path.join(targetPath, name));
  }
  return total;
}

function scanOldVersions({ homedir = os.homedir(), activeAppVersion = '', latestInstalledAppVersion = '' } = {}) {
  const items = [];
  const keepSet = new Set();
  const act = normalizeSemver(activeAppVersion);
  const lat = normalizeSemver(latestInstalledAppVersion);
  if (act) keepSet.add(act);
  if (lat) keepSet.add(lat);

  // 1) ~/.antigravity-hub-server/bin/<ver>-<arch>
  const hubBinDir = path.join(homedir, '.antigravity-hub-server', 'bin');
  try {
    const dirs = fs.readdirSync(hubBinDir)
      .map(name => {
        const m = /^(\d+\.\d+\.\d+)-([a-z0-9_]+)$/i.exec(name);
        if (!m) return null;
        const full = path.join(hubBinDir, name);
        try { if (!fs.statSync(full).isDirectory()) return null; } catch { return null; }
        return { name, ver: m[1], full };
      })
      .filter(Boolean);
    if (dirs.length > 1) {
      dirs.sort((a, b) => compareSemver(b.ver, a.ver));
      keepSet.add(dirs[0].ver); // 始终保留最高版本
      for (const d of dirs) {
        if (keepSet.has(d.ver)) continue;
        items.push({ kind: 'hub-bin', label: `SSH 引擎 v${d.ver}`, path: d.full, bytes: dirSizeBytes(d.full) });
      }
    }
  } catch { /* ignore */ }

  // 2) ~/.local/opt/antigravity/Antigravity-x64.bak-*
  const optDir = path.join(homedir, '.local', 'opt', 'antigravity');
  try {
    for (const name of fs.readdirSync(optDir)) {
      if (!/^Antigravity-[^/]+\.bak-/i.test(name)) continue;
      const full = path.join(optDir, name);
      items.push({ kind: 'app-backup', label: `旧版备份 ${name}`, path: full, bytes: dirSizeBytes(full) });
    }
  } catch { /* ignore */ }

  // 3) ~/.local/bin/agy.bak* / agy.old* / agy.tmp*
  const localBinDir = path.join(homedir, '.local', 'bin');
  try {
    for (const name of fs.readdirSync(localBinDir)) {
      if (!/^agy\.(bak|old|tmp)/i.test(name)) continue;
      const full = path.join(localBinDir, name);
      items.push({ kind: 'cli-backup', label: `CLI 残留 ${name}`, path: full, bytes: dirSizeBytes(full) });
    }
  } catch { /* ignore */ }

  const totalBytes = items.reduce((acc, x) => acc + (x.bytes || 0), 0);
  return { items, totalBytes };
}

function cleanupOldVersions(opts = {}) {
  const scanned = scanOldVersions(opts);
  const removed = [];
  let freedBytes = 0;
  for (const item of scanned.items) {
    try {
      fs.rmSync(item.path, { recursive: true, force: true });
      removed.push(item);
      freedBytes += item.bytes || 0;
    } catch { /* ignore */ }
  }
  return { removed, freedBytes };
}

function formatBytesMB(bytes) {
  const n = Number(bytes) || 0;
  if (n >= 1024 * 1024) return `${(n / (1024 * 1024)).toFixed(1)} MB`;
  if (n >= 1024) return `${Math.round(n / 1024)} KB`;
  return `${n} B`;
}

function createAgyUpdater(opts = {}) {
  const dataDir = opts.dataDir || '';
  const log = typeof opts.log === 'function' ? opts.log : () => {};
  const intervalMs = typeof opts.intervalMs === 'number' ? opts.intervalMs : DEFAULT_INTERVAL_MS;
  const fetchText = opts.fetchText || httpGetText;
  const execText = opts.execText || execFileText;
  const spawnProc = opts.spawnProc || spawn;
  const getLsInfo = typeof opts.getLsInfo === 'function' ? opts.getLsInfo : async () => null;
  const findCliBin = opts.findCliBin || (() => findAgyCliBin());
  const platform = opts.platform || process.platform;
  const arch = opts.arch || process.arch;
  const homedir = opts.homedir || os.homedir();
  const nowFn = opts.now || (() => Date.now());

  const cacheFile = dataDir ? path.join(dataDir, 'agy-update-cache.json') : '';

  let state = {
    checkedAt: 0,
    checking: false,
    app: {
      label: 'Antigravity 服务',
      current: '',
      latest: '',
      hasUpdate: false,
      canUpgrade: platform === 'linux',
      downloadUrl: '',
      mode: '',
      note: '',
      error: '',
    },
    cli: {
      label: 'Antigravity CLI (agy)',
      current: '',
      latest: '',
      hasUpdate: false,
      canUpgrade: false,
      downloadUrl: '',
      binPath: '',
      error: '',
    },
  };

  let upgrade = {
    state: 'idle', // idle | upgrading | done | error
    target: '',
    startedAt: 0,
    finishedAt: 0,
    fromVersion: '',
    toVersion: '',
    message: '',
    logs: '',
  };

  let checkInFlight = null;
  let bootTimer = null;
  let pollTimer = null;

  function loadCache() {
    if (!cacheFile) return;
    try {
      const raw = JSON.parse(fs.readFileSync(cacheFile, 'utf8'));
      if (raw && typeof raw === 'object') {
        if (raw.checkedAt) state.checkedAt = Number(raw.checkedAt) || 0;
        if (raw.app && typeof raw.app === 'object') state.app = { ...state.app, ...raw.app };
        if (raw.cli && typeof raw.cli === 'object') state.cli = { ...state.cli, ...raw.cli };
      }
    } catch { /* ignore */ }
  }

  function saveCache() {
    if (!cacheFile) return;
    try {
      fs.mkdirSync(path.dirname(cacheFile), { recursive: true });
      const tmp = `${cacheFile}.${process.pid}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify({
        checkedAt: state.checkedAt,
        app: state.app,
        cli: state.cli,
      }, null, 2), 'utf8');
      fs.renameSync(tmp, cacheFile);
    } catch { /* ignore */ }
  }

  function appendLog(chunk) {
    const text = String(chunk || '');
    if (!text) return;
    upgrade.logs = (upgrade.logs + text).slice(-MAX_LOG_CHARS);
  }

  async function detectLocalVersions() {
    let ls = null;
    try { ls = await getLsInfo(); } catch { ls = null; }
    const appCurrent = normalizeSemver(ls && ls.version);
    const hubFile = String((ls && ls.hubFile) || '');
    let isSshLs = false;
    if (hubFile) {
      const leaseFile = hubFile + '.lease';
      try {
        const st = fs.statSync(leaseFile);
        const fresh = (nowFn() - st.mtimeMs) < 10 * 60 * 1000;
        const leaseTxt = fs.readFileSync(leaseFile, 'utf8').trim();
        const leasePid = Number(leaseTxt.split(/\s+/)[1]) || 0;
        const lsPid = Number(ls && ls.pid) || 0;
        isSshLs = fresh && (!lsPid || !leasePid || leasePid === lsPid);
      } catch { isSshLs = false; }
    }

    const cliBin = findCliBin();
    let cliCurrent = '';
    if (cliBin) {
      try {
        const res = await execText(cliBin, ['--version'], { timeout: 5000 });
        cliCurrent = normalizeSemver(res.stdout || res.stderr);
      } catch { /* ignore */ }
    }
    return { appCurrent, isSshLs, cliBin, cliCurrent };
  }

  function getStatusSnapshot() {
    const appHas = Boolean(state.app.latest && state.app.current && compareSemver(state.app.latest, state.app.current) > 0);
    const cliHas = Boolean(state.cli.latest && state.cli.current && compareSemver(state.cli.latest, state.cli.current) > 0);
    const updateCount = (appHas ? 1 : 0) + (cliHas ? 1 : 0);
    const oldInfo = scanOldVersions({ homedir, activeAppVersion: state.app.current });
    return {
      status: 'ok',
      checkedAt: state.checkedAt || 0,
      nextCheckAt: state.checkedAt ? state.checkedAt + intervalMs : 0,
      intervalMs,
      checking: state.checking,
      hasUpdate: updateCount > 0,
      updateCount,
      upgrade: { ...upgrade },
      app: { ...state.app, hasUpdate: appHas },
      cli: { ...state.cli, hasUpdate: cliHas },
      cleanup: {
        count: oldInfo.items.length,
        totalBytes: oldInfo.totalBytes,
        totalLabel: formatBytesMB(oldInfo.totalBytes),
        items: oldInfo.items.map(x => ({ label: x.label, bytes: x.bytes, sizeLabel: formatBytesMB(x.bytes) })),
      },
    };
  }

  function runCleanupOldVersions() {
    const res = cleanupOldVersions({ homedir, activeAppVersion: state.app.current });
    if (res.removed.length) {
      log(`已清理 ${res.removed.length} 个旧版本残留，释放 ${formatBytesMB(res.freedBytes)}`);
    }
    return {
      ...res,
      freedLabel: formatBytesMB(res.freedBytes),
      snapshot: getStatusSnapshot(),
    };
  }

  async function checkUpdates({ force = false } = {}) {
    const now = nowFn();
    if (!force && state.checkedAt && now - state.checkedAt < intervalMs && (state.app.latest || state.cli.latest)) {
      // 仅刷新本地当前版本号（轻量），不重复请求外网
      const local = await detectLocalVersions();
      if (local.appCurrent) state.app.current = local.appCurrent;
      state.app.mode = local.isSshLs ? 'ssh-remote' : 'local';
      if (local.cliCurrent) state.cli.current = local.cliCurrent;
      state.cli.binPath = local.cliBin || '';
      state.cli.canUpgrade = Boolean(local.cliBin);
      return getStatusSnapshot();
    }
    if (checkInFlight) return checkInFlight;

    state.checking = true;
    checkInFlight = (async () => {
      try {
        const local = await detectLocalVersions();
        const cliPlatform = detectCliPlatform(platform, arch);
        const appPlatformKey = detectAppPlatformKey(platform, arch);

        const [appRes, cliRes] = await Promise.allSettled([
          (async () => {
            const md = await fetchText(GETTING_STARTED_URL, 15000);
            const parsed = parseAppLatestFromGettingStarted(md, appPlatformKey);
            if (parsed && parsed.version) return parsed;
            const cl = await fetchText(CHANGELOG_URL, 15000);
            const v = parseLatestFromChangelog(cl, 'Antigravity App');
            return { version: v, buildId: '', downloadUrl: '' };
          })(),
          (async () => {
            const raw = await fetchText(`${CLI_MANIFEST_BASE}/${cliPlatform}.json`, 15000);
            const json = JSON.parse(raw);
            return {
              version: normalizeSemver(json && json.version),
              downloadUrl: String((json && json.url) || ''),
            };
          })(),
        ]);

        state.app = {
          label: 'Antigravity 服务',
          current: local.appCurrent || state.app.current || '',
          latest: appRes.status === 'fulfilled' ? (appRes.value.version || state.app.latest || '') : (state.app.latest || ''),
          hasUpdate: false,
          canUpgrade: platform === 'linux' && Boolean(appRes.status === 'fulfilled' && appRes.value.downloadUrl),
          downloadUrl: appRes.status === 'fulfilled' ? (appRes.value.downloadUrl || '') : (state.app.downloadUrl || ''),
          mode: local.isSshLs ? 'ssh-remote' : 'local',
          note: local.isSshLs ? '当前连接的是 Windows SSH 远程实例；升级后本机常驻包将同步至新版，Windows 端请同步更新桌面版' : '',
          error: appRes.status === 'rejected' ? String(appRes.reason && appRes.reason.message || appRes.reason || '检查失败') : '',
        };
        state.app.hasUpdate = Boolean(state.app.latest && state.app.current && compareSemver(state.app.latest, state.app.current) > 0);

        state.cli = {
          label: 'Antigravity CLI (agy)',
          current: local.cliCurrent || '',
          latest: cliRes.status === 'fulfilled' ? (cliRes.value.version || state.cli.latest || '') : (state.cli.latest || ''),
          hasUpdate: false,
          canUpgrade: Boolean(local.cliBin),
          downloadUrl: cliRes.status === 'fulfilled' ? (cliRes.value.downloadUrl || '') : (state.cli.downloadUrl || ''),
          binPath: local.cliBin || '',
          error: cliRes.status === 'rejected' ? String(cliRes.reason && cliRes.reason.message || cliRes.reason || '检查失败') : '',
        };
        state.cli.hasUpdate = Boolean(state.cli.latest && state.cli.current && compareSemver(state.cli.latest, state.cli.current) > 0);

        state.checkedAt = nowFn();
        saveCache();
        if (state.app.hasUpdate || state.cli.hasUpdate) {
          const items = [];
          if (state.app.hasUpdate) items.push(`App ${state.app.current} → ${state.app.latest}`);
          if (state.cli.hasUpdate) items.push(`CLI ${state.cli.current} → ${state.cli.latest}`);
          log(`检测到 Antigravity 新版本：${items.join('，')}`);
        }
        state.checking = false;
        return getStatusSnapshot();
      } finally {
        state.checking = false;
        checkInFlight = null;
      }
    })();

    return checkInFlight;
  }

  function runSpawnCapture(cmd, args, timeoutMs = 180000) {
    return new Promise((resolve, reject) => {
      const child = spawnProc(cmd, args, { stdio: ['ignore', 'pipe', 'pipe'] });
      let done = false;
      const timer = setTimeout(() => {
        if (done) return;
        done = true;
        try { child.kill('SIGTERM'); } catch { /* ignore */ }
        reject(new Error(`命令超时 (${Math.round(timeoutMs / 1000)}s)`));
      }, timeoutMs);
      if (child.stdout) child.stdout.on('data', d => appendLog(d.toString('utf8')));
      if (child.stderr) child.stderr.on('data', d => appendLog(d.toString('utf8')));
      child.on('error', err => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        reject(err);
      });
      child.on('close', code => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        if (code === 0) resolve({ code });
        else reject(new Error(`退出码 ${code}`));
      });
    });
  }

  async function executeCliUpgrade() {
    const cliBin = state.cli.binPath || findCliBin();
    if (!cliBin) throw new Error('未找到本机 agy 可执行文件');
    const fromVersion = state.cli.current || '';
    upgrade.fromVersion = fromVersion;
    upgrade.message = `正在执行 ${path.basename(cliBin)} update…`;
    appendLog(`$ ${cliBin} update\n`);
    await runSpawnCapture(cliBin, ['update'], 180000);

    let toVersion = '';
    try {
      const res = await execText(cliBin, ['--version'], { timeout: 5000 });
      toVersion = normalizeSemver(res.stdout || res.stderr);
    } catch { /* ignore */ }
    if (toVersion) {
      state.cli.current = toVersion;
      state.cli.hasUpdate = Boolean(state.cli.latest && compareSemver(state.cli.latest, toVersion) > 0);
    }

    if (platform === 'linux') {
      try {
        const active = await execText('systemctl', ['--user', 'is-active', 'antigravity-cli-daemon.service'], { timeout: 5000 });
        if (String(active.stdout || '').trim() === 'active') {
          appendLog('\n$ systemctl --user restart antigravity-cli-daemon.service\n');
          await execText('systemctl', ['--user', 'restart', 'antigravity-cli-daemon.service'], { timeout: 15000 });
          appendLog('已重启 antigravity-cli-daemon.service\n');
        }
      } catch { /* 未配置该服务则跳过 */ }
    }

    const cleaned = cleanupOldVersions({ homedir, activeAppVersion: state.app.current });
    if (cleaned.removed.length) {
      appendLog(`\n已自动清理 ${cleaned.removed.length} 个旧版本残留，释放 ${formatBytesMB(cleaned.freedBytes)}\n`);
    }

    upgrade.toVersion = toVersion || state.cli.latest || '';
    upgrade.message = fromVersion && upgrade.toVersion && fromVersion !== upgrade.toVersion
      ? `agy CLI 升级完成：v${fromVersion} → v${upgrade.toVersion}${cleaned.removed.length ? `（已清理旧版 ${formatBytesMB(cleaned.freedBytes)}）` : ''}`
      : `agy CLI 升级完成（当前 v${upgrade.toVersion || fromVersion || '最新'}）`;
    saveCache();
    log(upgrade.message);
  }

  function findPresyncedHubBinary(targetVer) {
    const v = normalizeSemver(targetVer);
    if (!v) return '';
    const archTag = arch === 'arm64' ? 'arm64' : 'x64';
    const p = path.join(homedir, '.antigravity-hub-server', 'bin', `${v}-${archTag}`, 'language_server');
    try {
      const st = fs.statSync(p);
      if (st.isFile() && st.size > 10 * 1024 * 1024) return p;
    } catch { /* ignore */ }
    return '';
  }

  async function executeAppUpgrade() {
    if (platform !== 'linux') {
      throw new Error('非 Linux 宿主机请直接在桌面端菜单点击升级，或通过官方链接下载安装包');
    }
    if (!state.app.downloadUrl && !state.app.latest) {
      await checkUpdates({ force: true });
    }
    const url = state.app.downloadUrl;
    const targetVer = state.app.latest || '';
    if (!targetVer) throw new Error('未获取到官方最新版本号');

    const fromVersion = state.app.current || '';
    upgrade.fromVersion = fromVersion;

    const presyncedBin = findPresyncedHubBinary(targetVer);
    const optParent = path.join(homedir, '.local', 'opt', 'antigravity');
    const targetDir = path.join(optParent, 'Antigravity-x64');
    const targetLsBin = path.join(targetDir, 'resources', 'bin', 'language_server');
    const installedOptVer = (() => {
      try { return normalizeSemver(fs.readFileSync(path.join(targetDir, '.version'), 'utf8')); } catch { return ''; }
    })();
    const alreadyInstalledOpt = installedOptVer === targetVer && fs.existsSync(targetLsBin);

    if (alreadyInstalledOpt) {
      upgrade.message = `本机已安装 v${targetVer}，正在切换运行实例…`;
      appendLog(`检测到本机常驻目录已安装 v${targetVer}（${targetLsBin}），跳过重复下载，直接切换运行实例…\n`);
    } else if (presyncedBin) {
      upgrade.message = `发现本机已同步 v${targetVer} 引擎，直接原地升级…`;
      appendLog(`发现本机已同步的 v${targetVer} 二进制：${presyncedBin}\n跳过 205 MB 网络下载，直接原地更新…\n`);
      fs.mkdirSync(path.dirname(targetLsBin), { recursive: true });
      const tmpBin = `${targetLsBin}.new-${Date.now()}`;
      fs.copyFileSync(presyncedBin, tmpBin);
      fs.chmodSync(tmpBin, 0o755);
      fs.renameSync(tmpBin, targetLsBin);
      try { fs.writeFileSync(path.join(targetDir, '.version'), `${targetVer}\n`, 'utf8'); } catch { /* ignore */ }
      appendLog(`已原子替换：${targetLsBin}\n`);
    } else {
      if (!url) throw new Error('未获取到官方 Linux 安装包下载地址');
      if (!/^https:\/\/storage\.googleapis\.com\/antigravity-public\/antigravity-hub\//.test(url)) {
        throw new Error('下载地址校验未通过');
      }
      upgrade.message = `正在下载 Antigravity v${targetVer} 安装包…`;

      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-app-upgrade-'));
      const tarPath = path.join(tmpDir, 'Antigravity.tar.gz');
      const extractDir = path.join(tmpDir, 'extract');
      fs.mkdirSync(extractDir, { recursive: true });

      try {
        try {
          await downloadFileParallel(url, tarPath, tmpDir, msg => appendLog(msg), 6);
        } catch (dlErr) {
          appendLog(`并发分片下载回退到 curl 断点续传：${dlErr.message}\n$ curl -fSL -C - ${url}\n`);
          await runSpawnCapture(
            'curl',
            ['-fSL', '-C', '-', '--connect-timeout', '20', '--speed-limit', '10240', '--speed-time', '60', '--max-time', '1800', '-o', tarPath, url],
            1820000
          );
        }
        upgrade.message = `正在解压并安装 v${targetVer}…`;
        appendLog('$ tar -xzf Antigravity.tar.gz\n');
        await runSpawnCapture('tar', ['-xzf', tarPath, '-C', extractDir], 120000);

        const entries = fs.readdirSync(extractDir);
        const extractedRoot = entries.length === 1 && fs.statSync(path.join(extractDir, entries[0])).isDirectory()
          ? path.join(extractDir, entries[0])
          : extractDir;
        const backupDir = `${targetDir}.bak-${Date.now()}`;
        fs.mkdirSync(optParent, { recursive: true });
        if (fs.existsSync(targetDir)) fs.renameSync(targetDir, backupDir);
        try {
          fs.renameSync(extractedRoot, targetDir);
        } catch (e) {
          await runSpawnCapture('cp', ['-a', extractedRoot, targetDir], 120000);
        }
        if (fs.existsSync(backupDir)) {
          try { fs.rmSync(backupDir, { recursive: true, force: true }); } catch { /* ignore */ }
        }
        try { fs.writeFileSync(path.join(targetDir, '.version'), `${targetVer}\n`, 'utf8'); } catch { /* ignore */ }
        appendLog(`已更新目录：${targetDir}\n`);
      } finally {
        try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch { /* ignore */ }
      }
    }

    // 同步更新 systemd antigravity-ls.service 版本参数并在活跃时重启；
    // 若存在旧版 --persistent_mode SSH 遗留进程阻塞了常驻服务接管，先优雅终止旧进程再重启切入新版
    const unitFile = path.join(homedir, '.config', 'systemd', 'user', 'antigravity-ls.service');
    let switchedService = false;
    if (fs.existsSync(unitFile)) {
      const prevUnit = fs.readFileSync(unitFile, 'utf8');
      const nextUnit = prevUnit.replace(/--override_ide_version=\d+\.\d+\.\d+/, `--override_ide_version=${targetVer}`);
      if (nextUnit !== prevUnit) {
        fs.writeFileSync(unitFile, nextUnit, 'utf8');
        await execText('systemctl', ['--user', 'daemon-reload'], { timeout: 10000 }).catch(() => {});
        appendLog(`已更新 systemd 服务版本参数为 ${targetVer}\n`);
      }
      try {
        const act = await execText('systemctl', ['--user', 'is-active', 'antigravity-ls.service'], { timeout: 5000 });
        if (String(act.stdout || '').trim() === 'active') {
          let curLs = null;
          try { curLs = await getLsInfo(); } catch { curLs = null; }
          const curPid = Number(curLs && curLs.pid) || 0;
          const curVer = normalizeSemver(curLs && curLs.version);
          if (curPid > 0 && curVer && compareSemver(targetVer, curVer) > 0) {
            appendLog(`检测到旧版运行实例 PID ${curPid} (v${curVer})，正在优雅停止以便常驻服务切入 v${targetVer}…\n`);
            const killFn = typeof opts.killPid === 'function'
              ? opts.killPid
              : (pid, sig) => process.kill(pid, sig);
            try { killFn(curPid, 'SIGTERM'); } catch { /* already exited */ }
            const deadline = nowFn() + 5000;
            while (nowFn() < deadline) {
              let alive = false;
              try { killFn(curPid, 0); alive = true; } catch { alive = false; }
              if (!alive) break;
              await new Promise(r => setTimeout(r, 200));
            }
          }
          appendLog('$ systemctl --user restart antigravity-ls.service\n');
          await execText('systemctl', ['--user', 'restart', 'antigravity-ls.service'], { timeout: 25000 });
          switchedService = true;
        }
      } catch { /* 若未启用该服务则不打扰 */ }
    }

    const cleaned = cleanupOldVersions({
      homedir,
      activeAppVersion: switchedService ? targetVer : (state.app.current || targetVer),
      latestInstalledAppVersion: targetVer,
    });
    if (cleaned.removed.length) {
      appendLog(`已自动清理 ${cleaned.removed.length} 个旧版本残留，释放 ${formatBytesMB(cleaned.freedBytes)}\n`);
    }

    upgrade.toVersion = targetVer;
    if (switchedService || state.app.mode !== 'ssh-remote') {
      state.app.current = targetVer;
      state.app.hasUpdate = false;
      if (switchedService) state.app.mode = 'local';
    }
    const cleanNote = cleaned.removed.length ? `；已清理旧版 ${formatBytesMB(cleaned.freedBytes)}` : '';
    const reuseNote = alreadyInstalledOpt ? '（复用本机已安装包，跳过下载）'
      : presyncedBin ? '（复用本机已同步包，0 流量秒升）' : '';
    upgrade.message = (!switchedService && state.app.mode === 'ssh-remote')
      ? `本机 Antigravity 安装包已更新至 v${targetVer}（当前运行 Windows SSH 实例，请同步更新桌面端并重连 SSH${cleanNote}）`
      : `Antigravity 服务已升级并切换至 v${targetVer}${reuseNote}${cleanNote}`;
    saveCache();
    log(upgrade.message);
  }

  function startUpgrade(target) {
    if (target !== 'cli' && target !== 'app') {
      return { ok: false, statusCode: 400, error: '无效的升级目标（仅支持 cli 或 app）' };
    }
    if (upgrade.state === 'upgrading') {
      return { ok: false, statusCode: 409, error: `正在升级 ${upgrade.target}，请稍候完成` };
    }
    upgrade = {
      state: 'upgrading',
      target,
      startedAt: nowFn(),
      finishedAt: 0,
      fromVersion: target === 'cli' ? state.cli.current : state.app.current,
      toVersion: target === 'cli' ? state.cli.latest : state.app.latest,
      message: target === 'cli' ? '准备升级 agy CLI…' : '准备升级 Antigravity 服务…',
      logs: '',
    };

    (async () => {
      try {
        if (target === 'cli') await executeCliUpgrade();
        else await executeAppUpgrade();
        upgrade.state = 'done';
        upgrade.finishedAt = nowFn();
      } catch (err) {
        upgrade.state = 'error';
        upgrade.finishedAt = nowFn();
        upgrade.message = `升级失败：${err && err.message ? err.message : String(err)}`;
        appendLog(`\n[ERROR] ${upgrade.message}\n`);
        log(`Antigravity(${target}) ${upgrade.message}`);
      }
    })();

    return { ok: true, statusCode: 202, snapshot: getStatusSnapshot() };
  }

  function startScheduler() {
    loadCache();
    if (bootTimer || pollTimer) return;
    const due = !state.checkedAt || (nowFn() - state.checkedAt >= intervalMs);
    bootTimer = setTimeout(() => {
      bootTimer = null;
      checkUpdates({ force: due }).catch(() => {});
    }, 15000);
    if (typeof bootTimer.unref === 'function') bootTimer.unref();

    pollTimer = setInterval(() => {
      checkUpdates({ force: true }).catch(() => {});
    }, intervalMs);
    if (typeof pollTimer.unref === 'function') pollTimer.unref();
  }

  function stopScheduler() {
    if (bootTimer) { clearTimeout(bootTimer); bootTimer = null; }
    if (pollTimer) { clearInterval(pollTimer); pollTimer = null; }
  }

  return {
    getStatusSnapshot,
    checkUpdates,
    startUpgrade,
    runCleanupOldVersions,
    startScheduler,
    stopScheduler,
  };
}

module.exports = {
  DEFAULT_INTERVAL_MS,
  parseSemver,
  normalizeSemver,
  compareSemver,
  detectCliPlatform,
  detectAppPlatformKey,
  parseAppLatestFromGettingStarted,
  parseLatestFromChangelog,
  findAgyCliBin,
  scanOldVersions,
  cleanupOldVersions,
  formatBytesMB,
  createAgyUpdater,
};
