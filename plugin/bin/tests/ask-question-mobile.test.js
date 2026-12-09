'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { EventEmitter } = require('node:events');

const bridge = require('../agy-bridge.js');
const timelineV2 = require('../timeline-v2.js');

const {
  extractAskStepData,
  buildAskResponses,
  formatAskAnswersMessage,
  respondAsk,
  handleV2Route,
  powertoolsBridge,
} = bridge;
const { createTimelineV2 } = timelineV2;

const WEB_DIR = path.resolve(__dirname, '../../web');

function createTimelineWithSteps(steps, opts = {}) {
  const cid = opts.cascadeId || 'cid-ask-test';
  return createTimelineV2({
    lsRpc: async (cfg, method) => {
      if (method === 'GetCascadeTrajectorySteps') return { steps };
      if (method === 'GetConversationMetadata') return {};
      return {};
    },
    sessionIndex: async () => [{
      id: cid,
      title: 'Ask Question 测试会话',
      cwd: '/tmp',
      stepCount: steps.length,
      running: Boolean(opts.running),
      updatedAt: '2026-12-02T14:20:37.000Z',
    }],
    readProjects: () => [],
    projectForPath: () => null,
    modelTable: async () => [],
    baseById: () => null,
    nameOfEnum: () => null,
    modelBaseOf: x => x,
    effortOf: () => null,
    familyOfModel: () => '',
    ORCH_BY_FAMILY: {},
    PRESET_TO_MODE: {},
    prefsMap: () => ({}),
    photoAttachment: () => null,
    uriToPath: u => String(u || ''),
    shortPath: u => String(u || ''),
    readUri: () => '',
    prettyJson: v => JSON.stringify(v),
    textOf: (v, max = 4000) => String(v == null ? '' : v).slice(0, max),
    toMs: v => {
      if (!v) return null;
      const t = Date.parse(v);
      return Number.isFinite(t) ? t : null;
    },
    shortTitle: s => String(s || '').slice(0, 40),
    humanErrorText: e => String((e && e.message) || e || ''),
  });
}

function createMockCfg(onRpc) {
  return {
    languageServer: { httpsPort: 9999, csrfToken: 'test-csrf' },
    _lsRpc: async (method, body) => {
      if (method === 'GetUserStatus') return {};
      if (method === 'GetCascadeTrajectory') {
        return {
          trajectory: {
            executorMetadatas: [{
              cascadeConfig: {
                plannerConfig: {
                  modelName: 'gemini-4-hydrogen-high',
                  planModel: 'MODEL_PLACEHOLDER_M1',
                },
              },
            }],
          },
        };
      }
      return onRpc(method, body);
    },
  };
}

function makeMockReqRes(method, urlStr, bodyObj) {
  const req = new EventEmitter();
  req.method = method;
  req.url = urlStr;
  req.headers = { 'content-type': 'application/json', authorization: 'Bearer test-token' };
  req.destroy = () => {};
  const raw = bodyObj != null ? Buffer.from(JSON.stringify(bodyObj), 'utf8') : null;
  process.nextTick(() => {
    if (raw) req.emit('data', raw);
    req.emit('end');
  });
  let status = 200;
  let headers = {};
  const chunks = [];
  let resolveDone;
  const done = new Promise(r => { resolveDone = r; });
  const res = {
    req,
    writeHead(code, hdrs) { status = code; headers = hdrs || {}; },
    end(buf) {
      if (buf) chunks.push(Buffer.isBuffer(buf) ? buf : Buffer.from(String(buf)));
      resolveDone({ status, headers, body: Buffer.concat(chunks).toString('utf8') });
    },
  };
  return { req, res, done };
}

