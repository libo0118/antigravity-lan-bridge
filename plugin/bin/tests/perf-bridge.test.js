'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const zlib = require('node:zlib');
const { EventEmitter } = require('node:events');

// 在加载 agy-bridge 前将 DATA 与 PROJECTS 指向隔离临时目录，避免污染真实数据
const TMP_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-perf-bridge-'));
const TMP_DATA = path.join(TMP_ROOT, 'data');
const TMP_PROJECTS = path.join(TMP_ROOT, 'projects');
const TMP_WORK = path.join(TMP_ROOT, 'work');
fs.mkdirSync(TMP_DATA, { recursive: true });
fs.mkdirSync(TMP_PROJECTS, { recursive: true });
fs.mkdirSync(TMP_WORK, { recursive: true });
process.env.AGY_BRIDGE_DATA = TMP_DATA;
process.env.AGY_PROJECTS_DIR = TMP_PROJECTS;

const bridge = require('../agy-bridge.js');
const {
  photoAttachment,
  serveFileRef,
  fileStore,
  rememberFile,
  flushFilesStoreAsync,
  flushFilesStoreSync,
  resetFilesStoreForTest,
  loadSessions,
  saveSessions,
  touchSessionLastSeen,
  flushSessionsAsync,
  resetSessionsCacheForTest,
  readProjects,
  invalidateProjectsCache,
  modelTable,
  invalidateModelTableCache,
  send,
  handleV2Route,
  v2Engine,
  createWsV2Tracker,
  buildWsV2Frame,
  nextWsV2LoadEarlierWindow,
  WS_MAX_WINDOW_STEPS,
} = bridge;

test.after(() => {
  try { resetFilesStoreForTest(); } catch {}
  try { resetSessionsCacheForTest(); } catch {}
  try { fs.rmSync(TMP_ROOT, { recursive: true, force: true }); } catch {}
});

// 构造合法 PNG 头部 + 指定大小填充的 Base64
function makePngBase64(targetBytes) {
  const pngSig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d]);
  const buf = Buffer.alloc(Math.max(pngSig.length, targetBytes), 0x41);
  pngSig.copy(buf, 0);
  return buf.toString('base64');
}

function createMockRes(reqHeaders = {}, method = 'GET') {
  const state = { status: 0, headers: {}, chunks: [], ended: false };
  const res = new EventEmitter();
  res.req = { method, headers: reqHeaders };
  res.writeHead = (code, hdrs = {}) => {
    state.status = code;
    state.headers = {};
    for (const [k, v] of Object.entries(hdrs)) state.headers[k.toLowerCase()] = v;
  };
  res.write = chunk => {
    if (chunk != null) state.chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)));
    return true;
  };
  res.end = chunk => {
    if (chunk != null) state.chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)));
    state.ended = true;
    res.writableEnded = true;
    res.emit('finish');
  };
  res.destroy = () => { res.destroyed = true; };
  return {
    res,
    state,
    bodyBuffer: () => Buffer.concat(state.chunks),
    bodyText: () => Buffer.concat(state.chunks).toString('utf8'),
  };
}

