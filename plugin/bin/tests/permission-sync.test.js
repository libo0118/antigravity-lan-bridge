'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const {
  readHostDefaultPermissionMode,
  syncConversationPermissionPreset,
  setConversationPinned,
} = require('../agy-bridge');
const { createTimelineV2 } = require('../timeline-v2');

function makeEngine(overrides = {}) {
  return createTimelineV2({
    lsRpc: async () => ({ steps: [] }),
    sessionIndex: async () => [],
    readProjects: () => [],
    projectForPath: () => null,
    modelTable: async () => ({}),
    baseById: () => null,
    nameOfEnum: v => v,
    modelBaseOf: v => v,
    effortOf: () => null,
    familyOfModel: () => '',
    ORCH_BY_FAMILY: {},
    PRESET_TO_MODE: {
      AGENT_PERMISSION_PRESET_REQUEST_REVIEW: 'read-only',
      AGENT_PERMISSION_PRESET_DEFAULT: 'auto',
      AGENT_PERMISSION_PRESET_AUTO: 'auto-decide',
      AGENT_PERMISSION_PRESET_VETTED: 'auto-decide',
      AGENT_PERMISSION_PRESET_TURBO: 'full-access',
    },
    readHostDefaultPermissionMode: () => 'full-access',
    prefsMap: () => ({}),
    photoAttachment: () => null,
    uriToPath: u => u,
    shortPath: p => p,
    readUri: () => '',
    prettyJson: v => JSON.stringify(v),
    textOf: () => '',
    cmdPurpose: () => '',
    humanErrorText: e => String(e || ''),
    shortTitle: s => s,
    toMs: () => 0,
    goneMark: () => {},
    goneHas: () => false,
    childMeta: () => ({}),
    resolveSideQuestionMeta: () => null,
    listBackgroundTasks: async () => ({ ok: true, tasks: [] }),
    getSwarmSummary: () => null,
    getSwarmMembers: () => [],
    log: () => {},
    ...overrides,
  });
}

test('readHostDefaultPermissionMode 从宿主机 config.json 正确读取 Turbo 与其他默认权限', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-host-perm-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const cfgFile = path.join(dir, 'config.json');

  fs.writeFileSync(cfgFile, JSON.stringify({
    userSettings: {
      permissionPreset: 'AGENT_PERMISSION_PRESET_TURBO',
      autoExecutionPolicy: 'CASCADE_COMMANDS_AUTO_EXECUTION_EAGER',
    },
  }));
  assert.equal(readHostDefaultPermissionMode(cfgFile), 'full-access');

  // 修改 mtime 触发缓存刷新
  const nextMtime = Math.floor(Date.now() / 1000) + 10;
  fs.writeFileSync(cfgFile, JSON.stringify({
    userSettings: {
      permissionPreset: 'AGENT_PERMISSION_PRESET_REQUEST_REVIEW',
    },
  }));
  fs.utimesSync(cfgFile, nextMtime, nextMtime);
  assert.equal(readHostDefaultPermissionMode(cfgFile), 'read-only');
});