test('timeline-v2: 原生等待、已回答、已取消与自动跳过 ASK_QUESTION 状态准确区分', async () => {
  const qs = [
    {
      question: '部署方式选哪种？',
      isMultiSelect: false,
      options: [
        { id: 'opt-a', text: '(Recommended) 单文件二进制', description: '最易维护' },
        { id: 'opt-b', text: '桌面窗口模式' },
      ],
    },
    {
      question: '需要包含哪些模块？',
      is_multi_select: true,
      options: ['监控', '进程托管', '数据库'],
    },
  ];

  // 1) 等待回答 -> mode: native
  const tlWait = createTimelineWithSteps([
    { type: 'CORTEX_STEP_TYPE_USER_INPUT', userInput: { items: [{ text: '帮我规划' }] }, metadata: { createdAt: '2026-12-02T14:20:00Z' } },
    { type: 'CORTEX_STEP_TYPE_ASK_QUESTION', status: 'CORTEX_STEP_STATUS_WAITING', askQuestion: { questions: qs }, metadata: { createdAt: '2026-12-02T14:20:05Z' } },
  ]);
  const waitThread = await tlWait.getThreadV2({}, 'cid-ask-test', { skipSideQuestions: true, skipSwarmSiblings: true });
  assert.equal(waitThread.pendingInteractions.length, 1);
  assert.equal(waitThread.pendingInteractions[0].mode, 'native');
  assert.equal(waitThread.pendingInteractions[0].autoSkipped, false);
  assert.equal(waitThread.pendingInteractions[0].questions[1].multiSelect, true);
  assert.equal(waitThread.pendingInteractions[0].questions[0].options[0].description, '最易维护');
  const waitMd = waitThread.turns[0].blocks[0].markdown;
  assert.match(waitMd, /^\*\*等待确认\*\*/);
  const waitHint = powertoolsBridge.buildExecutionHint('cid-ask-test', waitThread);
  assert.equal(waitHint.live.waiting, true);

  // 2) 自动跳过（DONE 但无任何回答）-> mode: reply，且 powertools 不误报 waiting
  const tlSkip = createTimelineWithSteps([
    { type: 'CORTEX_STEP_TYPE_USER_INPUT', userInput: { items: [{ text: '帮我规划' }] }, metadata: { createdAt: '2026-12-02T14:20:00Z' } },
    { type: 'CORTEX_STEP_TYPE_ASK_QUESTION', status: 'CORTEX_STEP_STATUS_DONE', askQuestion: { questions: qs }, metadata: { createdAt: '2026-12-02T14:20:05Z' } },
  ]);
  const skipThread = await tlSkip.getThreadV2({}, 'cid-ask-test', { skipSideQuestions: true, skipSwarmSiblings: true });
  assert.equal(skipThread.pendingInteractions.length, 1);
  assert.equal(skipThread.pendingInteractions[0].mode, 'reply');
  assert.equal(skipThread.pendingInteractions[0].autoSkipped, true);
  assert.doesNotMatch(skipThread.turns[0].blocks[0].markdown, /已确认的选项/);
  assert.match(skipThread.turns[0].blocks[0].markdown, /待你选择/);
  assert.notEqual(tlWait.v2Fingerprint(waitThread), tlSkip.v2Fingerprint(skipThread));
  const skipHint = powertoolsBridge.buildExecutionHint('cid-ask-test', skipThread);
  assert.equal(skipHint.live, null);

  // 3) 已真实回答（含选中项与自定义补充）
  const answeredQs = [
    { ...qs[0], selectedOptionIds: ['opt-a'], writeInResponse: '顺带支持 systemd' },
    { ...qs[1], selectedOptionIds: ['0', '1'] },
  ];
  const tlAns = createTimelineWithSteps([
    { type: 'CORTEX_STEP_TYPE_USER_INPUT', userInput: { items: [{ text: '帮我规划' }] } },
    { type: 'CORTEX_STEP_TYPE_ASK_QUESTION', status: 'CORTEX_STEP_STATUS_DONE', askQuestion: { questions: answeredQs } },
  ]);
  const ansThread = await tlAns.getThreadV2({}, 'cid-ask-test', { skipSideQuestions: true, skipSwarmSiblings: true });
  assert.equal(ansThread.pendingInteractions.length, 0);
  const ansMd = ansThread.turns[0].blocks[0].markdown;
  assert.match(ansMd, /^\*\*已确认的选项\*\*/);
  assert.match(ansMd, /- \[x\] \(Recommended\) 单文件二进制/);
  assert.match(ansMd, /- \[x\] 自定义回答：顺带支持 systemd/);

  // 3b) 1-based 选项 ID（id="1","2"）选中 ["1"] 时，不能因下标 oi=1 误把第 2 项也标成 [x]
  const oneBasedQs = [
    {
      question: '单选测试',
      options: [
        { id: '1', text: '第一项' },
        { id: '2', text: '第二项' },
      ],
      selectedOptionIds: ['1'],
    },
  ];
  const tlOneBased = createTimelineWithSteps([
    { type: 'CORTEX_STEP_TYPE_USER_INPUT', userInput: { items: [{ text: '测一下' }] } },
    { type: 'CORTEX_STEP_TYPE_ASK_QUESTION', status: 'CORTEX_STEP_STATUS_DONE', askQuestion: { questions: oneBasedQs } },
  ]);
  const oneBasedThread = await tlOneBased.getThreadV2({}, 'cid-ask-1based', { skipSideQuestions: true, skipSwarmSiblings: true });
  const oneBasedMd = oneBasedThread.turns[0].blocks[0].markdown;
  assert.match(oneBasedMd, /- \[x\] 第一项/);
  assert.match(oneBasedMd, /- \[ \] 第二项/);
  assert.doesNotMatch(oneBasedMd, /- \[x\] 第二项/);

  // 4) 已取消
  const tlCancel = createTimelineWithSteps([
    { type: 'CORTEX_STEP_TYPE_USER_INPUT', userInput: { items: [{ text: '帮我规划' }] } },
    { type: 'CORTEX_STEP_TYPE_ASK_QUESTION', status: 'CORTEX_STEP_STATUS_CANCELED', askQuestion: { questions: qs } },
  ]);
  const cancelThread = await tlCancel.getThreadV2({}, 'cid-ask-test', { skipSideQuestions: true, skipSwarmSiblings: true });
  assert.equal(cancelThread.pendingInteractions.length, 0);
  assert.match(cancelThread.turns[0].blocks[0].markdown, /^\*\*已取消的问题\*\*/);
});

