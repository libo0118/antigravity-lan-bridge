'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const { createTimelineV2 } = require('../timeline-v2.js');

const ENUM_MAP = {
  MODEL_PLACEHOLDER_M427: 'gemini-4-carbon-high',
  MODEL_PLACEHOLDER_M528: 'gemini-4-neon-xhigh',
  MODEL_PLACEHOLDER_M1: 'gemini-4-hydrogen-high',
};

function makeDiffStep(filePath, lineCount, bodyChar = 'x', stepAt = '2026-11-25T10:00:00Z') {
  const lines = Array.from({ length: lineCount }, (_, i) => ({
    type: 'UNIFIED_DIFF_LINE_TYPE_INSERT',
    text: `const line_${i} = "${bodyChar.repeat(80)}";`,
  }));
  return {
    type: 'CORTEX_STEP_TYPE_CODE_ACTION',
    status: 'CORTEX_STEP_STATUS_DONE',
    metadata: { createdAt: stepAt, completedAt: stepAt, generatorModel: 'MODEL_PLACEHOLDER_M427' },
    codeAction: {
      actionResult: {
        edit: {
          absoluteUri: `file:///${filePath}`,
          diff: { unifiedDiff: { lines } },
        },
      },
      diffStats: { additions: lineCount, deletions: 0 },
    },
  };
}

function makeSimpleSteps(total, opts = {}) {
  const model = opts.generatorModel !== undefined ? opts.generatorModel : 'MODEL_PLACEHOLDER_M427';
  return Array.from({ length: total }, (_, i) => ({
    type: 'CORTEX_STEP_TYPE_GENERIC',
    status: 'CORTEX_STEP_STATUS_DONE',
    metadata: {
      createdAt: '2026-11-25T10:00:00Z',
      completedAt: '2026-11-25T10:00:01Z',
      ...(model ? { generatorModel: model } : {}),
      toolCall: { name: 'read_file' },
    },
    generic: {
      args: { Path: `/repo/file_${i}.js` },
      result: {
        result: `content_${i}`,
        stepRenderInfo: { titlePrefix: 'Analyzed', title: `file_${i}.js` },
      },
    },
  }));
}

