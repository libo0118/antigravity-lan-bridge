'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const http = require('node:http');

const {
  hubFiles,
  readHubDaemon,
  probeCsrfPort,
  lsRpcOnce,
  getLS,
  resetLsCacheForTest,
} = require('../agy-bridge');

function makeTempDaemonDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-ls-discovery-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function writeDaemonFile(dir, name, payload, mtimeSec, leaseMtimeSec) {
  const f = path.join(dir, name);
  fs.writeFileSync(f, JSON.stringify(payload), 'utf8');
  if (typeof mtimeSec === 'number') {
    fs.utimesSync(f, mtimeSec, mtimeSec);
  }
  if (typeof leaseMtimeSec === 'number') {
    const lf = f + '.lease';
    fs.writeFileSync(lf, `host ${payload.pid || 1} 1 v1\n`, 'utf8');
    fs.utimesSync(lf, leaseMtimeSec, leaseMtimeSec);
  }
  return f;
}

test('hubFiles 与 readHubDaemon 优先选择 .lease 心跳更新的活跃 SSH 实例', t => {
  const dir = makeTempDaemonDir(t);
  const base = Math.floor(Date.now() / 1000) - 3600;
  // 无租约的常驻实例 json 更新时间较新（base + 200），但 SSH 实例有最新 .lease 心跳（base + 500）
  writeDaemonFile(dir, 'ls_e3b0c44298fc1c14.json', { pid: 1001, httpsPort: 42365, csrfToken: 'tok-a', lsVersion: '2.37.0' }, base + 200);
  writeDaemonFile(dir, 'ls_14b5b8b4e06bc747.json', { pid: 2002, httpsPort: 42681, csrfToken: 'tok-b', lsVersion: '2.37.0' }, base + 100, base + 500);

  const ordered = hubFiles(dir).map(f => path.basename(f));
  assert.deepEqual(ordered, ['ls_14b5b8b4e06bc747.json', 'ls_e3b0c44298fc1c14.json']);

  const alive = new Set([1001, 2002]);
  const picked = readHubDaemon({ daemonDir: dir, isPidAlive: pid => alive.has(pid) });
  assert.equal(picked.pid, 2002);
  assert.equal(picked.port, 42681);
  assert.equal(picked.csrfToken, 'tok-b');

  // 若 SSH 实例进程退出，应自动回退到存活的常驻实例
  alive.delete(2002);
  const fallback = readHubDaemon({ daemonDir: dir, isPidAlive: pid => alive.has(pid) });
  assert.equal(fallback.pid, 1001);
  assert.equal(fallback.port, 42365);
});

test('getLS 在刷新窗口后检测到更新的健康 LS 自动热切换，失败探活时保持原连接', async t => {
  resetLsCacheForTest();
  t.after(() => resetLsCacheForTest());

  const dir = makeTempDaemonDir(t);
  const base = Math.floor(Date.now() / 1000) - 1000;
  writeDaemonFile(dir, 'ls_e3b0c44298fc1c14.json', { pid: 1001, httpsPort: 42365, csrfToken: 'tok-a', lsVersion: '2.37.0' }, base + 10);

  let now = 10_000;
  const alive = new Set([1001, 2002]);
  const healthyPorts = new Set([42365]);
  let probeCalls = 0;

  const cfg = {
    languageServer: {},
    _skipPersistLS: true,
    _skipProcessScan: true,
    _lsRefreshMs: 5000,
    _now: () => now,
    _daemonOpts: { daemonDir: dir, isPidAlive: pid => alive.has(pid) },
    _probeCsrfPort: async (port) => {
      probeCalls += 1;
      return healthyPorts.has(port);
    },
  };

  // 1) 首次发现实例 A
  const ls1 = await getLS(cfg);
  assert.equal(ls1.ok, true);
  assert.equal(ls1.httpsPort, 42365);
  assert.equal(ls1.pid, 1001);

  // 2) 新 SSH 实例 B 写入 daemon/，但尚在 5s 节流窗口内，保持原缓存且不重复探活
  writeDaemonFile(dir, 'ls_14b5b8b4e06bc747.json', { pid: 2002, httpsPort: 42681, csrfToken: 'tok-b', lsVersion: '2.37.0' }, base + 20, base + 30);
  const beforeProbe = probeCalls;
  now += 2000;
  const ls2 = await getLS(cfg);
  assert.equal(ls2.httpsPort, 42365);
  assert.equal(probeCalls, beforeProbe);

  // 3) 超过 5s 后触发检测，但实例 B 尚未就绪（探活失败）→ 保持实例 A，不误切
  now += 4000;
  const ls3 = await getLS(cfg);
  assert.equal(ls3.httpsPort, 42365);
  assert.equal(probeCalls, beforeProbe + 1);

  // 4) 实例 B 探活通过 → 自动热切换到 42681
  healthyPorts.add(42681);
  now += 6000;
  const ls4 = await getLS(cfg);
  assert.equal(ls4.httpsPort, 42681);
  assert.equal(ls4.csrfToken, 'tok-b');
  assert.equal(ls4.pid, 2002);

  // 5) 若实例 B 进程随后退出 → 下一次检测立即回退到存活实例 A
  alive.delete(2002);
  now += 6000;
  const ls5 = await getLS(cfg);
  assert.equal(ls5.ok, true);
  assert.equal(ls5.httpsPort, 42365);
  assert.equal(ls5.pid, 1001);
});