test('timeline-v2: 完整支持 Antigravity 2.x GENERIC(ask_question) 自动跳过、新回合消隐与已答勾选', async () => {
  const genericQuestions = [
    {
      question: '新仓库放哪里？',
      is_multi_select: false,
      options: ['(Recommended) /home/libo/work/agv-panel', '/home/libo/work/agv-panel-go'],
    },
    {
      question: '一期模块（可多选）？',
      is_multi_select: true,
      options: ['(Recommended) 宿主机监控', '(Recommended) 进程托管', 'GoNavi'],
    },
  ];

  const genericAutoSkippedStep = {
    type: 'CORTEX_STEP_TYPE_GENERIC',
    status: 'CORTEX_STEP_STATUS_DONE',
    metadata: {
      createdAt: '2026-12-02T14:20:36Z',
      completedAt: '2026-12-02T14:20:37Z',
      toolCall: { name: 'ask_question' },
    },
    generic: {
      args: { questions: JSON.stringify(genericQuestions) },
      result: { result: 'Created At: 2026-12-02T22:20:36+08:00\nCompleted At: 2026-12-02T22:20:37+08:00\nA1: \nA2: ' },
    },
  };

  // A) 尚无后续用户消息 -> 弹出 mode: reply 交互卡片
  const tlActive = createTimelineWithSteps([
    { type: 'CORTEX_STEP_TYPE_USER_INPUT', userInput: { items: [{ text: '然后问我吧' }] }, metadata: { createdAt: '2026-12-02T14:20:00Z' } },
    genericAutoSkippedStep,
    { type: 'CORTEX_STEP_TYPE_PLANNER_RESPONSE', status: 'CORTEX_STEP_STATUS_DONE', plannerResponse: { response: '请在下方选项卡片中选择' } },
  ]);
  const t1 = await tlActive.getThreadV2({}, 'cid-ask-test', { skipSideQuestions: true, skipSwarmSiblings: true });
  assert.equal(t1.pendingInteractions.length, 1);
  assert.equal(t1.pendingInteractions[0].id, 'cid-ask-test|1');
  assert.equal(t1.pendingInteractions[0].mode, 'reply');
  assert.equal(t1.pendingInteractions[0].questions.length, 2);
  assert.equal(t1.pendingInteractions[0].questions[0].multiSelect, false);
  assert.equal(t1.pendingInteractions[0].questions[1].multiSelect, true);
  assert.match(t1.turns[0].blocks[0].markdown, /待你选择/);

  // B) 后续已有 USER_INPUT -> 自动消隐卡片，并将历史块标题修正为「已跳过的选项」
  const tlReplied = createTimelineWithSteps([
    { type: 'CORTEX_STEP_TYPE_USER_INPUT', userInput: { items: [{ text: '然后问我吧' }] }, metadata: { createdAt: '2026-12-02T14:20:00Z' } },
    genericAutoSkippedStep,
    { type: 'CORTEX_STEP_TYPE_USER_INPUT', userInput: { items: [{ text: '我的选择如下：...' }] }, metadata: { createdAt: '2026-12-02T14:21:00Z' } },
  ]);
  const t2 = await tlReplied.getThreadV2({}, 'cid-ask-test', { skipSideQuestions: true, skipSwarmSiblings: true });
  assert.equal(t2.pendingInteractions.length, 0);
  assert.match(t2.turns[0].blocks[0].markdown, /^\*\*已跳过的选项\*\*/);

  // C) GENERIC(ask_question) 正常有答复 -> 勾选 [x]，不弹出卡片
  const genericAnsweredStep = {
    type: 'CORTEX_STEP_TYPE_GENERIC',
    status: 'CORTEX_STEP_STATUS_DONE',
    metadata: { toolCall: { name: 'ask_question' } },
    generic: {
      args: { questions: genericQuestions },
      result: { result: 'A1: (Recommended) /home/libo/work/agv-panel\nA2: (Recommended) 宿主机监控, GoNavi' },
    },
  };
  const tlDone = createTimelineWithSteps([
    { type: 'CORTEX_STEP_TYPE_USER_INPUT', userInput: { items: [{ text: '问我' }] } },
    genericAnsweredStep,
  ]);
  const t3 = await tlDone.getThreadV2({}, 'cid-ask-test', { skipSideQuestions: true, skipSwarmSiblings: true });
  assert.equal(t3.pendingInteractions.length, 0);
  assert.match(t3.turns[0].blocks[0].markdown, /^\*\*已确认的选项\*\*/);
  assert.match(t3.turns[0].blocks[0].markdown, /- \[x\] \(Recommended\) \/home\/libo\/work\/agv-panel/);
  assert.match(t3.turns[0].blocks[0].markdown, /- \[x\] \(Recommended\) 宿主机监控/);
  assert.match(t3.turns[0].blocks[0].markdown, /- \[x\] GoNavi/);
});