test('photoAttachment: 消灭双份 Base64 且 >4KB 统一落盘走文件 URL', () => {
  // 1) 有 threadId 且 > 4KB（10KB）→ 落盘走 /api/sessions/:tid/files/:h，零 Base64 内联
  const bigB64 = makePngBase64(10 * 1024);
  const attBig = photoAttachment(bigB64, 'image/png', 'big.png', null, null, 'thr-img-1');
  assert.ok(attBig);
  assert.match(attBig.fullUrl, /^\/api\/sessions\/thr-img-1\/files\/[0-9a-f]{64}$/);
  assert.equal(attBig.thumbUrl, attBig.fullUrl);
  assert.equal(attBig.downloadUrl, attBig.fullUrl);
  assert.equal(/^data:/i.test(attBig.fullUrl), false);
  assert.equal(/^data:/i.test(attBig.thumbUrl), false);

  // 2) 有 threadId 且 <= 4KB（1KB），无独立 thumbB64 → 仅保留 fullUrl，不复制双份到 thumbUrl/url
  const tinyB64 = makePngBase64(1024);
  const attTiny = photoAttachment(tinyB64, 'image/png', 'tiny.png', null, null, 'thr-img-1');
  assert.ok(attTiny);
  assert.match(attTiny.fullUrl, /^data:image\/png;base64,/);
  assert.equal(attTiny.thumbUrl, '');
  assert.equal(attTiny.url, undefined);

  // 3) 无 threadId 且 10KB，无独立 thumbB64 → 仍不复制双份 Base64
  const attNoTid = photoAttachment(bigB64, 'image/png', 'notid.png', null, null, '');
  assert.ok(attNoTid);
  assert.match(attNoTid.fullUrl, /^data:image\/png;base64,/);
  assert.equal(attNoTid.thumbUrl, '');
  assert.equal(attNoTid.url, undefined);

  // 4) 仅传 thumbB64（无 fullB64 且无 threadId）→ 提升为 fullUrl 且清空 thumbUrl 避免双份
  const attOnlyThumb = photoAttachment(null, 'image/png', 'thumb.png', null, tinyB64, '');
  assert.ok(attOnlyThumb);
  assert.match(attOnlyThumb.fullUrl, /^data:image\/png;base64,/);
  assert.equal(attOnlyThumb.thumbUrl, '');
  assert.equal(attOnlyThumb.url, undefined);

  // 5) 大 fullB64 + 独立小 thumbB64 + threadId → fullUrl 走文件 URL，thumbUrl 保留独立小图
  const attBoth = photoAttachment(bigB64, 'image/png', 'both.png', null, tinyB64, 'thr-img-2');
  assert.ok(attBoth);
  assert.match(attBoth.fullUrl, /^\/api\/sessions\/thr-img-2\/files\/[0-9a-f]{64}$/);
  assert.match(attBoth.thumbUrl, /^data:image\/png;base64,/);
  assert.equal(attBoth.url, attBoth.fullUrl);
});

test('serveFileRef: 返回 immutable 缓存头 + ETag，且 If-None-Match 命中 304（Range 不误判）', async () => {
  const sampleFile = path.join(TMP_WORK, 'sample-photo.png');
  const content = Buffer.from(makePngBase64(256), 'base64');
  fs.writeFileSync(sampleFile, content);
  const hash = rememberFile(sampleFile);
  const cfg = { _dataDir: TMP_DATA, security: { allowedRoots: [TMP_WORK] } };

  // 首次 GET → 200 + immutable + ETag
  const m1 = createMockRes({}, 'GET');
  await new Promise((resolve, reject) => {
    m1.res.once('finish', resolve);
    serveFileRef(m1.res, cfg, '_', hash).catch(reject);
  });
  assert.equal(m1.state.status, 200);
  assert.equal(m1.state.headers['cache-control'], 'private, max-age=86400, immutable');
  assert.ok(m1.state.headers.etag);
  assert.equal(m1.state.headers['x-content-type-options'], 'nosniff');
  assert.deepEqual(m1.bodyBuffer(), content);

  // 二次带 If-None-Match（强/弱形式均应命中）→ 304 无正文
  const m2 = createMockRes({ 'if-none-match': `W/${m1.state.headers.etag}` }, 'GET');
  await serveFileRef(m2.res, cfg, '_', hash);
  assert.equal(m2.state.status, 304);
  assert.equal(m2.state.headers['cache-control'], 'private, max-age=86400, immutable');
  assert.equal(m2.state.headers.etag, m1.state.headers.etag);
  assert.equal(m2.bodyBuffer().length, 0);

  // 带 Range 请求即使带 If-None-Match 仍应返回 206
  const m3 = createMockRes({ 'if-none-match': m1.state.headers.etag, range: 'bytes=0-7' }, 'GET');
  await new Promise((resolve, reject) => {
    m3.res.once('finish', resolve);
    serveFileRef(m3.res, cfg, '_', hash).catch(reject);
  });
  assert.equal(m3.state.status, 206);
  assert.equal(m3.bodyBuffer().length, 8);
});

