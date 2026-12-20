'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');

const { createPowertoolsBridge } = require('../powertools-bridge.js');
const {
  createWsV2Tracker,
  buildWsV2Frame,
  extractWsPatchFields,
} = require('../agy-bridge.js');

const ROOT = path.resolve(__dirname, '../..');

function makeTempEnv() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-pt-standalone-'));
  const homeDir = dir;
  const appDataDir = path.join(dir, '.gemini', 'antigravity');
  const pluginDataDir = path.join(appDataDir, 'plugin_data', 'antigravity-lan-bridge');
  fs.mkdirSync(pluginDataDir, { recursive: true });
  return { dir, homeDir, appDataDir, pluginDataDir };
}

test('内置解析目录缺失时降级为 missing_builtin_parser，且不污染 WS 帧', async () => {
  const env = makeTempEnv();
  try {
    const bridge = createPowertoolsBridge({
      homeDir: env.homeDir,
      builtinDir: path.join(env.dir, 'nonexistent-builtin'),
      appDataDir: env.appDataDir,
      pluginDataDir: env.pluginDataDir,
      autoRefresh: false,
    });
    const det = bridge.detectInstallation();
    assert.equal(det.available, false);
    assert.equal(det.reason, 'missing_builtin_parser');
    assert.equal(bridge.getQuickStamp('conv-1'), '');
    assert.equal(await bridge.readThreadPowertools('conv-1', { id: 'conv-1', turns: [] }), null);

    const thread = { id: 'conv-1', title: '无内置解析会话', status: 'idle', running: false, turns: [] };
    const fields = extractWsPatchFields(thread);
    assert.equal(Object.prototype.hasOwnProperty.call(fields, 'powertools'), false);
    const frame = buildWsV2Frame(createWsV2Tracker(), thread);
    assert.equal(frame.type, 'snapshot');
    assert.equal(Object.prototype.hasOwnProperty.call(frame.thread, 'powertools'), false);
  } finally {
    fs.rmSync(env.dir, { recursive: true, force: true });
  }
});

test('零外部插件依赖：空 HOME 下 builtin 模式正常检测、解析任务进度与 turnsMeta', async () => {
  const env = makeTempEnv();
  try {
    const cid = 'conv-pt-standalone-1';
    const logsDir = path.join(env.appDataDir, 'brain', cid, '.system_generated', 'logs');
    fs.mkdirSync(logsDir, { recursive: true });
    const steps = [
      {
        step_index: 0,
        type: 'USER_INPUT',
        created_at: '2026-11-30T05:00:00.000Z',
        content: '<USER_REQUEST>\n实现零依赖独立遥测\n</USER_REQUEST>',
      },
      {
        step_index: 1,
        type: 'PLANNER_RESPONSE',
        created_at: '2026-11-30T05:00:05.000Z',
        model: 'gemini-4-neon-xhigh',
        input_tokens: 12000,
        cache_read_tokens: 48000,
        output_tokens: 800,
        tool_calls: [
          {
            name: 'update_steps',
            args: {
              steps: [
                { title: '检查目录', status: 'done' },
                { title: '核对接口', status: 'done' },
                { title: '修改后端', status: 'in_progress' },
                { title: '修改前端', status: 'pending' },
                { title: '回归验证', status: 'pending' },
              ],
            },
          },
          {
            name: 'run_command',
            args: { CommandLine: 'node --test', toolSummary: 'Unit test run' },
          },
        ],
      },
      {
        step_index: 2,
        type: 'GENERIC',
        created_at: '2026-11-30T05:00:08.000Z',
        content: 'Created At: 2026-11-30T05:00:05.000Z\nCompleted At: 2026-11-30T05:00:08.000Z\nok',
      },
    ];
    fs.writeFileSync(path.join(logsDir, 'transcript.jsonl'), steps.map(s => JSON.stringify(s)).join('\n') + '\n');

    const bridge = createPowertoolsBridge({
      homeDir: env.homeDir,
      appDataDir: env.appDataDir,
      pluginDataDir: env.pluginDataDir,
      autoRefresh: false,
    });

    const det = bridge.detectInstallation();
    assert.equal(det.available, true);
    assert.equal(det.source, 'builtin');
    assert.match(det.version, /^builtin-/);
    assert.equal(await bridge.readThreadPowertools('conv-missing', null), null);

    const mockThread = {
      id: cid,
      running: true,
      activeTaskCount: 1,
      subagents: [],
      backgroundTasks: [],
      pendingInteractions: [],
      turns: [{
        id: 'turn-0',
        firstStepIndex: 0,
        lastStepIndex: 2,
        blocks: [{
          type: 'workGroup',
          steps: [{ kind: 'command', status: 'running', title: 'Unit test run' }],
        }],
      }],
    };
    const pt = await bridge.readThreadPowertools(cid, mockThread);
    assert.ok(pt);
    assert.equal(pt.available, true);
    assert.equal(pt.hasData, true);
    assert.equal(pt.progress.completed, 2);
    assert.equal(pt.progress.total, 5);
    assert.equal(pt.progress.percent, 40);
    assert.equal(pt.progress.phase, 'tool');
    assert.equal(pt.progress.phaseDetail, 'run_command');
    assert.ok(pt.progress.toolCount >= 2);
    assert.equal(pt.turnsMeta.length, 1);
    assert.equal(pt.turnsMeta[0].totalInputTokens, 60000);
    assert.equal(pt.turnsMeta[0].cacheHitPercent, 80);
    assert.equal(pt.telemetry.turnCount, 1);
    assert.equal(pt.telemetry.stepCount, 3);
    assert.equal(pt.telemetry.costUsd, 0);
  } finally {
    fs.rmSync(env.dir, { recursive: true, force: true });
  }
});