test('respondAsk: 原生提交、input not registered 降级与 GENERIC(DONE) 结构化回复全路径覆盖', async () => {
  const qs = [
    {
      question: '仓库位置？',
      options: [{ id: 'a', text: '/home/libo/work/agv-panel' }, { id: 'b', text: '/home/libo/work/agv-panel-go' }],
    },
    {
      question: '核心模块？',
      is_multi_select: true,
      options: ['监控', '托管', 'GoNavi'],
    },
  ];

  // 1) 原生等待成功（含单选 + 自定义补充共存；使用真实 trajectoryId 且扁平传递 oneof askQuestion）
  const nativeCalls = [];
  const cfgNative = createMockCfg(async (method, body) => {
    nativeCalls.push({ method, body });
    if (method === 'GetCascadeTrajectorySteps') {
      return {
        steps: [{
          type: 'CORTEX_STEP_TYPE_ASK_QUESTION',
          status: 'CORTEX_STEP_STATUS_WAITING',
          metadata: { sourceTrajectoryStepInfo: { trajectoryId: 'traj-real-1', stepIndex: 5, cascadeId: 'cid-1' } },
          askQuestion: { questions: qs },
        }],
      };
    }
    return {};
  });
  const rNative = await respondAsk(cfgNative, 'cid-1|5', {
    q0: ['/home/libo/work/agv-panel', '稍后绑 GitLab'],
    q1: ['监控', '托管'],
  }, { expectedCascadeId: 'cid-1' });
  assert.equal(rNative.mode, 'native');
  assert.equal(rNative.answered, 2);
  const rpcCall = nativeCalls.find(c => c.method === 'HandleCascadeUserInteraction');
  assert.ok(rpcCall);
  assert.equal(rpcCall.body.cascadeId, 'cid-1');
  assert.equal(rpcCall.body.interaction.trajectoryId, 'traj-real-1');
  assert.equal(rpcCall.body.interaction.stepIndex, 5);
  assert.equal(rpcCall.body.interaction.interaction, undefined, 'oneof askQuestion 必须扁平挂载在 interaction 上，禁止双重嵌套');
  assert.deepEqual(rpcCall.body.interaction.askQuestion.responses[0].selectedOptionIds, ['a']);
  assert.equal(rpcCall.body.interaction.askQuestion.responses[0].writeInResponse, '稍后绑 GitLab');
  assert.deepEqual(rpcCall.body.interaction.askQuestion.responses[1].selectedOptionIds, ['0', '1']);

  // 1b) 步骤缺少 sourceTrajectoryStepInfo 时，自动从 GetAllCascadeTrajectories 摘要读取 trajectoryId
  const summaryCalls = [];
  const cfgSummaryTraj = createMockCfg(async (method, body) => {
    summaryCalls.push({ method, body });
    if (method === 'GetCascadeTrajectorySteps') {
      return { steps: [{ type: 'CORTEX_STEP_TYPE_ASK_QUESTION', status: 'CORTEX_STEP_STATUS_WAITING', askQuestion: { questions: qs } }] };
    }
    if (method === 'GetAllCascadeTrajectories') {
      return { trajectorySummaries: { 'cid-1b': { trajectoryId: 'traj-from-summary' } } };
    }
    return {};
  });
  const rSummary = await respondAsk(cfgSummaryTraj, 'cid-1b|9', {
    q0: '/home/libo/work/agv-panel',
  }, { expectedCascadeId: 'cid-1b' });
  assert.equal(rSummary.mode, 'native');
  const sumRpc = summaryCalls.find(c => c.method === 'HandleCascadeUserInteraction');
  assert.equal(sumRpc.body.interaction.trajectoryId, 'traj-from-summary');
  assert.equal(sumRpc.body.interaction.stepIndex, 9);

  // 2) 原生报 input not registered -> 自动回退 SendUserCascadeMessage
  const fbCalls = [];
  const cfgFb = createMockCfg(async (method, body) => {
    fbCalls.push({ method, body });
    if (method === 'GetCascadeTrajectorySteps') {
      return { steps: [{ type: 'CORTEX_STEP_TYPE_ASK_QUESTION', status: 'CORTEX_STEP_STATUS_WAITING', askQuestion: { questions: qs } }] };
    }
    if (method === 'HandleCascadeUserInteraction') {
      throw new Error('RPC HandleCascadeUserInteraction → HTTP 400: input not registered');
    }
    return {};
  });
  const rFb = await respondAsk(cfgFb, 'cid-2|7', {
    q0: '/home/libo/work/agv-panel',
    q1: ['监控', 'GoNavi', '外加日志归档'],
  }, { expectedCascadeId: 'cid-2' });
  assert.equal(rFb.mode, 'message_fallback');
  assert.equal(rFb.answered, 2);
  const sentMsg = fbCalls.find(c => c.method === 'SendUserCascadeMessage');
  assert.ok(sentMsg);
  const sentText = sentMsg.body.items[0].text;
  assert.match(sentText, /我的选择如下：/);
  assert.match(sentText, /1\. 仓库位置？：\/home\/libo\/work\/agv-panel/);
  assert.match(sentText, /2\. 核心模块？：监控；GoNavi；补充：外加日志归档/);

  // 3) Antigravity 2.x GENERIC(ask_question) 自动跳过 (DONE) -> 直接走结构化回复，不调 HandleCascadeUserInteraction
  const genCalls = [];
  const cfgGen = createMockCfg(async (method, body) => {
    genCalls.push({ method, body });
    if (method === 'GetCascadeTrajectorySteps') {
      return {
        steps: [{
          type: 'CORTEX_STEP_TYPE_GENERIC',
          status: 'CORTEX_STEP_STATUS_DONE',
          metadata: { toolCall: { name: 'ask_question' } },
          generic: {
            args: { questions: JSON.stringify(qs) },
            result: { result: 'A1: \nA2: ' },
          },
        }],
      };
    }
    return {};
  });
  assert.ok(extractAskStepData({
    type: 'CORTEX_STEP_TYPE_GENERIC',
    metadata: { toolCall: { name: 'ask_question' } },
    generic: { args: { questions: JSON.stringify(qs) } },
  }));
  const rGen = await respondAsk(cfgGen, 'cid-3|344', {
    q0: '/home/libo/work/agv-panel-go',
    q1: '',
  }, { expectedCascadeId: 'cid-3', mode: 'reply' });
  assert.equal(rGen.mode, 'message_fallback');
  assert.equal(rGen.answered, 1);
  assert.equal(genCalls.some(c => c.method === 'HandleCascadeUserInteraction'), false);
  const genSent = genCalls.find(c => c.method === 'SendUserCascadeMessage');
  assert.ok(genSent);
  assert.match(genSent.body.items[0].text, /1\. 仓库位置？：\/home\/libo\/work\/agv-panel-go/);
  assert.match(genSent.body.items[0].text, /2\. 核心模块？：（未选择 \/ 按默认）/);

  // 4) 空提交拦截与路由级鉴权/校验
  await assert.rejects(
    () => respondAsk(cfgGen, 'cid-3|344', { q0: '', q1: [] }, { expectedCascadeId: 'cid-3', mode: 'reply' }),
    err => err.statusCode === 400 && /至少选择/.test(err.message)
  );
  await assert.rejects(
    () => respondAsk(cfgGen, 'other-cid|344', { q0: 'a' }, { expectedCascadeId: 'cid-3' }),
    err => err.statusCode === 400 && /不匹配/.test(err.message)
  );

  const { req, res, done } = makeMockReqRes('POST', '/api/v2/threads/cid-3/respond', {
    approvalId: 'cid-3|344',
    answers: { q0: '/home/libo/work/agv-panel' },
    mode: 'reply',
  });
  await handleV2Route(req, res, cfgGen, '/api/v2/threads/cid-3/respond', new URL('http://localhost/api/v2/threads/cid-3/respond'), { role: 'full' });
  const httpOut = await done;
  assert.equal(httpOut.status, 200);
  const parsed = JSON.parse(httpOut.body);
  assert.equal(parsed.mode, 'message_fallback');
  assert.equal(parsed.answered, 1);

  // 只读角色禁止提交
  const roCall = makeMockReqRes('POST', '/api/v2/threads/cid-3/respond', {
    approvalId: 'cid-3|344',
    answers: { q0: '/home/libo/work/agv-panel' },
    mode: 'reply',
  });
  await handleV2Route(roCall.req, roCall.res, cfgGen, '/api/v2/threads/cid-3/respond', new URL('http://localhost/api/v2/threads/cid-3/respond'), { role: 'readonly' });
  const roOut = await roCall.done;
  assert.equal(roOut.status, 403);

  // formatAskAnswersMessage 单题直出格式
  const singleBuilt = buildAskResponses([qs[0]], { q0: '/home/libo/work/agv-panel' });
  assert.equal(formatAskAnswersMessage(singleBuilt.map(x => x.summary)), '仓库位置？：/home/libo/work/agv-panel');
});