test('timeline-v2: 服务端 annotations.permissionPreset 优先于旧步骤 PROCEED_IN_SANDBOX 与陈旧 prefs', async () => {
  const cid = 'conv-turbo-follow';
  const legacyStep = {
    type: 'CORTEX_STEP_TYPE_USER_INPUT',
    metadata: { createdAt: '2026-12-03T00:26:00Z' },
    userInput: {
      items: [{ text: 'hello' }],
      userConfig: {
        plannerConfig: {
          planModel: 'MODEL_PLACEHOLDER_M532',
          toolConfig: {
            runCommand: {
              autoCommandConfig: {
                autoExecutionPolicy: 'CASCADE_COMMANDS_AUTO_EXECUTION_PROCEED_IN_SANDBOX',
              },
            },
          },
        },
      },
    },
  };

  // 1) 服务端会话为 TURBO，即使旧步骤是 PROCEED_IN_SANDBOX 且 prefs 写着 auto，也必须跟随服务端显示 full-access
  let currentPreset = 'AGENT_PERMISSION_PRESET_TURBO';
  const engine = makeEngine({
    lsRpc: async (cfg, method) => {
      if (method === 'GetCascadeTrajectorySteps') return { steps: [legacyStep] };
      return {};
    },
    sessionIndex: async () => [{
      id: cid,
      title: 'Turbo Thread',
      permissionPreset: currentPreset,
      stepCount: 1,
    }],
    prefsMap: () => ({
      [cid]: { permissionMode: 'auto', at: Date.now() },
    }),
    readHostDefaultPermissionMode: () => 'full-access',
  });

  const t1 = await engine.getThreadV2({}, cid, { force: true });
  assert.equal(t1.permissionMode, 'full-access');

  // 2) 桌面端把该会话切到「请求审查」→ LAN Bridge 下次读取立刻跟随切到 read-only
  currentPreset = 'AGENT_PERMISSION_PRESET_REQUEST_REVIEW';
  const t2 = await engine.getThreadV2({}, cid, { force: true });
  assert.equal(t2.permissionMode, 'read-only');

  // 3) 会话未单独覆写 annotation（沿用全局 settings）→ 忽略历史 PROCEED_IN_SANDBOX，遵循宿主机全局 Turbo
  currentPreset = '';
  const engineDefault = makeEngine({
    lsRpc: async (cfg, method) => {
      if (method === 'GetCascadeTrajectorySteps') return { steps: [legacyStep] };
      return {};
    },
    sessionIndex: async () => [{
      id: cid,
      title: 'Default Inherit Thread',
      permissionPreset: '',
      stepCount: 1,
    }],
    prefsMap: () => ({}),
    readHostDefaultPermissionMode: () => 'full-access',
  });
  const t3 = await engineDefault.getThreadV2({}, cid, { force: true });
  assert.equal(t3.permissionMode, 'full-access');
});

test('syncConversationPermissionPreset 调用 UpdateConversationAnnotations 写回服务端', async () => {
  const calls = [];
  const cfg = {
    _lsRpc: async (method, body) => {
      calls.push({ method, body });
      return {};
    },
  };
  const ok = await syncConversationPermissionPreset(cfg, 'cid-999', 'full-access');
  assert.equal(ok, true);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].method, 'UpdateConversationAnnotations');
  assert.deepEqual(calls[0].body, {
    cascadeId: 'cid-999',
    annotations: { permissionPreset: 'AGENT_PERMISSION_PRESET_TURBO' },
    mergeAnnotations: true,
  });
});

test('setConversationPinned 与 listThreadsV2 支持官方 annotations.pinned 双向读写', async () => {
  const convCalls = [];
  const resPin = await setConversationPinned({
    _convRpc: async (method, body) => {
      convCalls.push({ method, body });
      return { id: body.conversationId, annotations: { pinned: body.annotations.pinned } };
    },
  }, 'cid-pin-1', true);
  assert.equal(resPin.pinned, true);
  assert.equal(convCalls[0].method, 'UpdateConversation');
  assert.deepEqual(convCalls[0].body, { conversationId: 'cid-pin-1', annotations: { pinned: true } });

  const engine = makeEngine({
    sessionIndex: async () => [
      { id: 'cid-pin-1', title: '置顶会话', pinned: true, updatedAt: '2026-12-04T09:00:00Z' },
      { id: 'cid-norm-2', title: '普通会话', pinned: false, updatedAt: '2026-12-04T09:05:00Z' },
    ],
  });
  const listed = await engine.listThreadsV2({});
  const t1 = listed.threads.find(t => t.id === 'cid-pin-1');
  const t2 = listed.threads.find(t => t.id === 'cid-norm-2');
  assert.equal(t1.pinned, true);
  assert.equal(t2.pinned, false);
});