test('telemetry-settings.json 读写、总开关关闭、未知代理字段保留与新旧键兼容', async () => {
  const env = makeTempEnv();
  try {
    const settingsPath = path.join(env.pluginDataDir, 'telemetry-settings.json');
    fs.writeFileSync(settingsPath, JSON.stringify({
      enabled: true,
      proxyEnabled: true,
      proxyUrl: 'http://127.0.0.1:7890',
      proxyBypass: 'localhost,127.0.0.1',
      composerIndicatorTone: 'muted',
      composerIndicatorCompact: true,
    }));

    const bridge = createPowertoolsBridge({
      homeDir: env.homeDir,
      appDataDir: env.appDataDir,
      pluginDataDir: env.pluginDataDir,
      detectTtlMs: 0,
      autoRefresh: false,
    });

    const initial = bridge.getSettings();
    assert.equal(initial.tone, 'muted');
    assert.equal(initial.compact, true);

    const updated = bridge.updateSettings({
      currency: 'CNY',
      pricingMode: 'promo',
      tokenUnit: 'full',
      contextRing: false,
      turnMeta: false,
      tone: 'semantic',
      compact: false,
    });
    assert.equal(updated.currency, 'CNY');
    assert.equal(updated.pricingMode, 'promo');
    assert.equal(updated.tokenUnit, 'full');
    assert.equal(updated.contextRing, false);
    assert.equal(updated.turnMeta, false);
    assert.equal(updated.tone, 'semantic');
    assert.equal(updated.compact, false);

    const persisted = JSON.parse(fs.readFileSync(settingsPath, 'utf8'));
    assert.equal(persisted.proxyEnabled, true);
    assert.equal(persisted.proxyUrl, 'http://127.0.0.1:7890');
    assert.equal(persisted.composerIndicatorTone, 'semantic');
    assert.equal(persisted.composerIndicatorCompact, false);

    // 验证 proxy.mjs 在传入 AGY_BRIDGE_DATA 时能读取到上述代理配置
    const proxyMod = await import(require('node:url').pathToFileURL(
      path.join(ROOT, 'bin', 'powertools-builtin', 'proxy.mjs')
    ).href);
    const resolvedProxy = proxyMod.resolveEffectiveProxyConfig({
      home: path.join(env.dir, 'unrelated-home'),
      env: { AGY_BRIDGE_DATA: env.pluginDataDir },
    });
    assert.equal(resolvedProxy.proxyUrl, 'http://127.0.0.1:7890');

    bridge.updateSettings({ enabled: false });
    const detOff = bridge.detectInstallation({ force: true });
    assert.equal(detOff.available, false);
    assert.equal(detOff.reason, 'disabled');
    assert.equal(await bridge.readThreadPowertools('conv-1', null), null);
  } finally {
    fs.rmSync(env.dir, { recursive: true, force: true });
  }
});