test('applyPermission: 极速模式(full-access) 放行命令与关闭沙箱，但保持 autoAllowAllInteractions=false 避免空答跳过 ask_question', () => {
  const { applyPermission } = require('../agy-bridge');
  const conf = {
    plannerConfig: {
      toolConfig: {
        autoAllowAllInteractions: true,
        runCommand: { enableTerminalSandbox: true, autoCommandConfig: {} },
        permissionConfig: { effectiveGrants: { allow: ['read_file(*)'], deny: ['command(*)'] } },
      },
    },
  };
  applyPermission(conf, 'full-access');
  const tc = conf.plannerConfig.toolConfig;
  assert.equal(tc.autoAllowAllInteractions, false);
  assert.equal(tc.permissionConfig.effectivePermissionPreset, 'AGENT_PERMISSION_PRESET_TURBO');
  assert.equal(tc.runCommand.autoCommandConfig.autoExecutionPolicy, 'CASCADE_COMMANDS_AUTO_EXECUTION_EAGER');
  assert.equal(tc.runCommand.enableTerminalSandbox, false);
  assert.ok(tc.permissionConfig.effectiveGrants.allow.includes('command(*)'));
  assert.ok(tc.permissionConfig.effectiveGrants.allow.includes('unsandboxed(*)'));
});