test('files.json: 内存 O(1) 命中 + 防抖原子异步落盘 + 退出同步刷盘', async () => {
  const filesJson = path.join(TMP_DATA, 'files.json');
  resetFilesStoreForTest();
  try { fs.unlinkSync(filesJson); } catch {}

  const f1 = path.join(TMP_WORK, 'memo-a.txt');
  const h1 = rememberFile(f1);
  assert.equal(fileStore()[h1], f1);
  // 刚调用完仍在 300ms 防抖窗口内，不会同步阻塞写盘
  assert.equal(fs.existsSync(filesJson), false);

  // 重复调用 O(1) 命中内存返回同一 hash
  assert.equal(rememberFile(f1), h1);

  // 异步刷盘后原子落盘且不遗留 .tmp.* 文件
  const wrote = await flushFilesStoreAsync();
  assert.equal(wrote, true);
  assert.equal(fs.existsSync(filesJson), true);
  const onDisk1 = JSON.parse(fs.readFileSync(filesJson, 'utf8'));
  assert.equal(onDisk1[h1], f1);
  const leftovers = fs.readdirSync(TMP_DATA).filter(n => n.startsWith('files.json.tmp'));
  assert.deepEqual(leftovers, []);

  // 新增映射后验证退出前同步刷盘
  const f2 = path.join(TMP_WORK, 'memo-b.txt');
  const h2 = rememberFile(f2);
  assert.equal(flushFilesStoreSync(), true);
  const onDisk2 = JSON.parse(fs.readFileSync(filesJson, 'utf8'));
  assert.equal(onDisk2[h2], f2);
  // 干净态再次刷盘返回 false（无多余磁盘 I/O）
  assert.equal(flushFilesStoreSync(), false);

  // 验证 300ms 防抖定时器自动异步落盘
  const f3 = path.join(TMP_WORK, 'memo-c.txt');
  const h3 = rememberFile(f3);
  assert.equal(JSON.parse(fs.readFileSync(filesJson, 'utf8'))[h3], undefined);
  await new Promise(r => setTimeout(r, 420));
  assert.equal(JSON.parse(fs.readFileSync(filesJson, 'utf8'))[h3], f3);
});

test('sessions.json: 热路径 lastSeen 仅写内存并节流落盘，登录/吊销立即落盘', async () => {
  const sessJson = path.join(TMP_DATA, 'sessions.json');
  resetSessionsCacheForTest();
  const t0 = Date.now();
  saveSessions({ 'sid-1': { createdAt: t0, lastSeen: t0, role: 'full' } });
  assert.equal(JSON.parse(fs.readFileSync(sessJson, 'utf8'))['sid-1'].lastSeen, t0);

  // 60s 内多次鉴权热路径更新 lastSeen：内存已变，磁盘不重写
  const t1 = t0 + 5000;
  touchSessionLastSeen('sid-1', t1);
  touchSessionLastSeen('sid-1', t1 + 1000);
  assert.equal(loadSessions()['sid-1'].lastSeen, t1 + 1000);
  assert.equal(JSON.parse(fs.readFileSync(sessJson, 'utf8'))['sid-1'].lastSeen, t0);

  // 触发异步刷盘后落盘最新 lastSeen
  const flushed = await flushSessionsAsync();
  assert.equal(flushed, true);
  assert.equal(JSON.parse(fs.readFileSync(sessJson, 'utf8'))['sid-1'].lastSeen, t1 + 1000);

  // 吊销/清空仍立即同步落盘
  saveSessions({});
  assert.deepEqual(JSON.parse(fs.readFileSync(sessJson, 'utf8')), {});
});

test('readProjects 8s/mtime 缓存与 modelTable 并发去重', async () => {
  invalidateProjectsCache();
  const pFile1 = path.join(TMP_PROJECTS, 'proj-1.json');
  fs.writeFileSync(pFile1, JSON.stringify({
    id: 'proj-1',
    name: 'Project One',
    projectResources: { resources: [{ gitFolder: { folderUri: 'file:///D:/repo-one' } }] },
  }));
  const list1 = readProjects();
  const list2 = readProjects();
  assert.equal(list1.length, 1);
  assert.equal(list1, list2, 'TTL 与目录 mtime 未变时应命中同一内存缓存数组');

  invalidateProjectsCache();
  fs.writeFileSync(path.join(TMP_PROJECTS, 'proj-2.json'), JSON.stringify({
    id: 'proj-2',
    name: 'Project Two',
    projectResources: { resources: [{ gitFolder: { folderUri: 'file:///D:/repo-two' } }] },
  }));
  const list3 = readProjects();
  assert.equal(list3.length, 2);

  // modelTable 并发击穿合并：5 次并发只触发 1 次 GetAvailableModels RPC
  invalidateModelTableCache();
  let rpcCount = 0;
  const cfg = {
    _lsRpc: async method => {
      if (method === 'GetAvailableModels') {
        rpcCount += 1;
        await new Promise(r => setTimeout(r, 25));
        return {
          defaultAgentModelId: 'gemini-4-hydrogen-high',
          models: {
            'gemini-4-hydrogen-high': { displayName: 'Gemini 4 Hydrogen (High)', model: 'M1' },
          },
        };
      }
      return {};
    },
  };
  const results = await Promise.all([
    modelTable(cfg), modelTable(cfg), modelTable(cfg), modelTable(cfg), modelTable(cfg),
  ]);
  assert.equal(rpcCount, 1);
  assert.equal(results[0].bases.length, 1);
  assert.equal(results[4].defaultId, 'gemini-4-hydrogen-high');
  invalidateModelTableCache();
});

