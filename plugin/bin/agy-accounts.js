'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { spawn, execFile } = require('child_process');

const LOGIN_TTL_MS = 10 * 60 * 1000;
const LOGIN_URL_TIMEOUT_MS = 15 * 1000;
const LOGIN_COMPLETE_TIMEOUT_MS = 35 * 1000;
const AUTH_URL_RE = /https:\/\/accounts\.google\.com\/o\/oauth2\/auth\?[^\s"'<>]+/;

function safeEmailId(email) {
  const norm = String(email || '').trim().toLowerCase();
  if (!norm) return '';
  return norm.replace(/[^a-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 80);
}

function ensureDir0700(dir) {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  try { fs.chmodSync(dir, 0o700); } catch {}
}

function atomicWriteFile0600(filePath, content) {
  ensureDir0700(path.dirname(filePath));
  const tmp = `${filePath}.tmp.${process.pid}.${crypto.randomBytes(4).toString('hex')}`;
  try {
    fs.writeFileSync(tmp, content, { encoding: 'utf8', mode: 0o600 });
    try { fs.chmodSync(tmp, 0o600); } catch {}
    fs.renameSync(tmp, filePath);
  } catch (err) {
    try { fs.unlinkSync(tmp); } catch {}
    throw err;
  }
}

function parseOAuthTokenFile(filePath) {
  try {
    if (!filePath || !fs.existsSync(filePath)) return null;
    const raw = fs.readFileSync(filePath, 'utf8');
    const data = JSON.parse(raw);
    if (!data || typeof data !== 'object') return null;
    const email = String(data.id_token_email || '').trim().toLowerCase();
    const tok = data.token && typeof data.token === 'object' ? data.token : null;
    const hasRefresh = Boolean(tok && typeof tok.refresh_token === 'string' && tok.refresh_token.trim());
    if (!email || !hasRefresh) return null;
    const expiryMs = tok.expiry ? Date.parse(tok.expiry) : NaN;
    let mtimeMs = 0;
    try { mtimeMs = fs.statSync(filePath).mtimeMs || 0; } catch {}
    return {
      raw,
      data,
      email,
      authMethod: String(data.auth_method || 'consumer'),
      expiryMs: Number.isFinite(expiryMs) ? expiryMs : 0,
      mtimeMs,
    };
  } catch {
    return null;
  }
}

function isFresherSnapshot(candidate, existing) {
  if (!candidate) return false;
  if (!existing) return true;
  if (candidate.expiryMs > existing.expiryMs) return true;
  if (candidate.expiryMs === existing.expiryMs && candidate.mtimeMs > existing.mtimeMs) return true;
  return false;
}

function sanitizeOutputForError(text) {
  return String(text || '')
    .replace(/ya29\.[A-Za-z0-9._-]+/g, '[REDACTED]')
    .replace(/1\/\/[A-Za-z0-9._-]+/g, '[REDACTED]')
    .replace(/"(?:access_token|refresh_token|id_token)"\s*:\s*"[^"]*"/gi, '"[REDACTED]"')
    .trim();
}

function defaultExecFile(cmd, args, opts) {
  return new Promise((resolve) => {
    execFile(cmd, args, opts || {}, (err, stdout, stderr) => {
      resolve({
        ok: !err,
        code: err ? (typeof err.code === 'number' ? err.code : 1) : 0,
        error: err ? err.message : '',
        stdout: String(stdout || ''),
        stderr: String(stderr || ''),
      });
    });
  });
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

function createAgyAccountManager(opts = {}) {
  const platform = opts.platform || process.platform;
  const homeDir = opts.homeDir || os.homedir();
  const accountsDir = opts.accountsDir || path.join(homeDir, '.gemini', 'antigravity-accounts');
  const tokensDir = path.join(accountsDir, 'tokens');
  const indexFile = path.join(accountsDir, 'index.json');
  const cliTokenFile = opts.cliTokenFile || path.join(homeDir, '.gemini', 'antigravity-cli', 'antigravity-oauth-token');
  const lsTokenFile = opts.lsTokenFile || path.join(homeDir, '.gemini', 'jetski-standalone-oauth-token');
  const spawnImpl = opts.spawnImpl || spawn;
  const execFileImpl = opts.execFileImpl || defaultExecFile;
  const log = typeof opts.log === 'function' ? opts.log : () => {};

  const pendingLogins = new Map();
  let switchInFlight = null;

  function resolveAgyBin() {
    if (opts.agyBin) return opts.agyBin;
    if (process.env.AGY_BIN && fs.existsSync(process.env.AGY_BIN)) return process.env.AGY_BIN;
    const candidates = [
      path.join(homeDir, '.local', 'bin', 'agy'),
      '/usr/local/bin/agy',
      '/usr/bin/agy',
    ];
    for (const c of candidates) {
      try {
        if (fs.existsSync(c)) return c;
      } catch {}
    }
    return 'agy';
  }

  function isSupported() {
    if (platform === 'win32') {
      return {
        supported: false,
        reason: '当前主机使用 Windows 凭据管理器，暂仅支持 Linux 主机账号池一键切换',
      };
    }
    return { supported: true, reason: '' };
  }

  function tokenSnapshotPath(id) {
    return path.join(tokensDir, `${id}.json`);
  }

  function readIndex() {
    try {
      if (!fs.existsSync(indexFile)) return { version: 1, accounts: [] };
      const parsed = JSON.parse(fs.readFileSync(indexFile, 'utf8'));
      const list = Array.isArray(parsed && parsed.accounts) ? parsed.accounts : [];
      return {
        version: 1,
        accounts: list
          .filter((a) => a && typeof a === 'object' && a.id && a.email)
          .map((a) => ({
            id: String(a.id),
            email: String(a.email).trim().toLowerCase(),
            name: a.name ? String(a.name).trim() : '',
            label: a.label ? String(a.label).trim() : '',
            planName: a.planName ? String(a.planName).trim() : '',
            tierName: a.tierName ? String(a.tierName).trim() : '',
            addedAt: a.addedAt || new Date().toISOString(),
            updatedAt: a.updatedAt || new Date().toISOString(),
            lastUsedAt: a.lastUsedAt || null,
          })),
      };
    } catch {
      return { version: 1, accounts: [] };
    }
  }

  function writeIndex(idx) {
    const clean = {
      version: 1,
      accounts: (idx.accounts || []).map((a) => ({
        id: a.id,
        email: a.email,
        name: a.name || '',
        label: a.label || '',
        planName: a.planName || '',
        tierName: a.tierName || '',
        addedAt: a.addedAt || new Date().toISOString(),
        updatedAt: a.updatedAt || new Date().toISOString(),
        lastUsedAt: a.lastUsedAt || null,
      })),
    };
    atomicWriteFile0600(indexFile, JSON.stringify(clean, null, 2) + '\n');
  }

  function upsertSnapshot(parsedToken, metaPatch = {}) {
    if (!parsedToken || !parsedToken.email) return null;
    const id = safeEmailId(parsedToken.email);
    if (!id) return null;
    const snapPath = tokenSnapshotPath(id);
    const existingSnap = parseOAuthTokenFile(snapPath);
    if (metaPatch.forceOverwriteToken || isFresherSnapshot(parsedToken, existingSnap)) {
      atomicWriteFile0600(snapPath, JSON.stringify(parsedToken.data, null, 2) + '\n');
    }
    const idx = readIndex();
    const nowIso = new Date().toISOString();
    let entry = idx.accounts.find((a) => a.id === id || a.email === parsedToken.email);
    if (!entry) {
      entry = {
        id,
        email: parsedToken.email,
        name: '',
        label: '',
        planName: '',
        tierName: '',
        addedAt: nowIso,
        updatedAt: nowIso,
        lastUsedAt: metaPatch.markUsed ? nowIso : null,
      };
      idx.accounts.push(entry);
    } else {
      entry.updatedAt = nowIso;
      if (metaPatch.markUsed) entry.lastUsedAt = nowIso;
    }
    if (typeof metaPatch.label === 'string' && metaPatch.label.trim()) {
      entry.label = metaPatch.label.trim().slice(0, 60);
    }
    if (typeof metaPatch.name === 'string' && metaPatch.name.trim()) {
      entry.name = metaPatch.name.trim().slice(0, 80);
    }
    if (typeof metaPatch.planName === 'string' && metaPatch.planName.trim()) {
      entry.planName = metaPatch.planName.trim().slice(0, 60);
    }
    if (typeof metaPatch.tierName === 'string' && metaPatch.tierName.trim()) {
      entry.tierName = metaPatch.tierName.trim().slice(0, 60);
    }
    writeIndex(idx);
    return entry;
  }

  function snapshotLiveTokens() {
    const cliTok = parseOAuthTokenFile(cliTokenFile);
    const lsTok = parseOAuthTokenFile(lsTokenFile);
    if (cliTok) upsertSnapshot(cliTok, { markUsed: true });
    if (lsTok) upsertSnapshot(lsTok, { markUsed: true });
    return { cliTok, lsTok };
  }

  function syncAccountMeta({ email, name, planName, tierName } = {}) {
    if (!isSupported().supported) return false;
    const normEmail = String(email || '').trim().toLowerCase();
    if (!normEmail) return false;
    const idx = readIndex();
    const entry = idx.accounts.find((a) => a.email === normEmail || a.id === safeEmailId(normEmail));
    if (!entry) return false;
    let changed = false;
    if (name && String(name).trim() && entry.name !== String(name).trim()) {
      entry.name = String(name).trim().slice(0, 80);
      changed = true;
    }
    if (planName && String(planName).trim() && entry.planName !== String(planName).trim()) {
      entry.planName = String(planName).trim().slice(0, 60);
      changed = true;
    }
    if (tierName && String(tierName).trim() && entry.tierName !== String(tierName).trim()) {
      entry.tierName = String(tierName).trim().slice(0, 60);
      changed = true;
    }
    if (changed) {
      entry.updatedAt = new Date().toISOString();
      writeIndex(idx);
    }
    return changed;
  }

  async function detectLanguageServerProcesses() {
    if (typeof opts.detectLsProcessesImpl === 'function') {
      return opts.detectLsProcessesImpl();
    }
    const r = await execFileImpl('ps', ['-eo', 'pid=,args='], { timeout: 5000, maxBuffer: 2 * 1024 * 1024 });
    if (!r.ok || !r.stdout) return [];
    const out = [];
    for (const raw of r.stdout.split(/\r?\n/)) {
      const line = raw.trim();
      if (!line) continue;
      const m = /^(\d+)\s+(.*)$/.exec(line);
      if (!m) continue;
      const pid = Number(m[1]);
      const cmd = m[2];
      if (!Number.isFinite(pid) || pid === process.pid) continue;
      if (!/(?:^|\/)language_server(?:\s|$)/.test(cmd)) continue;
      if (/agy-bridge|antigravity-ls-start/.test(cmd)) continue;
      const isDesktopHub = cmd.includes('--enable_sidecars') && !cmd.includes('--headless=true');
      out.push({ pid, cmd, isDesktopHub });
    }
    return out;
  }

  function isPidAlive(pid) {
    if (!pid || pid <= 0) return false;
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  }

  async function restartLanguageServer() {
    if (typeof opts.restartLsImpl === 'function') {
      return opts.restartLsImpl();
    }
    const procs = await detectLanguageServerProcesses();
    const hadDesktopHubLs = procs.some((p) => p.isDesktopHub);
    for (const p of procs) {
      try { process.kill(p.pid, 'SIGTERM'); } catch {}
    }
    if (procs.length > 0) {
      const deadline = Date.now() + 4000;
      while (Date.now() < deadline) {
        if (procs.every((p) => !isPidAlive(p.pid))) break;
        await sleep(200);
      }
      for (const p of procs) {
        if (isPidAlive(p.pid)) {
          try { process.kill(p.pid, 'SIGKILL'); } catch {}
        }
      }
    }
    const sysRes = await execFileImpl('systemctl', ['--user', 'restart', 'antigravity-ls.service'], { timeout: 10000 });
    return {
      restarted: true,
      killedPids: procs.map((p) => p.pid),
      hadDesktopHubLs,
      systemdRestarted: sysRes.ok,
      systemdError: sysRes.ok ? '' : (sysRes.stderr || sysRes.error || '').trim(),
    };
  }

  async function verifyCliLoginEmail() {
    if (typeof opts.verifyCliImpl === 'function') {
      return opts.verifyCliImpl();
    }
    const agyBin = resolveAgyBin();
    const r = await execFileImpl(agyBin, ['login', '--status'], { timeout: 6000 });
    const text = `${r.stdout}\n${r.stderr}`;
    const m = /Signed in as\s+([^\s(]+)/i.exec(text);
    return {
      ok: r.ok && Boolean(m),
      email: m ? m[1].trim().toLowerCase() : '',
      raw: sanitizeOutputForError(text).slice(0, 160),
    };
  }

  async function listAccounts({ currentLsEmail = '', currentLsPlan = null } = {}) {
    const sup = isSupported();
    if (!sup.supported) {
      return {
        ok: true,
        supported: false,
        reason: sup.reason,
        activeAccountId: null,
        activeCliEmail: null,
        activeLsEmail: null,
        desktopHubActive: false,
        accounts: [],
      };
    }

    const { cliTok, lsTok } = snapshotLiveTokens();
    if (currentLsEmail && currentLsPlan) {
      syncAccountMeta({
        email: currentLsEmail,
        planName: currentLsPlan.planName || '',
        tierName: currentLsPlan.tierName || '',
      });
    }

    const idx = readIndex();
    const activeCliEmail = cliTok ? cliTok.email : null;
    const activeLsEmail = (currentLsEmail ? String(currentLsEmail).trim().toLowerCase() : '') || (lsTok ? lsTok.email : null);
    const procs = await detectLanguageServerProcesses();
    const desktopHubActive = procs.some((p) => p.isDesktopHub);

    const accounts = idx.accounts
      .filter((a) => fs.existsSync(tokenSnapshotPath(a.id)))
      .map((a) => {
        const isActiveCli = Boolean(activeCliEmail && a.email === activeCliEmail);
        const isActiveLs = Boolean(activeLsEmail && a.email === activeLsEmail);
        return {
          id: a.id,
          email: a.email,
          name: a.name || '',
          label: a.label || '',
          planName: a.planName || '',
          tierName: a.tierName || '',
          isActiveCli,
          isActiveLs,
          isActive: isActiveCli && isActiveLs ? true : (isActiveLs || isActiveCli),
          addedAt: a.addedAt,
          updatedAt: a.updatedAt,
          lastUsedAt: a.lastUsedAt,
        };
      })
      .sort((a, b) => {
        if (a.isActive !== b.isActive) return a.isActive ? -1 : 1;
        return String(a.email).localeCompare(String(b.email));
      });

    const primaryActive = accounts.find((a) => a.isActiveLs && a.isActiveCli)
      || accounts.find((a) => a.isActiveLs)
      || accounts.find((a) => a.isActiveCli)
      || null;

    return {
      ok: true,
      supported: true,
      activeAccountId: primaryActive ? primaryActive.id : null,
      activeCliEmail,
      activeLsEmail,
      desktopHubActive,
      accounts,
    };
  }

  async function switchAccount({
    accountId,
    syncCli = true,
    syncLs = true,
    restartLs = true,
    onLsRestarted = null,
  } = {}) {
    const sup = isSupported();
    if (!sup.supported) {
      const err = new Error(sup.reason);
      err.status = 400;
      err.code = 'unsupported_platform';
      throw err;
    }
    const targetId = String(accountId || '').trim();
    if (!targetId) {
      const err = new Error('缺少目标账号 accountId');
      err.status = 400;
      err.code = 'missing_account_id';
      throw err;
    }
    if (switchInFlight) {
      const err = new Error('已有账号切换任务正在执行，请稍候完成');
      err.status = 409;
      err.code = 'switch_in_progress';
      throw err;
    }

    switchInFlight = (async () => {
      snapshotLiveTokens();

      const idx = readIndex();
      const targetMeta = idx.accounts.find((a) => a.id === targetId || a.email === targetId.toLowerCase());
      const resolvedId = targetMeta ? targetMeta.id : safeEmailId(targetId);
      const snap = parseOAuthTokenFile(tokenSnapshotPath(resolvedId));
      if (!snap) {
        const err = new Error(`账号不存在或凭据快照已损坏：${targetId}`);
        err.status = 404;
        err.code = 'account_not_found';
        throw err;
      }

      const payloadStr = JSON.stringify(snap.data, null, 2) + '\n';
      if (syncCli) {
        atomicWriteFile0600(cliTokenFile, payloadStr);
      }
      if (syncLs) {
        atomicWriteFile0600(lsTokenFile, payloadStr);
      }

      upsertSnapshot(snap, { markUsed: true });

      let lsInfo = { restarted: false, hadDesktopHubLs: false, systemdRestarted: false, systemdError: '' };
      let lsVerified = false;
      let lsQuota = null;
      let warning = '';

      if (syncLs && restartLs) {
        lsInfo = await restartLanguageServer();
        if (typeof onLsRestarted === 'function') {
          const after = await onLsRestarted({ targetEmail: snap.email });
          if (after && typeof after === 'object') {
            lsVerified = Boolean(after.lsVerified);
            lsQuota = after.quota || null;
            if (after.warning) warning = after.warning;
          }
        }
        if (lsInfo.hadDesktopHubLs) {
          const hubHint = '检测到此前由桌面 SSH 窗口接管 language_server，已重启并切换账号；如桌面仍打开该远程窗口，请刷新/重连窗口以免旧会话态覆盖。';
          warning = warning ? `${warning} ${hubHint}` : hubHint;
        }
      }

      let cliVerified = false;
      if (syncCli) {
        const cliCheck = await verifyCliLoginEmail();
        cliVerified = Boolean(cliCheck.ok && cliCheck.email === snap.email);
      }

      const listAfter = await listAccounts({
        currentLsEmail: (lsQuota && lsQuota.account && lsQuota.account.email) || snap.email,
        currentLsPlan: (lsQuota && lsQuota.plan) || null,
      });

      const activeEntry = listAfter.accounts.find((a) => a.id === resolvedId) || null;
      log(`已切换账号至 ${snap.email} (cli=${syncCli ? cliVerified : 'skip'}, ls=${syncLs ? lsVerified : 'skip'})`);

      return {
        ok: true,
        switched: true,
        account: activeEntry,
        accounts: listAfter.accounts,
        activeAccountId: listAfter.activeAccountId,
        activeCliEmail: listAfter.activeCliEmail,
        activeLsEmail: listAfter.activeLsEmail,
        cliVerified,
        lsRestarted: lsInfo.restarted,
        lsVerified,
        hadDesktopHubLs: lsInfo.hadDesktopHubLs,
        warning,
        quota: lsQuota,
      };
    })();

    try {
      return await switchInFlight;
    } finally {
      switchInFlight = null;
    }
  }

  function cleanupLoginSession(loginId) {
    const sess = pendingLogins.get(loginId);
    if (!sess) return false;
    pendingLogins.delete(loginId);
    if (sess.timer) clearTimeout(sess.timer);
    if (sess.child && !sess.child.killed) {
      try { sess.child.kill('SIGTERM'); } catch {}
    }
    if (sess.tmpHome) {
      try { fs.rmSync(sess.tmpHome, { recursive: true, force: true }); } catch {}
    }
    return true;
  }

  async function startLogin({ label = '' } = {}) {
    const sup = isSupported();
    if (!sup.supported) {
      const err = new Error(sup.reason);
      err.status = 400;
      err.code = 'unsupported_platform';
      throw err;
    }
    for (const [id, sess] of pendingLogins.entries()) {
      if (Date.now() > sess.expiresAtMs) cleanupLoginSession(id);
    }
    if (pendingLogins.size >= 3) {
      const oldestKey = pendingLogins.keys().next().value;
      if (oldestKey) cleanupLoginSession(oldestKey);
    }

    const agyBin = resolveAgyBin();
    const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-login-'));
    try { fs.chmodSync(tmpHome, 0o700); } catch {}
    const loginId = crypto.randomBytes(12).toString('hex');
    const expiresAtMs = Date.now() + LOGIN_TTL_MS;

    const childEnv = {
      ...process.env,
      HOME: tmpHome,
      XDG_CONFIG_HOME: path.join(tmpHome, '.config'),
      NO_COLOR: '1',
    };

    const child = spawnImpl(agyBin, ['login', '--no-browser'], {
      env: childEnv,
      stdio: ['pipe', 'pipe', 'pipe'],
    });

    const sess = {
      loginId,
      label: String(label || '').trim().slice(0, 60),
      tmpHome,
      child,
      output: '',
      authUrl: '',
      exited: false,
      exitCode: null,
      expiresAtMs,
      timer: setTimeout(() => cleanupLoginSession(loginId), LOGIN_TTL_MS),
    };
    if (sess.timer && typeof sess.timer.unref === 'function') sess.timer.unref();
    pendingLogins.set(loginId, sess);

    try {
      const authUrl = await new Promise((resolve, reject) => {
        let settled = false;
        const done = (err, val) => {
          if (settled) return;
          settled = true;
          clearTimeout(t);
          if (err) reject(err);
          else resolve(val);
        };
        const t = setTimeout(() => {
          done(new Error('等待 agy login 生成 Google 授权链接超时'));
        }, LOGIN_URL_TIMEOUT_MS);

        const onChunk = (chunk) => {
          sess.output += chunk.toString('utf8');
          const m = AUTH_URL_RE.exec(sess.output);
          if (m) {
            sess.authUrl = m[0];
            done(null, m[0]);
          }
        };
        child.stdout.on('data', onChunk);
        child.stderr.on('data', onChunk);
        child.on('error', (err) => {
          sess.exited = true;
          done(new Error(`启动 agy login 失败：${err.message}`));
        });
        child.on('exit', (code) => {
          sess.exited = true;
          sess.exitCode = code;
          if (!settled) {
            const detail = sanitizeOutputForError(sess.output).slice(0, 200);
            done(new Error(`agy login 提前退出 (code=${code})${detail ? `：${detail}` : ''}`));
          }
        });
      });

      return {
        ok: true,
        loginId,
        authUrl,
        expiresAt: new Date(expiresAtMs).toISOString(),
      };
    } catch (err) {
      cleanupLoginSession(loginId);
      err.status = 502;
      err.code = 'login_start_failed';
      throw err;
    }
  }

  async function completeLogin({
    loginId,
    code,
    label = '',
    switchNow = true,
    onLsRestarted = null,
  } = {}) {
    const sup = isSupported();
    if (!sup.supported) {
      const err = new Error(sup.reason);
      err.status = 400;
      err.code = 'unsupported_platform';
      throw err;
    }
    const id = String(loginId || '').trim();
    const trimmedCode = String(code || '').trim();
    if (!id || !trimmedCode) {
      const err = new Error('请填写授权码或完整回调 URL');
      err.status = 400;
      err.code = 'invalid_login_input';
      throw err;
    }
    const sess = pendingLogins.get(id);
    if (!sess) {
      const err = new Error('登录会话不存在或已过期，请重新生成授权链接');
      err.status = 404;
      err.code = 'login_session_not_found';
      throw err;
    }
    if (sess.exited) {
      cleanupLoginSession(id);
      const err = new Error('登录进程已提前结束，请重新生成授权链接');
      err.status = 410;
      err.code = 'login_session_expired';
      throw err;
    }

    let exitCode = null;
    try {
      exitCode = await new Promise((resolve, reject) => {
        let settled = false;
        const done = (err, val) => {
          if (settled) return;
          settled = true;
          clearTimeout(t);
          if (err) reject(err);
          else resolve(val);
        };
        const t = setTimeout(() => {
          done(new Error('校验授权码超时，请检查本机到 Google OAuth 的网络连通性后重试'));
        }, LOGIN_COMPLETE_TIMEOUT_MS);

        sess.child.once('exit', (c) => {
          sess.exited = true;
          sess.exitCode = c;
          done(null, c);
        });
        sess.child.once('error', (err) => done(err));
        try {
          sess.child.stdin.write(`${trimmedCode}\n`);
          sess.child.stdin.end();
        } catch (err) {
          done(new Error(`写入授权码失败：${err.message}`));
        }
      });

      if (exitCode !== 0) {
        const detail = sanitizeOutputForError(sess.output).split(/\r?\n/).slice(-4).join(' ').slice(0, 240);
        const err = new Error(`Google 授权失败${detail ? `：${detail}` : ''}`);
        err.status = 400;
        err.code = 'login_exchange_failed';
        throw err;
      }

      const stagedTokPath = path.join(sess.tmpHome, '.gemini', 'antigravity-cli', 'antigravity-oauth-token');
      const parsed = parseOAuthTokenFile(stagedTokPath);
      if (!parsed) {
        const err = new Error('授权完成但未生成有效 OAuth 凭据文件');
        err.status = 502;
        err.code = 'login_token_missing';
        throw err;
      }

      const effectiveLabel = String(label || sess.label || '').trim();
      const saved = upsertSnapshot(parsed, {
        label: effectiveLabel,
        forceOverwriteToken: true,
      });
      cleanupLoginSession(id);

      if (switchNow && saved) {
        const sw = await switchAccount({
          accountId: saved.id,
          syncCli: true,
          syncLs: true,
          restartLs: true,
          onLsRestarted,
        });
        return {
          ...sw,
          added: true,
        };
      }

      const listAfter = await listAccounts();
      return {
        ok: true,
        added: true,
        switched: false,
        account: listAfter.accounts.find((a) => a.id === saved.id) || saved,
        accounts: listAfter.accounts,
        activeAccountId: listAfter.activeAccountId,
        activeCliEmail: listAfter.activeCliEmail,
        activeLsEmail: listAfter.activeLsEmail,
      };
    } catch (err) {
      cleanupLoginSession(id);
      throw err;
    }
  }

  function cancelLogin({ loginId } = {}) {
    const id = String(loginId || '').trim();
    const cancelled = id ? cleanupLoginSession(id) : false;
    return { ok: true, cancelled };
  }

  async function updateAccountMeta({ accountId, label = '' } = {}) {
    const sup = isSupported();
    if (!sup.supported) {
      const err = new Error(sup.reason);
      err.status = 400;
      err.code = 'unsupported_platform';
      throw err;
    }
    const id = String(accountId || '').trim();
    const idx = readIndex();
    const entry = idx.accounts.find((a) => a.id === id || a.email === id.toLowerCase());
    if (!entry) {
      const err = new Error('未找到指定账号');
      err.status = 404;
      err.code = 'account_not_found';
      throw err;
    }
    entry.label = String(label || '').trim().slice(0, 60);
    entry.updatedAt = new Date().toISOString();
    writeIndex(idx);
    const listAfter = await listAccounts();
    return {
      ok: true,
      account: listAfter.accounts.find((a) => a.id === entry.id) || entry,
      accounts: listAfter.accounts,
    };
  }

  async function deleteAccount({ accountId } = {}) {
    const sup = isSupported();
    if (!sup.supported) {
      const err = new Error(sup.reason);
      err.status = 400;
      err.code = 'unsupported_platform';
      throw err;
    }
    const id = String(accountId || '').trim();
    const before = await listAccounts();
    const target = before.accounts.find((a) => a.id === id || a.email === id.toLowerCase());
    if (!target) {
      const err = new Error('未找到指定账号');
      err.status = 404;
      err.code = 'account_not_found';
      throw err;
    }
    if (target.isActiveCli || target.isActiveLs) {
      const err = new Error('不能删除当前正在使用的账号，请先切换到其他账号后再移除');
      err.status = 409;
      err.code = 'cannot_delete_active_account';
      throw err;
    }
    const idx = readIndex();
    idx.accounts = idx.accounts.filter((a) => a.id !== target.id);
    writeIndex(idx);
    try { fs.unlinkSync(tokenSnapshotPath(target.id)); } catch {}
    const listAfter = await listAccounts();
    return {
      ok: true,
      deleted: true,
      deletedId: target.id,
      accounts: listAfter.accounts,
    };
  }

  return {
    isSupported,
    listAccounts,
    syncAccountMeta,
    switchAccount,
    startLogin,
    completeLogin,
    cancelLogin,
    updateAccountMeta,
    deleteAccount,
    resolveAgyBin,
    _cleanupAllLogins() {
      for (const id of [...pendingLogins.keys()]) cleanupLoginSession(id);
    },
  };
}

module.exports = {
  createAgyAccountManager,
  safeEmailId,
  parseOAuthTokenFile,
};