test('定价与汇率刷新：离线 mock fetcher 持久化 pricing.json / fx-rate.json 并反映到遥测', async () => {
  const env = makeTempEnv();
  try {
    const cid = 'conv-pt-rates-1';
    const logsDir = path.join(env.appDataDir, 'brain', cid, '.system_generated', 'logs');
    fs.mkdirSync(logsDir, { recursive: true });
    fs.writeFileSync(path.join(logsDir, 'transcript.jsonl'), [
      { step_index: 0, type: 'USER_INPUT', created_at: '2026-11-30T05:00:00.000Z', content: '<USER_REQUEST>\nhi\n</USER_REQUEST>' },
      { step_index: 1, type: 'PLANNER_RESPONSE', created_at: '2026-11-30T05:00:02.000Z', model: 'gemini-4-neon-high', input_tokens: 1000000, cache_read_tokens: 0, output_tokens: 0, content: 'ok' },
    ].map(x => JSON.stringify(x)).join('\n') + '\n');

    const officialMd = [
      '## Gemini 4 Neon <a id="gemini-4-neon"></a>',
      '{% tab title="Standard" %}',
      '* Input price\n  * $5.00',
      '---',
      '* Output price\n  * $25.00',
      '---',
      '* Context caching price\n  * $0.25',
      '{% /tab %}',
    ].join('\n');

    const bridge = createPowertoolsBridge({
      homeDir: env.homeDir,
      appDataDir: env.appDataDir,
      pluginDataDir: env.pluginDataDir,
      autoRefresh: false,
      pricingFetcher: async url => ({
        ok: true,
        status: 200,
        text: async () => (url.includes('aistudio.google.com') ? officialMd : ''),
      }),
      fxFetcher: async () => ({
        ok: true,
        status: 200,
        text: async () => JSON.stringify({ result: 'success', rates: { CNY: 7.25 } }),
      }),
    });

    const refreshed = await bridge.refreshRates({ force: true });
    assert.equal(refreshed.ok, true);
    assert.equal(refreshed.pricing.status, 'live');
    assert.ok(refreshed.pricing.rateCount >= 1);
    assert.equal(refreshed.fx.rate, 7.25);

    const status = bridge.getRatesStatus();
    assert.equal(status.pricingStatus, 'live');
    assert.equal(status.fxRate, 7.25);

    const savedPricing = JSON.parse(fs.readFileSync(path.join(env.pluginDataDir, 'pricing.json'), 'utf8'));
    const neonRate = savedPricing.rates.find(r => r.model === 'gemini-4-neon');
    assert.ok(neonRate);
    assert.equal(neonRate.input, 5);
    assert.equal(neonRate.output, 25);

    bridge.updateSettings({ currency: 'CNY' });
    const pt = await bridge.readThreadPowertools(cid, null);
    assert.ok(pt);
    assert.equal(pt.settings.currency, 'CNY');
    assert.equal(pt.settings.fxRate, 7.25);
  } finally {
    fs.rmSync(env.dir, { recursive: true, force: true });
  }
});

test('WS V2 防抖动契约：running 时仅 elapsedMs/phaseElapsedMs 变化不推 patch，进度变化立即推 patch', () => {
  const tracker = createWsV2Tracker();
  const baseThread = {
    id: 'conv-ws-1',
    title: '测试会话',
    status: 'running',
    running: true,
    range: { loadedFrom: 0, loadedTo: 3, totalSteps: 3, hasMore: false },
    turns: [],
    powertools: {
      available: true,
      hasData: true,
      contextWindow: { usedPercent: 48.2 },
      telemetry: { latestTps: 620.6 },
      progress: {
        status: 'running',
        completed: 2,
        total: 5,
        percent: 40,
        phase: 'tool',
        phaseDetail: 'run_command',
        elapsedMs: 10000,
        phaseElapsedMs: 2000,
      },
    },
  };

  const f1 = buildWsV2Frame(tracker, baseThread);
  assert.equal(f1.type, 'snapshot');

  const tickThread = structuredClone(baseThread);
  tickThread.powertools.progress.elapsedMs = 15000;
  tickThread.powertools.progress.phaseElapsedMs = 7000;
  assert.equal(buildWsV2Frame(tracker, tickThread), null);

  const stepDoneThread = structuredClone(tickThread);
  stepDoneThread.powertools.progress.completed = 3;
  stepDoneThread.powertools.progress.percent = 60;
  const f3 = buildWsV2Frame(tracker, stepDoneThread);
  assert.equal(f3.type, 'patch');
  assert.equal(f3.patch.powertools.progress.completed, 3);
});