test('send: 4KB 阈值异步 gzip 与 GET ETag/304（非 GET 保持 no-store）', async () => {
  const bigObj = { status: 'ok', text: 'antigravity-perf-payload-'.repeat(300) }; // > 7KB

  // 1) GET >= 4KB + Accept-Encoding: gzip + etag:true → 异步压缩 + 返回 ETag
  const m1 = createMockRes({ 'accept-encoding': 'gzip, deflate' }, 'GET');
  const p1 = send(m1.res, 200, bigObj, {}, { etag: true });
  assert.ok(p1 && typeof p1.then === 'function', '超过 4KB 且支持 gzip 应走异步 zlib.gzip 返回 Promise');
  await p1;
  assert.equal(m1.state.status, 200);
  assert.equal(m1.state.headers['content-encoding'], 'gzip');
  assert.equal(m1.state.headers.vary, 'Accept-Encoding');
  assert.equal(m1.state.headers['cache-control'], 'private, no-cache');
  assert.ok(m1.state.headers.etag);
  const unzipped = JSON.parse(zlib.gunzipSync(m1.bodyBuffer()).toString('utf8'));
  assert.deepEqual(unzipped, bigObj);

  // 2) 同内容携带 If-None-Match → 304 Not Modified（零正文且不触发 gzip）
  const m2 = createMockRes({ 'accept-encoding': 'gzip', 'if-none-match': m1.state.headers.etag }, 'GET');
  await send(m2.res, 200, bigObj, {}, { etag: true });
  assert.equal(m2.state.status, 304);
  assert.equal(m2.bodyBuffer().length, 0);
  assert.equal(m2.state.headers['content-encoding'], undefined);

  // 3) < 4KB 小包不压缩
  const m3 = createMockRes({ 'accept-encoding': 'gzip' }, 'GET');
  await send(m3.res, 200, { status: 'ok', small: 1 }, {}, { etag: true });
  assert.equal(m3.state.status, 200);
  assert.equal(m3.state.headers['content-encoding'], undefined);
  assert.deepEqual(JSON.parse(m3.bodyText()), { status: 'ok', small: 1 });

  // 4) POST 即使传 etag:true 也不下发 ETag/304，严格保持 no-store
  const m4 = createMockRes({ 'if-none-match': m1.state.headers.etag }, 'POST');
  await send(m4.res, 200, bigObj, {}, { etag: true });
  assert.equal(m4.state.status, 200);
  assert.equal(m4.state.headers['cache-control'], 'no-store');
  assert.equal(m4.state.headers.etag, undefined);
});