function createHarness(overrides = {}) {
  const calls = {
    rpc: [],
    resolveSideQuestionMeta: 0,
    getSwarmSummary: 0,
    getSwarmMembers: 0,
    sessionIndex: 0,
    goneMarked: [],
  };
  const cfg = { test: true };
  const engine = createTimelineV2({
    lsRpc: async (_cfg, method, body) => {
      calls.rpc.push({ method, body });
      if (overrides.onRpc) return overrides.onRpc(method, body);
      return {};
    },
    sessionIndex: async () => {
      calls.sessionIndex += 1;
      return overrides.index || [];
    },
    readProjects: () => [],
    projectForPath: () => null,
    modelTable: async () => [],
    baseById: id => (id ? { id, label: id } : null),
    nameOfEnum: e => ENUM_MAP[e] || null,
    modelBaseOf: s => (s ? String(s).replace(/-(none|minimal|low|medium|high|xhigh|max|ultra)$/i, '') : null),
    effortOf: s => {
      const m = /-(none|minimal|low|medium|high|xhigh|max|ultra)$/i.exec(String(s || ''));
      return m ? m[1].toLowerCase() : null;
    },
    familyOfModel: s => String(s || ''),
    ORCH_BY_FAMILY: {},
    PRESET_TO_MODE: { PERMISSION_PRESET_FULL: 'full-access', PERMISSION_PRESET_READONLY: 'read-only' },
    prefsMap: () => ({}),
    photoAttachment: (inline, mime, name, uri, thumb) => ({
      name, mime, fullUrl: inline ? `data:${mime};base64,${inline}` : (uri || ''), thumbUrl: thumb || '', isImage: true, size: 128,
    }),
    uriToPath: u => String(u || '').replace(/^file:\/\/\//, ''),
    shortPath: u => String(u || ''),
    readUri: () => '',
    prettyJson: (v, max = 3000) => {
      const s = typeof v === 'string' ? v : JSON.stringify(v);
      return s.length > max ? `${s.slice(0, max)}…` : s;
    },
    textOf: (v, max = 4000) => {
      const s = v == null ? '' : String(v);
      return s.length > max ? `${s.slice(0, max)}…` : s;
    },
    cmdPurpose: () => '',
    humanErrorText: e => String(e || ''),
    shortTitle: s => String(s || '').slice(0, 60),
    toMs: v => (v ? Date.parse(v) || 0 : 0),
    goneMark: id => calls.goneMarked.push(id),
    goneHas: () => false,
    childMeta: async () => ({ role: '', typeName: '', createdAt: null }),
    resolveSideQuestionMeta: async () => {
      calls.resolveSideQuestionMeta += 1;
      return { parentId: 'main-1', forkStepIndex: 5, title: '侧问' };
    },
    listBackgroundTasks: async () => ({ ok: true, tasks: [] }),
    getSwarmSummary: () => {
      calls.getSwarmSummary += 1;
      return { exists: true, id: 'sw-1', head: 10, activeCount: 1, memberCount: 11 };
    },
    getSwarmMembers: () => {
      calls.getSwarmMembers += 1;
      return new Map([
        ['sib-1', { name: 'sibling-1', status: 'waiting', killed: false }],
        ['sib-2', { name: 'sibling-2', status: 'working', killed: false }],
      ]);
    },
    log: () => {},
  });
  return { engine, cfg, calls };
}

test('getSubagentThreadV2: 默认 tailSteps=200、跳过侧问/同级 Swarm、923/1739 步分页与 range 准确', async () => {
  const steps923 = makeSimpleSteps(923);
  const steps1739 = makeSimpleSteps(1739);
  const store = { 'sub-923': steps923, 'sub-1739': steps1739 };
  const sideQuestionsInIdx = Array.from({ length: 9 }, (_, i) => ({
    id: `sq-${i}`, isSideQuestion: true, stepCount: 300, running: false,
  }));
  const { engine, cfg, calls } = createHarness({
    index: [
      { id: 'main-1', isSub: false, stepCount: 1800, running: false, title: '主会话' },
      { id: 'sub-923', parentId: 'main-1', rootId: 'main-1', isSub: true, stepCount: 923, running: false, title: 'monitor-2' },
      { id: 'sub-1739', parentId: 'main-1', rootId: 'main-1', isSub: true, stepCount: 1739, running: false, title: 'hmi-author-2' },
      { id: 'helper-of-923', parentId: 'sub-923', rootId: 'main-1', isSub: true, stepCount: 12, running: false, agentName: 'helper-1' },
      ...sideQuestionsInIdx,
    ],
    onRpc: async (method, body) => {
      if (method === 'GetCascadeTrajectorySteps') {
        const all = store[body.cascadeId] || [];
        const off = Number(body.stepOffset) || 0;
        const sliced = body.limit ? all.slice(off, off + body.limit) : all.slice(off);
        return { steps: sliced };
      }
      return {};
    },
  });

  // 1) 923 步子代理冷开：默认仅拉尾部 200 步（offset=723），零侧问/零 Swarm 摘要/零同级混入/零 GetCascadeTrajectory
  const t923 = await engine.getSubagentThreadV2(cfg, 'sub-923');
  assert.equal(t923.isSubagentDetail, true);
  assert.deepEqual(t923.range, {
    loadedFrom: 723, loadedTo: 923, totalSteps: 923, hasEarlier: true, hasMore: true,
  });
  assert.equal(calls.resolveSideQuestionMeta, 0);
  assert.equal(calls.getSwarmSummary, 0);
  assert.equal(calls.getSwarmMembers, 0);
  assert.deepEqual(t923.sideQuestions, []);
  assert.equal(t923.swarm, null);
  assert.deepEqual(t923.subagents.map(s => s.id), ['helper-of-923']);
  assert.equal(calls.rpc.filter(c => c.method === 'GetCascadeTrajectory').length, 0);
  assert.equal(calls.rpc.filter(c => c.method === 'GetConversationMetadata').length, 0);
  assert.equal(calls.rpc[0].method, 'GetCascadeTrajectorySteps');
  assert.equal(calls.rpc[0].body.stepOffset, 723);
  assert.equal(t923.model, 'gemini-4-carbon');
  assert.equal(t923.effort, 'high');

  // 2) 1739 步子代理默认 + beforeStep 连续翻页 + 触顶 hasMore=false
  calls.rpc.length = 0;
  const p1 = await engine.getSubagentThreadV2(cfg, 'sub-1739');
  assert.deepEqual(p1.range, {
    loadedFrom: 1539, loadedTo: 1739, totalSteps: 1739, hasEarlier: true, hasMore: true,
  });
  assert.equal(calls.rpc.length, 1);
  assert.equal(calls.rpc[0].body.stepOffset, 1539);

  calls.rpc.length = 0;
  const p2 = await engine.getSubagentThreadV2(cfg, 'sub-1739', { beforeStep: 1539, tailSteps: 200 });
  assert.deepEqual(p2.range, {
    loadedFrom: 1339, loadedTo: 1739, totalSteps: 1739, hasEarlier: true, hasMore: true,
  });
  // 向上翻页应跳过冗余尾刷新，仅发 1 次 LS RPC
  assert.equal(calls.rpc.length, 1);
  assert.equal(calls.rpc[0].body.stepOffset, 1339);

  const pTop = await engine.getSubagentThreadV2(cfg, 'sub-1739', { beforeStep: 150, tailSteps: 200 });
  assert.deepEqual(pTop.range, {
    loadedFrom: 0, loadedTo: 1739, totalSteps: 1739, hasEarlier: false, hasMore: false,
  });

  // 3) tailSteps 边界 clamp（20..1200）及 fromStep/beforeStep/maxSteps 组合
  const clampedMin = await engine.getSubagentThreadV2(cfg, 'sub-1739', { tailSteps: 5 });
  assert.equal(clampedMin.range.loadedTo - clampedMin.range.loadedFrom, 20);
  const clampedMax = await engine.getSubagentThreadV2(cfg, 'sub-1739', { tailSteps: 9999 });
  assert.equal(clampedMax.range.loadedTo - clampedMax.range.loadedFrom, 1200);
  const bounded = await engine.getThreadV2(cfg, 'sub-1739', { fromStep: 500, beforeStep: 700, skipSideQuestions: true });
  assert.deepEqual(bounded.range, {
    loadedFrom: 500, loadedTo: 700, totalSteps: 1739, hasEarlier: true, hasMore: true,
  });
  const capped = await engine.getThreadV2(cfg, 'sub-1739', { fromStep: 500, maxSteps: 300, skipSideQuestions: true });
  assert.deepEqual(capped.range, {
    loadedFrom: 500, loadedTo: 800, totalSteps: 1739, hasEarlier: true, hasMore: true,
  });
  const overBefore = await engine.getSubagentThreadV2(cfg, 'sub-923', { beforeStep: 5000, tailSteps: 200 });
  assert.deepEqual(overBefore.range, {
    loadedFrom: 723, loadedTo: 923, totalSteps: 923, hasEarlier: true, hasMore: true,
  });
});

test('resolveModelAndConfig: 优先步尾元数据与 GetConversationMetadata，绝不调用 GetCascadeTrajectory', async () => {
  const stepsMain = makeSimpleSteps(40, { generatorModel: null });
  const stepsSubModel = makeSimpleSteps(30, { generatorModel: 'gemini-4-neon-xhigh' });
  const stepsSubNoModel = makeSimpleSteps(25, { generatorModel: null });
  const store = { 'main-cfg': stepsMain, 'sub-tail': stepsSubModel, 'sub-meta': stepsSubNoModel };
  const { engine, cfg, calls } = createHarness({
    index: [
      { id: 'main-cfg', stepCount: 40, running: false, lastUserInputStepIndex: 0 },
      { id: 'sub-tail', isSub: true, stepCount: 30, running: false },
      { id: 'sub-meta', isSub: true, stepCount: 25, running: false },
    ],
    onRpc: async (method, body) => {
      if (method === 'GetCascadeTrajectorySteps') {
        const all = store[body.cascadeId] || [];
        return { steps: all.slice(Number(body.stepOffset) || 0) };
      }
      if (method === 'GetConversationMetadata') {
        if (body.conversationId === 'main-cfg') {
          return {
            staticConfig: {
              cascadeConfig: {
                plannerConfig: {
                  planModel: 'MODEL_PLACEHOLDER_M528',
                  toolConfig: { permissionConfig: { effectivePermissionPreset: 'PERMISSION_PRESET_FULL' } },
                },
              },
            },
          };
        }
        if (body.conversationId === 'sub-meta') {
          return { metadata: { subagentSpec: { model: 'MODEL_PLACEHOLDER_M1' } } };
        }
      }
      if (method === 'GetCascadeTrajectory') {
        throw new Error('不应回落调用 15MB GetCascadeTrajectory');
      }
      return {};
    },
  });

  // 1) 主会话无 USER_INPUT 时走轻量 GetConversationMetadata 并缓存
  const m1 = await engine.getThreadV2(cfg, 'main-cfg', { skipSideQuestions: true });
  assert.equal(m1.model, 'gemini-4-neon');
  assert.equal(m1.effort, 'xhigh');
  assert.equal(m1.permissionMode, 'full-access');
  assert.equal(calls.rpc.filter(c => c.method === 'GetConversationMetadata').length, 1);
  assert.equal(calls.rpc.filter(c => c.method === 'GetCascadeTrajectory').length, 0);

  // 第二次走 entry.modelMeta 缓存，不再调 GetConversationMetadata
  await engine.getThreadV2(cfg, 'main-cfg', { skipSideQuestions: true });
  assert.equal(calls.rpc.filter(c => c.method === 'GetConversationMetadata').length, 1);

  // 2) 子代理步尾自带 generatorModel 字符串时零元数据 RPC 直接解析
  calls.rpc.length = 0;
  const sTail = await engine.getSubagentThreadV2(cfg, 'sub-tail');
  assert.equal(sTail.model, 'gemini-4-neon');
  assert.equal(sTail.effort, 'xhigh');
  assert.equal(calls.rpc.filter(c => c.method === 'GetConversationMetadata').length, 0);

  // 3) 子代理步尾无模型时仅调轻量 GetConversationMetadata
  calls.rpc.length = 0;
  const sMeta = await engine.getSubagentThreadV2(cfg, 'sub-meta');
  assert.equal(sMeta.model, 'gemini-4-hydrogen');
  assert.equal(sMeta.effort, 'high');
  assert.equal(calls.rpc.filter(c => c.method === 'GetConversationMetadata').length, 1);
  assert.equal(calls.rpc.filter(c => c.method === 'GetCascadeTrajectory').length, 0);
});

test('in-flight 并发去重: 同参并发合并 1 次执行、异参同切片共享步骤 RPC、异常自动清理', async () => {
  const steps = makeSimpleSteps(260);
  let failOnce = false;
  let stepRpcCount = 0;
  const { engine, cfg, calls } = createHarness({
    index: [{ id: 'sub-dedup', isSub: true, stepCount: 260, running: false }],
    onRpc: async (method, body) => {
      if (method === 'GetCascadeTrajectorySteps') {
        stepRpcCount += 1;
        await new Promise(r => setTimeout(r, 25));
        if (failOnce) throw new Error('LS temporary error');
        return { steps: steps.slice(Number(body.stepOffset) || 0) };
      }
      return {};
    },
  });

  // 1) 5 路同参并发 getSubagentThreadV2 -> 仅 1 次 sessionIndex + 1 次 LS Steps RPC
  const results = await Promise.all(
    Array.from({ length: 5 }, () => engine.getSubagentThreadV2(cfg, 'sub-dedup'))
  );
  assert.equal(stepRpcCount, 1);
  assert.equal(calls.sessionIndex, 1);
  for (const r of results) assert.strictEqual(r, results[0]);
  assert.equal(engine.INFLIGHT_THREAD.size, 0);
  assert.equal(engine.INFLIGHT_STEP_SLICE.size, 0);

  // 2) compact=true 与 compact=false 同时请求同一区间 -> INFLIGHT_THREAD 分开，但 INFLIGHT_STEP_SLICE 共享 1 次步骤 RPC
  stepRpcCount = 0;
  const [cTrue, cFalse] = await Promise.all([
    engine.getSubagentThreadV2(cfg, 'sub-dedup', { compact: true }),
    engine.getSubagentThreadV2(cfg, 'sub-dedup', { compact: false }),
  ]);
  assert.notStrictEqual(cTrue, cFalse);
  assert.equal(stepRpcCount, 1);
  assert.equal(engine.INFLIGHT_THREAD.size, 0);
  assert.equal(engine.INFLIGHT_STEP_SLICE.size, 0);

  // 3) 失败时所有并发等待方收到异常，且 in-flight Map 自动清空、后续重试恢复正常
  failOnce = true;
  const settled = await Promise.allSettled([
    engine.getSubagentThreadV2(cfg, 'sub-dedup', { tailSteps: 100 }),
    engine.getSubagentThreadV2(cfg, 'sub-dedup', { tailSteps: 100 }),
  ]);
  assert.equal(settled[0].status, 'rejected');
  assert.equal(settled[1].status, 'rejected');
  assert.equal(engine.INFLIGHT_THREAD.size, 0);
  assert.equal(engine.INFLIGHT_STEP_SLICE.size, 0);

  failOnce = false;
  const recovered = await engine.getSubagentThreadV2(cfg, 'sub-dedup', { tailSteps: 100 });
  assert.equal(recovered.range.loadedTo - recovered.range.loadedFrom, 100);
});

test('compact 模式: 折叠步截断标记、3x Diff 去重、多轮同文件覆盖与不复制 Base64 缩略图', async () => {
  const longCmd = 'echo ' + 'c'.repeat(1500);
  const longCmdOut = 'O'.repeat(1200);
  const longMcpIn = JSON.stringify({ payload: 'i'.repeat(1400) });
  const longMcpOut = 'M'.repeat(900);
  const longThinking = 'T'.repeat(1000);
  const longAssistant = 'A'.repeat(3000);
  const steps = [
    {
      type: 'CORTEX_STEP_TYPE_USER_INPUT',
      metadata: { createdAt: '2026-11-25T10:00:00Z' },
      userInput: { userResponse: '第一轮' },
    },
    makeDiffStep('repo/b.js', 5, 's', '2026-11-25T10:00:01Z'),
    {
      type: 'CORTEX_STEP_TYPE_USER_INPUT',
      metadata: { createdAt: '2026-11-25T10:01:00Z' },
      userInput: { userResponse: '第二轮' },
    },
    {
      type: 'CORTEX_STEP_TYPE_RUN_COMMAND',
      status: 'CORTEX_STEP_STATUS_DONE',
      metadata: { createdAt: '2026-11-25T10:01:01Z', completedAt: '2026-11-25T10:01:02Z', generatorModel: 'MODEL_PLACEHOLDER_M427' },
      runCommand: { commandLine: longCmd, combinedOutput: longCmdOut, exitCode: 0, cwd: '/repo' },
    },
    {
      type: 'CORTEX_STEP_TYPE_MCP_TOOL',
      status: 'CORTEX_STEP_STATUS_DONE',
      metadata: { createdAt: '2026-11-25T10:01:03Z', completedAt: '2026-11-25T10:01:04Z' },
      mcpTool: { serverName: 'srv', toolCall: { name: 'query', argumentsJson: longMcpIn }, resultString: longMcpOut },
    },
    makeDiffStep('repo/a.js', 30, 'a', '2026-11-25T10:01:05Z'), // ~2900 chars (>2000, <=4096)
    makeDiffStep('repo/b.js', 60, 'b', '2026-11-25T10:01:06Z'), // ~5800 chars (>4096)
    {
      type: 'CORTEX_STEP_TYPE_VIEW_FILE',
      status: 'CORTEX_STEP_STATUS_DONE',
      metadata: { createdAt: '2026-11-25T10:01:07Z' },
      viewFile: {
        absolutePathUri: 'file:///repo/shot.png',
        mediaData: { inlineData: 'AAAA', mimeType: 'image/png' },
      },
    },
    {
      type: 'CORTEX_STEP_TYPE_PLANNER_RESPONSE',
      status: 'CORTEX_STEP_STATUS_DONE',
      metadata: { createdAt: '2026-11-25T10:01:08Z', completedAt: '2026-11-25T10:01:09Z' },
      plannerResponse: { thinking: longThinking, response: longAssistant },
    },
  ];
  const { engine, cfg } = createHarness({
    index: [{ id: 'thr-compact', stepCount: steps.length, running: false }],
    onRpc: async (method, body) => (method === 'GetCascadeTrajectorySteps' ? { steps: steps.slice(Number(body.stepOffset) || 0) } : {}),
  });

  // 默认 compact=true
  const cThread = await engine.getThreadV2(cfg, 'thr-compact', { skipSideQuestions: true });
  const t2 = cThread.turns[1];
  const wgSteps = t2.blocks.filter(b => b.type === 'workGroup').flatMap(b => b.steps);
  const cmdStep = wgSteps.find(s => s.kind === 'command');
  const mcpStep = wgSteps.find(s => s.kind === 'mcp');
  const editA = wgSteps.find(s => s.kind === 'edit' && s.title === 'a.js');
  const editB = wgSteps.find(s => s.kind === 'edit' && s.title === 'b.js');
  const thinkStep = wgSteps.find(s => s.kind === 'thinking');
  const imgBlk = t2.blocks.find(b => b.type === 'imageView');
  const asstBlk = t2.blocks.find(b => b.type === 'assistant');

  assert.equal(cmdStep.output.length, 512);
  assert.equal(cmdStep.outputTruncated, true);
  assert.equal(cmdStep.outputTotalChars, 1200);
  assert.equal(cmdStep.command.length, 1024);
  assert.equal(cmdStep.detailTruncated, true);

  assert.equal(mcpStep.input.length, 1024);
  assert.equal(mcpStep.detailTruncated, true);
  assert.equal(mcpStep.output.length, 512);
  assert.equal(mcpStep.outputTruncated, true);
  assert.equal(mcpStep.outputTotalChars, 900);

  assert.equal(thinkStep.output.length, 512);
  assert.equal(thinkStep.outputTruncated, true);
  assert.equal(thinkStep.outputTotalChars, 1000);
  assert.equal(asstBlk.markdown.length, 3000);

  // 中等 diff (>2000, <=4096): step.diff 清空，turn.fileChanges / allFileChanges 保留
  assert.equal(editA.diff, '');
  assert.equal(editA.diffTruncated, true);
  assert.ok(editA.diffTotalChars > 2000 && editA.diffTotalChars <= 4096);
  assert.equal(editA.additions, 30);
  const fcA = t2.fileChanges.files.find(f => f.path === 'repo/a.js');
  assert.ok(fcA.diff.length > 2000 && !fcA.diffTruncated);

  // 超大 diff (>4096): step.diff / turn.fileChanges / allFileChanges 均清空并标 diffTruncated + stepIndex
  assert.equal(editB.diff, '');
  assert.equal(editB.diffTruncated, true);
  assert.ok(editB.diffTotalChars > 4096);
  const fcB = t2.fileChanges.files.find(f => f.path === 'repo/b.js');
  assert.equal(fcB.diff, '');
  assert.equal(fcB.diffTruncated, true);
  assert.equal(fcB.stepIndex, 6);
  const allB = cThread.allFileChanges.find(f => f.path === 'repo/b.js');
  assert.equal(allB.diff, '');
  assert.equal(allB.diffTruncated, true);
  assert.equal(allB.stepIndex, 6);
  assert.equal(allB.additions, 65);

  // data: Base64 图片不复制到 thumbUrl
  assert.ok(imgBlk.attachment.fullUrl.startsWith('data:image/png;base64,'));
  assert.equal(imgBlk.attachment.thumbUrl, '');

  // compact=false 保持全量无截断
  const fullThread = await engine.getThreadV2(cfg, 'thr-compact', { skipSideQuestions: true, compact: false });
  const fullSteps = fullThread.turns[1].blocks.filter(b => b.type === 'workGroup').flatMap(b => b.steps);
  const fullCmd = fullSteps.find(s => s.kind === 'command');
  const fullEditB = fullSteps.find(s => s.kind === 'edit' && s.title === 'b.js');
  assert.equal(fullCmd.output.length, 1200);
  assert.equal(fullCmd.outputTruncated, undefined);
  assert.equal(fullCmd.command.length, longCmd.length);
  assert.ok(fullEditB.diff.length > 4096);
  assert.equal(fullEditB.diffTruncated, undefined);
  assert.ok(fullThread.allFileChanges.find(f => f.path === 'repo/b.js').diff.length > 4096);
});

test('getStepDetailV2: 缓存零 RPC 命中、未命中单步回源、HTTP 400 降级及边界错误码', async () => {
  const longCmd = 'node ' + 'x'.repeat(1500);
  const longOut = 'R'.repeat(1800);
  const longThink = 'K'.repeat(1400);
  const steps = [
    {
      type: 'CORTEX_STEP_TYPE_RUN_COMMAND',
      status: 'CORTEX_STEP_STATUS_DONE',
      metadata: { createdAt: '2026-11-25T10:00:00Z', completedAt: '2026-11-25T10:00:01Z' },
      runCommand: { commandLine: longCmd, combinedOutput: longOut, exitCode: 0, cwd: '/repo' },
    },
    makeDiffStep('repo/huge.js', 60, 'h', '2026-11-25T10:00:02Z'),
    {
      type: 'CORTEX_STEP_TYPE_PLANNER_RESPONSE',
      status: 'CORTEX_STEP_STATUS_DONE',
      metadata: { createdAt: '2026-11-25T10:00:03Z', completedAt: '2026-11-25T10:00:04Z' },
      plannerResponse: { thinking: longThink, response: 'done' },
    },
  ];
  let rejectLimitWith400 = false;
  const { engine, cfg, calls } = createHarness({
    index: [{ id: 'thr-detail', stepCount: steps.length, running: false }],
    onRpc: async (method, body) => {
      if (method === 'GetCascadeTrajectorySteps') {
        if (body.cascadeId === 'thr-gone') {
          const err = new Error('RPC GetCascadeTrajectorySteps → HTTP 404: not found');
          err.httpStatus = 404;
          throw err;
        }
        if (rejectLimitWith400 && body.limit != null) {
          const err = new Error('RPC GetCascadeTrajectorySteps → HTTP 400: unknown field limit');
          err.httpStatus = 400;
          throw err;
        }
        const off = Number(body.stepOffset) || 0;
        if (body.cascadeId === 'thr-detail' || body.cascadeId === 'thr-cold') {
          const slice = body.limit ? steps.slice(off, off + body.limit) : steps.slice(off);
          return { steps: slice };
        }
        return { steps: [] };
      }
      return {};
    },
  });

  // 1) 先加载 compact 会话填充 V2_STEP_CACHE，随后 getStepDetailV2 应 0 RPC 命中缓存并还原完整内容
  await engine.getThreadV2(cfg, 'thr-detail', { skipSideQuestions: true });
  calls.rpc.length = 0;

  const cmdDet = await engine.getStepDetailV2(cfg, 'thr-detail', 0);
  assert.equal(calls.rpc.length, 0);
  assert.equal(cmdDet.stepIndex, 0);
  assert.equal(cmdDet.kind, 'command');
  assert.equal(cmdDet.command, longCmd);
  assert.equal(cmdDet.output, longOut);

  const editDet = await engine.getStepDetailV2(cfg, 'thr-detail', 1);
  assert.equal(calls.rpc.length, 0);
  assert.equal(editDet.kind, 'edit');
  assert.equal(editDet.filePath, 'repo/huge.js');
  assert.equal(editDet.added, 60);
  assert.equal(editDet.removed, 0);
  assert.ok(editDet.diff.length > 4096);

  const thinkDet = await engine.getStepDetailV2(cfg, 'thr-detail', 2);
  assert.equal(calls.rpc.length, 0);
  assert.equal(thinkDet.kind, 'thinking');
  assert.equal(thinkDet.thinking, longThink);
  assert.equal(thinkDet.output, longThink);

  // 2) 缓存未命中 -> 单步回源带 { stepOffset, limit: 1 }
  calls.rpc.length = 0;
  const coldDet = await engine.getStepDetailV2(cfg, 'thr-cold', '1');
  assert.equal(calls.rpc.length, 1);
  assert.deepEqual(calls.rpc[0].body, { cascadeId: 'thr-cold', stepOffset: 1, limit: 1 });
  assert.ok(coldDet.diff.length > 4096);

  // 3) LS 不支持 limit 报 HTTP 400 -> 自动降级无 limit 重试并成功
  calls.rpc.length = 0;
  rejectLimitWith400 = true;
  const fbDet = await engine.getStepDetailV2(cfg, 'thr-cold', 0);
  assert.equal(calls.rpc.length, 2);
  assert.deepEqual(calls.rpc[0].body, { cascadeId: 'thr-cold', stepOffset: 0, limit: 1 });
  assert.deepEqual(calls.rpc[1].body, { cascadeId: 'thr-cold', stepOffset: 0 });
  assert.equal(fbDet.output, longOut);
  rejectLimitWith400 = false;

  // 4) 非法索引 / 越界 NOT_FOUND / 404 GONE
  for (const bad of [-1, 1.5, 'abc', '', null, undefined, NaN]) {
    await assert.rejects(() => engine.getStepDetailV2(cfg, 'thr-detail', bad), err => err.code === 'INVALID_ARG');
  }
  await assert.rejects(() => engine.getStepDetailV2(cfg, 'thr-cold', 999), err => err.code === 'NOT_FOUND');
  await assert.rejects(() => engine.getStepDetailV2(cfg, 'thr-gone', 0), err => err.code === 'GONE');
  assert.deepEqual(calls.goneMarked, ['thr-gone']);
});

test('groupTurnBlocksV2 & getThreadV2: 后台异步命令晚于后续回复/下一回合完成时钳制 workGroup 与回合时钟并保留单步真实耗时', async () => {
  const steps = [
    {
      type: 'CORTEX_STEP_TYPE_USER_INPUT',
      status: 'CORTEX_STEP_STATUS_DONE',
      metadata: { createdAt: '2026-11-26T06:30:50Z', completedAt: '2026-11-26T06:30:50Z' },
      userInput: { items: [{ text: '启动编译并汇报' }] },
    },
    {
      type: 'CORTEX_STEP_TYPE_RUN_COMMAND',
      status: 'CORTEX_STEP_STATUS_DONE',
      metadata: { createdAt: '2026-11-26T06:31:49Z', completedAt: '2026-11-26T06:49:33Z' },
      runCommand: { commandLine: 'python build_dual.py', combinedOutput: 'ok', exitCode: 0, cwd: '/repo' },
    },
    {
      type: 'CORTEX_STEP_TYPE_PLANNER_RESPONSE',
      status: 'CORTEX_STEP_STATUS_DONE',
      metadata: { createdAt: '2026-11-26T06:32:56Z', completedAt: '2026-11-26T06:32:56Z' },
      plannerResponse: { thinking: 'checking build status', response: '已启动后台编译任务' },
    },
    {
      type: 'CORTEX_STEP_TYPE_RUN_COMMAND',
      status: 'CORTEX_STEP_STATUS_DONE',
      metadata: { createdAt: '2026-11-26T06:33:10Z', completedAt: '2026-11-26T06:55:00Z' },
      runCommand: { commandLine: 'python tail_bg.py', combinedOutput: 'done', exitCode: 0, cwd: '/repo' },
    },
    {
      type: 'CORTEX_STEP_TYPE_USER_INPUT',
      status: 'CORTEX_STEP_STATUS_DONE',
      metadata: { createdAt: '2026-11-26T06:35:00Z', completedAt: '2026-11-26T06:35:00Z' },
      userInput: { items: [{ text: '继续下一轮' }] },
    },
    {
      type: 'CORTEX_STEP_TYPE_PLANNER_RESPONSE',
      status: 'CORTEX_STEP_STATUS_DONE',
      metadata: { createdAt: '2026-11-26T06:35:20Z', completedAt: '2026-11-26T06:35:20Z' },
      plannerResponse: { response: '收到下一轮' },
    },
  ];

  const { engine, cfg } = createHarness({
    index: [{ id: 'thr-async-clock', stepCount: steps.length, running: false }],
    onRpc: async (method, body) => {
      if (method === 'GetCascadeTrajectorySteps') {
        const off = Number(body.stepOffset) || 0;
        const slice = body.limit ? steps.slice(off, off + body.limit) : steps.slice(off);
        return { steps: slice };
      }
      return {};
    },
  });

  const thread = await engine.getThreadV2(cfg, 'thr-async-clock', { skipSideQuestions: true });
  assert.equal(thread.turns.length, 2);
  const [t0, t1] = thread.turns;

  // 1) 回合 0 内 workGroup 紧跟 assistant：workGroup.completedAt 被钳制到 <= assistant.at，耗时不再被撑到 18 分钟
  const wg0 = t0.blocks[0];
  const asst0 = t0.blocks[1];
  assert.equal(wg0.type, 'workGroup');
  assert.equal(asst0.type, 'assistant');
  assert.ok(wg0.completedAt <= asst0.at, `expected wg0.completedAt (${wg0.completedAt}) <= asst0.at (${asst0.at})`);
  assert.ok(wg0.durationMs < 180000, `expected wg0.durationMs < 180000, got ${wg0.durationMs}`);
  assert.ok(!/18\s*分/.test(wg0.summary), `expected summary not to contain 18 分, got ${wg0.summary}`);
  // 内部单步保留真实 completedAt（06:49:33）与真实 durationMs
  const cmdStep = wg0.steps.find(s => s.kind === 'command');
  assert.ok(cmdStep);
  assert.equal(cmdStep.completedAt, Date.parse('2026-11-26T06:49:33Z'));
  assert.equal(cmdStep.durationMs, Date.parse('2026-11-26T06:49:33Z') - Date.parse('2026-11-26T06:31:49Z'));

  // 2) 多回合：回合 0 末尾后台命令晚于回合 1 USER_INPUT 完成 -> 回合 0 及末尾 workGroup 均钳制到 <= turn1.startedAt
  assert.ok(t0.completedAt <= t1.startedAt, `expected t0.completedAt (${t0.completedAt}) <= t1.startedAt (${t1.startedAt})`);
  const tailWg = t0.blocks[t0.blocks.length - 1];
  assert.equal(tailWg.type, 'workGroup');
  assert.ok(tailWg.completedAt <= t1.startedAt, `expected tailWg.completedAt (${tailWg.completedAt}) <= t1.startedAt (${t1.startedAt})`);
});