test('studio-app.js 与 studio.css: 移动端选项卡片支持滚动上限、折叠、原地选中与推荐标签', () => {
  const css = fs.readFileSync(path.join(WEB_DIR, 'studio.css'), 'utf8');
  const appJs = fs.readFileSync(path.join(WEB_DIR, 'studio-app.js'), 'utf8');

  assert.doesNotThrow(() => new vm.Script(appJs, { filename: 'studio-app.js' }));

  // CSS 移动端滚动、全宽触控与 Token 规范
  assert.match(css, /\.ask-card\s*\{[\s\S]*max-height:\s*min\(56vh,\s*520px\)/);
  assert.match(css, /\.ask-card-body\s*\{[\s\S]*overflow-y:\s*auto/);
  assert.match(css, /@media\s*\(max-width:\s*860px\)[\s\S]*\.ask-card\s*\{[^}]*max-height:\s*min\(58dvh,\s*460px\)/);
  assert.match(css, /@media\s*\(max-width:\s*860px\)[\s\S]*\.ask-options\s*\{[^}]*flex-direction:\s*column/);
  assert.match(css, /@media\s*\(max-width:\s*860px\)[\s\S]*\.ask-opt-btn\s*\{[^}]*width:\s*100%[^}]*min-height:\s*40px/);
  assert.doesNotMatch(css, /var\(--(?:surface|bg-elev|muted|danger)\b/);

  // 关键函数与交互逻辑存在
  for (const sym of [
    'collapsedInteractions',
    'dismissedInteractions',
    'function getVisiblePendingInteractions(',
    'function formatAskOptionLabelHtml(',
    'function syncInteractionCardUi(',
    'function setInteractionStep(',
    'data-toggle-inter-collapse',
    'data-dismiss-inter',
    'data-ask-step-prev',
    'data-ask-step-next',
    'data-ask-step-goto',
    'ask-stepper',
    '已按所选选项发送回复',
  ]) {
    assert.ok(appJs.includes(sym), `studio-app.js 缺少 ${sym}`);
  }
  assert.match(css, /\.ask-stepper\s*\{/);
  assert.match(css, /\.ask-step-pill\.is-answered\s+\.ask-step-dot\s*\{/);
  assert.match(css, /\.ask-actions\.is-wizard\s*\{/);

  // 点击选项按钮走原地更新 syncInteractionCardUi，而不是销毁重建整个 dock
  const clickIdx = appJs.indexOf("const optBtn = ev.target.closest('[data-inter-id][data-qkey][data-val]');");
  assert.notEqual(clickIdx, -1);
  const clickSlice = appJs.slice(clickIdx, clickIdx + 700);
  assert.ok(clickSlice.includes('syncInteractionCardUi(id)'));
  assert.ok(!clickSlice.includes('renderInteractionDock('), '点击选项不应销毁重建整个 interaction-dock');
});

test('timeline-v2: 轨迹未携带权限预设时全局默认极速模式(full-access)，不再错误退回自动(auto)', async () => {
  const engine = createTimelineWithSteps(
    [{ type: 'CORTEX_STEP_TYPE_USER_INPUT', status: 'CORTEX_STEP_STATUS_DONE', userInput: { items: [{ text: 'hi' }] } }],
    { cascadeId: 'cid-default-turbo' }
  );
  const cfg = { port: 1, csrf: 't', token: 'k', host: '127.0.0.1' };
  const t = await engine.getThreadV2(cfg, 'cid-default-turbo', { skipSideQuestions: true });
  assert.equal(t.permissionMode, 'full-access');
});