test('handleV2Route: 严格对齐 subagent / threads / steps 三条四方共享契约与 304/400/404/410', async () => {
  const engine = v2Engine();
  const origSub = engine.getSubagentThreadV2;
  const origThr = engine.getThreadV2;
  const origStep = engine.getStepDetailV2;
  const calls = [];
  try {
    engine.getSubagentThreadV2 = async (cfg, subId, opts) => {
      calls.push({ fn: 'sub', subId, opts });
      return { id: subId, turns: [], range: { loadedFrom: 0, loadedTo: 10, totalSteps: 10, hasMore: false } };
    };
    engine.getThreadV2 = async (cfg, id, opts) => {
      calls.push({ fn: 'thr', id, opts });
      return { id, turns: [], range: { loadedFrom: 0, loadedTo: 10, totalSteps: 10, hasMore: false } };
    };
    engine.getStepDetailV2 = async (cfg, cascadeId, stepIndex) => {
      calls.push({ fn: 'step', cascadeId, stepIndex });
      if (cascadeId === 'gone-cid') { const err = new Error('gone'); err.code = 'GONE'; throw err; }
      if (stepIndex === 999) { const err = new Error('missing'); err.code = 'NOT_FOUND'; throw err; }
      return { stepIndex, kind: 'cmd', output: 'full-output-' + stepIndex };
    };

    const callGet = async (rawPath, headers = {}) => {
      const url = new URL(`http://localhost${rawPath}`);
      const m = createMockRes(headers, 'GET');
      await handleV2Route(m.res.req, m.res, {}, url.pathname, url, { role: 'full' });
      return m;
    };

    // 1) subagent 默认参数与边界夹紧 + compact=0
    await callGet('/api/v2/subagent/sub-a');
    assert.deepEqual(calls.at(-1), {
      fn: 'sub', subId: 'sub-a',
      opts: { tailSteps: 200, beforeStep: null, fromStep: null, compact: true },
    });
    await callGet('/api/v2/subagent/sub-b?tailSteps=9999&beforeStep=500&fromStep=100&compact=0');
    assert.deepEqual(calls.at(-1), {
      fn: 'sub', subId: 'sub-b',
      opts: { tailSteps: 1200, beforeStep: 500, fromStep: 100, compact: false },
    });
    await callGet('/api/v2/subagent/sub-c?tailSteps=5&compact=false');
    assert.equal(calls.at(-1).opts.tailSteps, 20);
    assert.equal(calls.at(-1).opts.compact, false);

    // 2) threads/:id 透传 compact（默认 true）与 fromStep
    await callGet('/api/v2/threads/thr-1?fromStep=120&tailSteps=400');
    assert.deepEqual(calls.at(-1), {
      fn: 'thr', id: 'thr-1',
      opts: { beforeStep: null, fromStep: 120, tailSteps: 400, compact: true },
    });

    // 3) steps/:cascadeId/:stepIndex → 200 + ETag/304 + 400/404/410
    const sOk = await callGet('/api/v2/steps/cid-1/42');
    assert.equal(sOk.state.status, 200);
    assert.deepEqual(JSON.parse(sOk.bodyText()), {
      status: 'ok',
      step: { stepIndex: 42, kind: 'cmd', output: 'full-output-42' },
    });
    const s304 = await callGet('/api/v2/steps/cid-1/42', { 'if-none-match': sOk.state.headers.etag });
    assert.equal(s304.state.status, 304);
    assert.equal((await callGet('/api/v2/steps/cid-1/not-a-num')).state.status, 400);
    assert.equal((await callGet('/api/v2/steps/cid-1/999')).state.status, 404);
    assert.equal((await callGet('/api/v2/steps/gone-cid/1')).state.status, 410);
  } finally {
    engine.getSubagentThreadV2 = origSub;
    engine.getThreadV2 = origThr;
    engine.getStepDetailV2 = origStep;
  }
});

