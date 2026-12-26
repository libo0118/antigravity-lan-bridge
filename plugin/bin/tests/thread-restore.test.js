'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const APP_JS_PATH = path.resolve(__dirname, '../../web/studio-app.js');

test('studio-app.js 语法有效且包含刷新保持最后会话的完整契约', () => {
  const src = fs.readFileSync(APP_JS_PATH, 'utf8');
  new vm.Script(src, { filename: 'studio-app.js' });

  // 按 BASE 隔离 localStorage key，且 syncThreadUrl 在嵌入模式下保持只读
  assert.match(src, /function\s+lastThreadStorageKey\(\)\s*\{\s*return\s*`agy_last_thread_id:\$\{BASE\s*\|\|\s*'\/'\}`;\s*\}/);
  assert.match(src, /function\s+syncThreadUrl\(id\)\s*\{\s*if\s*\(isAiHubEmbed\(\)/);
  assert.match(src, /history\.replaceState\(null,\s*'',\s*nextUrl\)/);

  // openThread 持久化当前会话并记录恢复状态
  assert.match(src, /S\.threadId\s*=\s*id;\s*S\.restoringThreadId\s*=\s*opts\.isRestore\s*\?\s*id\s*:\s*'';\s*persistActiveThreadId\(id\);/);

  // applyThreadSnapshot 成功后清除恢复标记
  assert.match(src, /if\s*\(thread\.id\s*&&\s*thread\.id\s*===\s*S\.restoringThreadId\)\s*\{\s*S\.restoringThreadId\s*=\s*'';/);

  // enterApp 优先使用 explicitThread -> readSavedThreadId() -> autoSelectFirst
  assert.match(
    src,
    /const\s+explicitThread\s*=\s*normalizeThreadId\(deepThread\);\s*const\s+savedThread\s*=\s*explicitThread\s*\?\s*''\s*:\s*readSavedThreadId\(\);\s*const\s+targetThread\s*=\s*explicitThread\s*\|\|\s*savedThread;[\s\S]*await\s+fetchThreads\(\{\s*autoSelectFirst:\s*!targetThread,\s*silent:\s*true\s*\}\);\s*if\s*\(targetThread\)\s*openThread\(targetThread,\s*\{\s*isRestore:\s*true\s*\}\);/
  );

  // 410 / disconnected 失效会话回退与 handleLogout 清理
  assert.match(src, /if\s*\(err\.status\s*===\s*410\)\s*\{[\s\S]*if\s*\(recoverFromUnavailableThread\(id\)\)\s*return\s+null;/);
  assert.match(src, /msg\.type\s*===\s*'disconnected'[\s\S]*if\s*\(recoverFromUnavailableThread\(id\)\)\s*return;/);
  assert.match(src, /function\s+handleLogout\(\)[\s\S]*clearPersistedThreadId\(''\)/);
});

test('会话恢复与 URL 同步核心逻辑行为验证（沙箱模拟）', () => {
  const src = fs.readFileSync(APP_JS_PATH, 'utf8');
  const m = src.match(/const VALID_THREAD_ID_RE =[\s\S]*?function recoverFromUnavailableThread\(id\)\s*\{[\s\S]*?\n  \}/);
  assert.ok(m, '应能提取会话持久化辅助函数');

  const store = new Map();
  const opened = [];
  const replacedUrls = [];
  let embedMode = false;
  let currentBase = '/agy';
  const loc = {
    href: 'https://example.com/agy/?foo=1#top',
    pathname: '/agy/',
    search: '?foo=1',
    hash: '#top',
  };

  const sandbox = {
    URL,
    URLSearchParams,
    get BASE() { return currentBase; },
    isAiHubEmbed: () => embedMode,
    lsGet: (k, fb = '') => (store.has(k) ? store.get(k) : fb),
    lsSet: (k, v) => store.set(k, v),
    lsDel: k => store.delete(k),
    location: loc,
    history: {
      replaceState: (_s, _t, nextUrl) => {
        replacedUrls.push(nextUrl);
        const u = new URL(nextUrl, 'https://example.com');
        loc.href = u.href;
        loc.pathname = u.pathname;
        loc.search = u.search;
        loc.hash = u.hash;
      },
    },
    S: {
      restoringThreadId: '',
      thread: null,
      threads: [
        { id: 'thr-old', updatedAt: '2026-12-01T00:00:00Z' },
        { id: 'thr-newest', updatedAt: '2026-12-02T00:00:00Z' },
        { id: 'thr-gone', updatedAt: '2026-12-02T01:00:00Z' },
      ],
    },
    openThread: id => opened.push(id),
  };

  vm.runInNewContext(
    `${m[0]}; this.exports = { normalizeThreadId, lastThreadStorageKey, readSavedThreadId, persistActiveThreadId, clearPersistedThreadId, recoverFromUnavailableThread };`,
    sandbox
  );
  const api = sandbox.exports;

  // 非法 ID 不写入
  api.persistActiveThreadId('../bad-id');
  assert.equal(api.readSavedThreadId(), '');

  // 正常写入：同时更新 BASE 隔离 key 与 URL ?thread=（保留 foo=1 与 #top）
  api.persistActiveThreadId('thr-old');
  assert.equal(store.get('agy_last_thread_id:/agy'), 'thr-old');
  assert.equal(api.readSavedThreadId(), 'thr-old');
  assert.equal(replacedUrls.at(-1), '/agy/?foo=1&thread=thr-old#top');

  // 不同 BASE 互不串扰
  currentBase = '/ai/embed/host-a';
  assert.equal(api.readSavedThreadId(), '');
  embedMode = true;
  api.persistActiveThreadId('thr-embed');
  assert.equal(store.get('agy_last_thread_id:/ai/embed/host-a'), 'thr-embed');
  // embed 模式下不改写 URL
  assert.equal(replacedUrls.at(-1), '/agy/?foo=1&thread=thr-old#top');

  // 恢复失效会话时自动清除持久化并回退到最新有效会话
  embedMode = false;
  currentBase = '/agy';
  api.persistActiveThreadId('thr-gone');
  sandbox.S.restoringThreadId = 'thr-gone';
  sandbox.S.thread = null;
  const recovered = api.recoverFromUnavailableThread('thr-gone');
  assert.equal(recovered, true);
  assert.equal(api.readSavedThreadId(), '');
  assert.equal(loc.search, '?foo=1');
  assert.deepEqual(opened, ['thr-newest']);
});

test('顶栏 Swarm 胶囊尺寸对齐 .status-badge 且 getSwarmSummary 仅统计活跃子代理', () => {
  const os = require('node:os');
  const css = fs.readFileSync(path.resolve(__dirname, '../../web/studio.css'), 'utf8');
  const renderJs = fs.readFileSync(path.resolve(__dirname, '../../web/studio-render.js'), 'utf8');
  const appJs = fs.readFileSync(APP_JS_PATH, 'utf8');
  new vm.Script(renderJs, { filename: 'studio-render.js' });
  new vm.Script(appJs, { filename: 'studio-app.js' });

  // .topbar-swarm-btn 与 .status-badge 同高 26px、同为胶囊圆角 999px
  assert.match(css, /\.topbar-swarm-btn\s*\{[^}]*height:\s*26px;[^}]*border-radius:\s*999px;/);
  assert.match(appJs, /thread\s*&&\s*thread\.runningSubagentCount/);
  assert.match(renderJs, /thread\s*&&\s*thread\.runningSubagentCount/);

  // 测试 getSwarmSummary 排除 coordinator：仅 coordinator 在 working 时 activeCount 应为 0
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-swarm-sum-'));
  const prevEnv = process.env.AGY_APP_DATA_DIR;
  try {
    process.env.AGY_APP_DATA_DIR = tmpDir;
    const convId = '11111111-1111-4111-8111-111111111111';
    const w1Id = '22222222-2222-4222-8222-222222222222';
    const w2Id = '33333333-3333-4333-8333-333333333333';
    const swDir = path.join(tmpDir, 'brain', convId, '.system_generated', 'swarm');
    fs.mkdirSync(swDir, { recursive: true });
    const logDirOf = cid => {
      const d = path.join(tmpDir, 'brain', cid, '.system_generated', 'logs');
      fs.mkdirSync(d, { recursive: true });
      return path.join(d, 'transcript.jsonl');
    };
    const userLine = (idx, txt) => JSON.stringify({
      step_index: idx,
      type: 'USER_INPUT',
      created_at: new Date().toISOString(),
      content: txt,
    });
    const doneLine = idx => JSON.stringify({
      step_index: idx,
      type: 'PLANNER_RESPONSE',
      created_at: new Date().toISOString(),
      content: 'done',
    });

    // coordinator 和 narrator 处于 working（仅 USER_INPUT 未回复），worker-idle 已回复处于 waiting
    fs.writeFileSync(logDirOf(convId), userLine(0, 'coordinate') + '\n');
    fs.writeFileSync(logDirOf(w2Id), userLine(0, 'narrate') + '\n');
    const w1TrPath = logDirOf(w1Id);
    fs.writeFileSync(w1TrPath, userLine(0, 'task 1') + '\n' + doneLine(1) + '\n');

    const membersPath = path.join(swDir, 'members.json');
    fs.writeFileSync(membersPath, JSON.stringify({
      title: '测试协同',
      members: {
        coordinator: { role: 'coordinator', conversation_id: convId },
        narrator: { role: 'narrator', conversation_id: w2Id },
        'worker-idle': { role: 'worker', conversation_id: w1Id },
      },
    }));
    const { getSwarmSummary } = require('../swarm-board.js');
    const s1 = getSwarmSummary(convId);
    assert.equal(s1.activeCount, 0);
    assert.equal(s1.memberCount, 1);

    // 唤醒 worker-1（追加一条未完成 USER_INPUT）后 activeCount 应为 1（仍排除 coordinator 与 narrator）
    fs.appendFileSync(w1TrPath, userLine(2, 'task 2') + '\n');
    const future = new Date(Date.now() + 2000);
    fs.utimesSync(w1TrPath, future, future);
    const s2 = getSwarmSummary(convId);
    assert.equal(s2.activeCount, 1);
    assert.equal(s2.memberCount, 1);
  } finally {
    if (prevEnv === undefined) delete process.env.AGY_APP_DATA_DIR;
    else process.env.AGY_APP_DATA_DIR = prevEnv;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('listThreadsV2 区分后台命令/定时任务且忽略 daemon，前端包含后台状态渲染与样式', async () => {
  const { createTimelineV2 } = require('../timeline-v2.js');
  const engine = createTimelineV2({
    lsRpc: async () => ({}),
    sessionIndex: async () => [
      { id: 'thr-cmd', title: '极空间客户端', running: false, updatedAt: '2026-12-02T06:33:00Z' },
      { id: 'thr-timer', title: '定时巡检', running: false, updatedAt: '2026-12-02T06:32:00Z' },
      { id: 'thr-daemon', title: '常驻服务', running: false, updatedAt: '2026-12-02T06:31:00Z' },
    ],
    readProjects: () => [],
    projectForPath: () => null,
    modelTable: async () => [],
    baseById: id => (id ? { id, label: id } : null),
    nameOfEnum: () => null,
    modelBaseOf: () => null,
    effortOf: () => null,
    familyOfModel: s => String(s || ''),
    ORCH_BY_FAMILY: {},
    PRESET_TO_MODE: {},
    prefsMap: () => ({}),
    photoAttachment: () => null,
    uriToPath: s => String(s || ''),
    shortPath: s => String(s || ''),
    readUri: () => '',
    prettyJson: v => JSON.stringify(v),
    textOf: v => String(v || ''),
    cmdPurpose: () => '',
    humanErrorText: e => String(e || ''),
    shortTitle: s => String(s || ''),
    toMs: v => (v ? Date.parse(v) || 0 : 0),
    goneMark: () => {},
    goneHas: () => false,
    childMeta: async () => ({}),
    resolveSideQuestionMeta: async () => null,
    listBackgroundTasks: async () => ({
      ok: true,
      tasks: [
        {
          conversationId: 'thr-cmd',
          task: { taskId: 't1', stepIndex: 10, toolName: 'run_command', toolSummary: 'Harvest candidates', description: 'python step2.py', isDaemon: false },
        },
        {
          conversationId: 'thr-timer',
          task: { taskId: 't2', stepIndex: 11, toolName: 'schedule', toolSummary: '30s timer', description: 'Wait 30s', isDaemon: false },
        },
        {
          conversationId: 'thr-daemon',
          task: { taskId: 't3', stepIndex: 12, toolName: 'run_command', toolSummary: 'Vite dev', description: 'npm run dev', isDaemon: true },
        },
      ],
    }),
  });

  const res = await engine.listThreadsV2({}, { limit: 10 });
  const byId = Object.fromEntries(res.threads.map(t => [t.id, t]));
  assert.equal(byId['thr-cmd'].backgroundTaskCount, 1);
  assert.equal(byId['thr-cmd'].backgroundCommandCount, 1);
  assert.equal(byId['thr-cmd'].backgroundTimerCount, 0);
  assert.equal(byId['thr-cmd'].backgroundTaskKind, 'command');
  assert.equal(byId['thr-cmd'].backgroundTaskTitle, 'Harvest candidates');

  assert.equal(byId['thr-timer'].backgroundTaskCount, 1);
  assert.equal(byId['thr-timer'].backgroundCommandCount, 0);
  assert.equal(byId['thr-timer'].backgroundTimerCount, 1);
  assert.equal(byId['thr-timer'].backgroundTaskKind, 'timer');

  assert.equal(byId['thr-daemon'].backgroundTaskCount, 0);
  assert.equal(byId['thr-daemon'].backgroundTaskKind, '');

  const css = fs.readFileSync(path.resolve(__dirname, '../../web/studio.css'), 'utf8');
  const appJs = fs.readFileSync(APP_JS_PATH, 'utf8');
  assert.match(appJs, /thread-bg-indicator/);
  assert.match(appJs, /backgroundTaskKind/);
  assert.match(appJs, /updateStatusBadge\('background'/);
  assert.match(css, /\.thread-bg-indicator\s*\{/);
  assert.match(css, /\.status-badge\[data-state="background"\]\s*\{/);
  assert.doesNotMatch(css, /var\(--(?:surface|bg-elev|muted|danger)\b/);
});

test('timeline-v2 与前端滚动贴底: 非图片 pptx viewFile 降级为常规步骤且进入会话异步撑高不误漂移', async () => {
  const { createTimelineV2 } = require('../timeline-v2');
  let photoCalled = 0;
  const trajSteps = [
    { type: 'CORTEX_STEP_TYPE_USER_INPUT', userInput: { items: [{ text: '抽检 PPT' }] } },
    {
      type: 'CORTEX_STEP_TYPE_VIEW_FILE',
      status: 'CORTEX_STEP_STATUS_DONE',
      viewFile: {
        absolutePathUri: 'file:///home/libo/work/demo/report.pptx',
        content: 'Showing pages 14–18.',
        numBytes: 13151624,
        mediaData: {
          mimeType: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
          inlineData: '',
          startPage: 14,
          endPage: 18,
        },
      },
    },
  ];
  const engine = createTimelineV2({
    readProjects: () => [],
    projectFolder: () => '',
    projectForPath: () => null,
    sessionIndex: async () => [],
    listTrajectories: async () => [{ id: 't-pptx', title: 'PPT', stepCount: trajSteps.length, running: false }],
    lsRpc: async (_cfg, method) => {
      if (method === 'GetCascadeTrajectorySteps') return { steps: trajSteps };
      if (method === 'GetCascadeTrajectory') return { trajectory: { steps: trajSteps }, numTotalSteps: trajSteps.length };
      return {};
    },
    modelTable: async () => ({ default_model: 'gemini-helium-high', models: [] }),
    baseById: () => null,
    normalizeWant: () => '',
    modelBaseOf: () => '',
    effortOf: () => '',
    nameOfEnum: () => '',
    familyOfModel: () => '',
    ORCH_BY_FAMILY: {},
    PRESET_TO_MODE: {},
    readHostDefaultPermissionMode: () => 'full-access',
    prefsMap: () => ({}),
    photoAttachment: () => { photoCalled++; return { fullUrl: '/api/sessions/t/files/x', name: 'x' }; },
    uriToPath: u => String(u || '').replace(/^file:\/\//, ''),
    shortPath: u => path.basename(String(u || '')),
    shortTitle: s => String(s || ''),
    readUri: () => '',
    prettyJson: v => String(v || ''),
    cmdPurpose: () => '',
    humanErrorText: s => String(s || ''),
    fmtDur: () => '',
    stepDur: () => 0,
    toMs: () => Date.now(),
    textOf: v => String(v || ''),
    extractAskStepData: () => null,
    goneMark: () => {},
    goneHas: () => false,
    childMeta: async () => ({}),
    resolveSideQuestionMeta: async () => null,
    log: () => {},
  });

  const built = await engine.getThreadV2({}, 't-pptx', { tailSteps: 100, skipSideQuestions: true });
  assert.equal(photoCalled, 0, 'pptx 的 mediaData 不应调用 photoAttachment');
  const blocks = built.turns[0].blocks;
  assert.equal(blocks.some(b => b.type === 'imageView'), false, 'pptx 不应渲染成 imageView 裂图卡片');
  const wg = blocks.find(b => b.type === 'workGroup');
  assert.ok(wg && wg.steps.length === 1);
  assert.equal(wg.steps[0].title, 'report.pptx');
  assert.match(wg.steps[0].subtitle, /第 14–18 页/);
  assert.match(wg.steps[0].subtitle, /12\.5 MB/);

  const appJs = fs.readFileSync(APP_JS_PATH, 'utf8');
  assert.match(appJs, /const userScrolledUp = scrolledUp && \(recentUserInput \|\| continuingUpMomentum\);/);
  assert.match(appJs, /const mainRo = new ResizeObserver\(onLayoutResize\);/);
  assert.match(appJs, /if \(touchedTimeline && S\.autoStick && !S\.pendingScrollAnchor && S\.mainWindowClippedTail === 0\)/);
});