test('v2.42+ 纯 HTTP 语言服务（httpsPort=0, httpPort>0）自动发现、探活与 lsRpcOnce 真实调用', async t => {
  resetLsCacheForTest();
  t.after(() => resetLsCacheForTest());

  const dir = makeTempDaemonDir(t);
  let lastCsrf = '';
  const mockLs = http.createServer((req, res) => {
    lastCsrf = req.headers['x-codeium-csrf-token'] || '';
    if (req.url === '/exa.language_server_pb.LanguageServerService/GetStatus') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end('{}');
      return;
    }
    if (req.url === '/exa.language_server_pb.LanguageServerService/GetAllCascadeTrajectories') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ trajectorySummaries: { 't-242': { summary: 'v2.42 ok' } } }));
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise(resolve => mockLs.listen(0, '127.0.0.1', resolve));
  const httpPort = mockLs.address().port;
  t.after(() => {
    mockLs.closeAllConnections?.();
    return new Promise(resolve => mockLs.close(resolve));
  });

  const base = Math.floor(Date.now() / 1000) - 60;
  writeDaemonFile(
    dir,
    'ls_14b5b8b4e06bc747.json',
    { pid: process.pid, httpsPort: 0, httpPort, lspPort: 0, lsVersion: '2.42.0', csrfToken: 'tok-242' },
    base + 10,
    base + 20
  );

  const picked = readHubDaemon({ daemonDir: dir, isPidAlive: pid => pid === process.pid });
  assert.equal(picked.protocol, 'http');
  assert.equal(picked.port, httpPort);
  assert.equal(picked.httpsPort, 0);
  assert.equal(picked.httpPort, httpPort);
  assert.equal(picked.version, '2.42.0');

  assert.equal(await probeCsrfPort(httpPort, 'tok-242', 'http'), true);

  const cfg = {
    languageServer: {},
    _skipPersistLS: true,
    _skipProcessScan: true,
    _daemonOpts: { daemonDir: dir, isPidAlive: pid => pid === process.pid },
  };
  const ls = await getLS(cfg);
  assert.equal(ls.ok, true);
  assert.equal(ls.protocol, 'http');
  assert.equal(ls.rpcPort, httpPort);
  assert.equal(ls.httpsPort, 0);
  assert.equal(ls.httpPort, httpPort);
  assert.equal(ls.version, '2.42.0');

  const out = await lsRpcOnce(ls, 'GetAllCascadeTrajectories', {});
  assert.equal(lastCsrf, 'tok-242');
  assert.equal(out.trajectorySummaries['t-242'].summary, 'v2.42 ok');
});