test('前端静态、设置控件与降级契约：脚本语法有效、挂载容器默认 hidden 且 CSS Token 合规', () => {
  const html = fs.readFileSync(path.join(ROOT, 'web', 'studio.html'), 'utf8');
  const css = fs.readFileSync(path.join(ROOT, 'web', 'studio.css'), 'utf8');
  const renderJs = fs.readFileSync(path.join(ROOT, 'web', 'studio-render.js'), 'utf8');
  const appJs = fs.readFileSync(path.join(ROOT, 'web', 'studio-app.js'), 'utf8');

  assert.match(html, /id="composer-telemetry"[^>]*hidden/);
  assert.match(html, /id="telemetry-backdrop"[^>]*hidden/);
  assert.match(html, /id="telemetry-popover"[^>]*hidden/);
  assert.match(html, /id="inspector-bg-tasks-dock"[^>]*hidden/);
  assert.match(html, /id="inspector-progress-dock"[^>]*hidden/);
  assert.ok(html.indexOf('id="inspector-body"') < html.indexOf('id="inspector-bg-tasks-dock"'));
  assert.ok(html.indexOf('id="inspector-bg-tasks-dock"') < html.indexOf('id="inspector-progress-dock"'));
  assert.match(css, /@media\s*\(max-width:\s*860px\)[\s\S]*\.composer-telemetry\s*\{[\s\S]*grid-column:\s*1\s*\/\s*-1[\s\S]*justify-content:\s*center/);
  assert.match(css, /@media\s*\(max-width:\s*860px\)[\s\S]*\.telemetry-popover\s*\{[\s\S]*position:\s*fixed/);
  assert.match(css, /\.telemetry-popover\s*\{[^}]*background:\s*var\(--bg-surface\)/);
  assert.match(css, /\.inspector-bg-tasks-dock\s*\{[^}]*background:\s*var\(--bg-surface\)/);
  assert.match(css, /\.inspector-progress-dock\s*\{[^}]*background:\s*var\(--bg-surface\)/);
  assert.match(css, /\.pt-sub-ctx\.is-info\s*\{\s*color:\s*var\(--info\)/);
  assert.doesNotMatch(css, /var\(--(?:surface|bg-elev|muted|danger)\b/);

  assert.match(renderJs, /data-pt-set-key/);
  assert.match(renderJs, /data-pt-pop-act="refresh-rates"/);
  assert.match(appJs, /\/api\/v2\/powertools\/settings/);
  assert.match(appJs, /\/api\/v2\/powertools\/refresh/);

  new vm.Script(renderJs, { filename: 'studio-render.js' });
  new vm.Script(appJs, { filename: 'studio-app.js' });
});

test('子智能体遥测聚合：主会话返回 subagents[id] 上下文与模型，受 subagentTelemetry 开关控制且子智能体更新独立刷新', async () => {
  const env = makeTempEnv();
  try {
    const mainCid = 'conv-main-subs';
    const sub1 = 'sub-worker-1';
    const sub2 = 'sub-worker-2';

    const writeTr = (cid, modelLabel, inTok, cacheTok, outTok) => {
      const dir = path.join(env.appDataDir, 'brain', cid, '.system_generated', 'logs');
      fs.mkdirSync(dir, { recursive: true });
      const lines = [
        {
          step_index: 0,
          type: 'USER_INPUT',
          created_at: '2026-11-30T05:00:00.000Z',
          content: `<USER_REQUEST>\nhi\n</USER_REQUEST>\n<USER_SETTINGS_CHANGE>\nThe user changed setting \`Model Selection\` from None to ${modelLabel}.\n</USER_SETTINGS_CHANGE>`,
        },
        {
          step_index: 1,
          type: 'PLANNER_RESPONSE',
          created_at: '2026-11-30T05:00:02.000Z',
          input_tokens: inTok,
          cache_read_tokens: cacheTok,
          output_tokens: outTok,
          content: 'done',
        },
      ];
      fs.writeFileSync(path.join(dir, 'transcript.jsonl'), lines.map(x => JSON.stringify(x)).join('\n') + '\n');
    };

    writeTr(mainCid, 'Gemini 4 Neon (XHigh)', 1000, 2000, 100);
    writeTr(sub1, 'Gemini 4 Hydrogen (XHigh)', 10000, 40000, 500);
    writeTr(sub2, 'Claude Opus 5.5 (High)', 5000, 15000, 300);

    const bridge = createPowertoolsBridge({
      homeDir: env.homeDir,
      appDataDir: env.appDataDir,
      pluginDataDir: env.pluginDataDir,
      detectTtlMs: 0,
      autoRefresh: false,
    });

    const thread = {
      id: mainCid,
      running: false,
      turns: [{ id: 'turn-0', firstStepIndex: 0, lastStepIndex: 1, blocks: [] }],
      subagents: [
        { id: sub1, role: 'frontend', status: 'done', updatedAt: '2026-11-30T05:01:00.000Z' },
        { id: sub2, role: 'review', status: 'done', updatedAt: '2026-11-30T05:02:00.000Z' },
      ],
    };

    const pt1 = await bridge.readThreadPowertools(mainCid, thread);
    assert.ok(pt1 && pt1.subagents);
    assert.equal(pt1.subagents[sub1].shortModel, 'Hydrogen');
    assert.equal(pt1.subagents[sub1].usedTokens, 50000);
    assert.equal(pt1.subagents[sub2].shortModel, 'Opus 5');
    assert.equal(pt1.subagents[sub2].usedTokens, 20000);

    // 仅更新 sub1 的 transcript，主会话文件未改，应立即读到新的 usedTokens
    writeTr(sub1, 'Gemini 4 Hydrogen (XHigh)', 20000, 60000, 900);
    const pt2 = await bridge.readThreadPowertools(mainCid, thread);
    assert.equal(pt2.subagents[sub1].usedTokens, 80000);

    // 关闭 subagentTelemetry 开关后不再返回 subagents 映射
    bridge.updateSettings({ subagentTelemetry: false });
    const pt3 = await bridge.readThreadPowertools(mainCid, thread);
    assert.equal(pt3.settings.subagentTelemetry, false);
    assert.equal(pt3.subagents, undefined);
  } finally {
    fs.rmSync(env.dir, { recursive: true, force: true });
  }
});

test('Gemini Helium 计价、简称、身份归一化与模型表默认档位', async () => {
  const pricing = await import('../powertools-builtin/pricing.mjs');
  const context = await import('../powertools-builtin/context.mjs');
  const dashboard = await import('../powertools-builtin/dashboard.mjs');
  const { modelTable, invalidateModelTableCache } = require('../agy-bridge.js');

  const env = makeTempEnv();
  try {
    const store = pricing.createPricingStore(env.pluginDataDir);
    const rates = store.get().rates;
    const heliumRate = rates.find(r => r.model === 'gemini-helium');
    assert.ok(heliumRate, 'baseline 应包含 gemini-helium 费率');
    assert.equal(heliumRate.input, 1.5);
    assert.equal(heliumRate.cache, 0.075);
    assert.equal(heliumRate.output, 7.5);

    const req = { model: 'gemini-helium-high', inputTokens: 1_000_000, cacheReadTokens: 0, outputTokens: 1_000_000 };
    assert.equal(pricing.estimateCost(req, rates), 9);
    assert.equal(pricing.estimateCost({ ...req, model: 'Gemini Helium (Extra High)' }, rates), 9);
    assert.equal(pricing.estimateCost({ ...req, model: 'Orchestrator (Neon)', role: 'execution' }, rates), 9);

    assert.equal(context.shortModelName('Gemini Helium (High)'), 'Helium');
    assert.equal(context.shortModelName('gemini-helium-xhigh'), 'Helium');
    assert.deepEqual(dashboard.modelIdentity('Gemini Helium (XHigh)'), { id: 'gemini-helium', effort: 'xhigh' });
    assert.deepEqual(dashboard.modelIdentity('Orchestrator (Gemini Helium)'), { id: 'gemini-pro-orchestrator-helium', effort: '' });

    invalidateModelTableCache();
    const tbl = await modelTable({
      _lsRpc: async method => method === 'GetAvailableModels' ? {
        defaultAgentModelId: 'gemini-helium-high',
        models: {
          'gemini-helium-low': { displayName: 'Gemini Helium (Low)', model: 'M901' },
          'gemini-helium-medium': { displayName: 'Gemini Helium (Medium)', model: 'M902' },
          'gemini-helium-high': { displayName: 'Gemini Helium (High)', model: 'M903' },
          'gemini-helium-xhigh': { displayName: 'Gemini Helium (Extra High)', model: 'M904' },
        },
      } : {},
    }, true);
    const base = tbl.bases.find(b => b.id === 'gemini-helium');
    assert.ok(base);
    assert.equal(base.defaultEffort, 'high');
    invalidateModelTableCache();
  } finally {
    fs.rmSync(env.dir, { recursive: true, force: true });
  }
});