test('WS V2 帧判定: snapshot / patch / delta / 静音去重与 loadEarlier 窗口上限', () => {
  const makeTurn = (id, text, status = 'completed', durationMs = 1000) => ({
    id,
    status,
    durationMs,
    blocks: [{ id: `${id}:b1`, type: 'assistant', markdown: text, durationMs }],
  });
  const baseThread = () => ({
    id: 'thr-ws-1',
    title: '主对话',
    cwd: 'D:/repo',
    projectId: 'p1',
    projectName: 'Repo',
    status: 'idle',
    running: false,
    model: 'gemini-4-hydrogen',
    modelDisplay: 'Gemini 4 Hydrogen',
    effort: 'high',
    permissionMode: 'full-access',
    currentFocus: '',
    activeTaskCount: 0,
    runningSubagentCount: 0,
    subagents: [{ id: 'sub-1', status: 'running', stepCount: 10 }],
    backgroundTasks: [],
    swarm: { id: 'sw-1', head: 5, activeCount: 1, memberCount: 2 },
    sideQuestions: [],
    latestPlan: null,
    pendingInteractions: [],
    range: { loadedFrom: 100, loadedTo: 200, totalSteps: 200, hasMore: true, hasEarlier: true },
    turns: Array.from({ length: 10 }, (_, i) => makeTurn(`turn-${i}`, `body-${i}`)),
    allFileChanges: { files: [{ path: 'a.js', added: 2, removed: 0 }] },
  });

  const tracker = createWsV2Tracker();
  const t1 = baseThread();

  // 1) 首帧 → snapshot
  const f1 = buildWsV2Frame(tracker, t1, { force: true });
  assert.equal(f1.type, 'snapshot');
  assert.equal(f1.rev, 1);

  // 2) 完全未变 → null（不推送）
  assert.equal(buildWsV2Frame(tracker, baseThread(), { force: false }), null);
  assert.equal(tracker.rev, 1);

  // 3) 仅子代理与焦点变化，主 turns 与 range 不变 → patch
  const t2 = baseThread();
  t2.running = true;
  t2.status = 'running';
  t2.currentFocus = '正在等待 1 个子代理完成…';
  t2.runningSubagentCount = 1;
  t2.activeTaskCount = 1;
  t2.subagents = [{ id: 'sub-1', status: 'running', stepCount: 25 }];
  const f2 = buildWsV2Frame(tracker, t2, { force: false });
  assert.equal(f2.type, 'patch');
  assert.equal(f2.rev, 2);
  assert.equal(f2.patch.currentFocus, '正在等待 1 个子代理完成…');
  assert.equal(f2.patch.subagents[0].stepCount, 25);
  assert.equal('turns' in f2.patch, false);

  // 4) 仅最后 1 轮新增内容且 loadedFrom 不变（loadedTo/totalSteps 增长）→ delta（不含未变的 allFileChanges）
  const t3 = baseThread();
  t3.range = { loadedFrom: 100, loadedTo: 205, totalSteps: 205, hasMore: true, hasEarlier: true };
  t3.turns[9] = makeTurn('turn-9', 'body-9-updated', 'running', 1500);
  const f3 = buildWsV2Frame(tracker, t3, { force: false });
  assert.equal(f3.type, 'delta');
  assert.equal(f3.rev, 3);
  assert.deepEqual(f3.turnOrder, t3.turns.map(x => x.id));
  assert.equal(f3.changedTurns.length, 1);
  assert.equal(f3.changedTurns[0].id, 'turn-9');
  assert.equal('allFileChanges' in f3.meta, false);

  // 5) 运行中回合仅 durationMs 漂移、实质内容未变 → null（不抖动推帧）
  const t3Tick = baseThread();
  t3Tick.range = { loadedFrom: 100, loadedTo: 205, totalSteps: 205, hasMore: true, hasEarlier: true };
  t3Tick.turns[9] = makeTurn('turn-9', 'body-9-updated', 'running', 9800);
  assert.equal(buildWsV2Frame(tracker, t3Tick, { force: false }), null);

  // 6) 单轮更新且 allFileChanges 同步变化 → delta 且 meta 按需携带 allFileChanges
  const t4 = baseThread();
  t4.range = { loadedFrom: 100, loadedTo: 208, totalSteps: 208, hasMore: true, hasEarlier: true };
  t4.turns[9] = makeTurn('turn-9', 'body-9-done', 'completed', 9900);
  t4.allFileChanges = { files: [{ path: 'a.js', added: 5, removed: 1 }] };
  const f4 = buildWsV2Frame(tracker, t4, { force: false });
  assert.equal(f4.type, 'delta');
  assert.equal(f4.rev, 4);
  assert.deepEqual(f4.meta.allFileChanges, t4.allFileChanges);

  // 7) 大面积变更（10 轮改 6 轮 > max(4, floor(10*0.5))）→ 回退 snapshot
  const t5 = baseThread();
  t5.range = { loadedFrom: 100, loadedTo: 210, totalSteps: 210, hasMore: true, hasEarlier: true };
  for (let i = 0; i < 6; i++) t5.turns[i] = makeTurn(`turn-${i}`, `bulk-${i}`);
  const f5 = buildWsV2Frame(tracker, t5, { force: false });
  assert.equal(f5.type, 'snapshot');
  assert.equal(f5.rev, 5);

  // 8) range.loadedFrom 变化（如 loadEarlier）→ snapshot
  const t6 = baseThread();
  t6.range = { loadedFrom: 0, loadedTo: 210, totalSteps: 210, hasMore: false, hasEarlier: false };
  const f6 = buildWsV2Frame(tracker, t6, { force: false });
  assert.equal(f6.type, 'snapshot');
  assert.equal(f6.rev, 6);

  // 9) loadEarlier 窗口上限：11,862 步超长会话多次翻页保持 maxSteps <= 1200
  const w1 = nextWsV2LoadEarlierWindow({ pinnedFrom: 11262, lastTotalSteps: 11862 }, { beforeStep: 11262 });
  assert.equal(w1.pinnedFrom, 10662);
  assert.equal(w1.browsingHistory, false);
  assert.ok(w1.maxSteps <= WS_MAX_WINDOW_STEPS);

  const w2 = nextWsV2LoadEarlierWindow({ pinnedFrom: 10662, lastTotalSteps: 11862 }, { beforeStep: 10662 });
  assert.equal(w2.pinnedFrom, 10062);
  assert.equal(w2.browsingHistory, true);
  assert.equal(w2.maxSteps, 1200);
});
