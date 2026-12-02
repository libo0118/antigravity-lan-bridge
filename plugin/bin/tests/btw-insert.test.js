'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');

const bridge = require('../agy-bridge.js');
const timelineV2 = require('../timeline-v2.js');

const {
  sanitizeBtwLabel,
  normalizeTextBlocks,
  buildSendUserItems,
  buildTextBlocksPlainFallback,
  sendUserMessage,
  handleV2Route,
  invalidateSlashCmdCache,
} = bridge;

const {
  createTimelineV2,
  extractSideQuestionQuotes,
  stripSideQuestionPlaceholders,
} = timelineV2;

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

function createMinimalTimeline() {
  return createTimelineV2({
    lsRpc: async () => ({}),
    sessionIndex: async () => [],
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
    textOf: (v, max = 4000) => {
      const s = v == null ? '' : String(v);
      return s.length > max ? `${s.slice(0, max)}…` : s;
    },
    cmdPurpose: () => '',
    humanErrorText: e => String(e || ''),
    shortTitle: s => String(s || ''),
    toMs: () => 0,
    goneMark: () => {},
    goneHas: () => false,
    childMeta: async () => ({}),
    resolveSideQuestionMeta: async () => null,
    listBackgroundTasks: async () => ({ ok: true, tasks: [] }),
    getSwarmSummary: () => null,
    getSwarmMembers: () => [],
    log: () => {},
  });
}

test('sanitizeBtwLabel: 对齐 AGY 原生 ZOa 清洗规则与 Quote 兜底', () => {
  assert.equal(
    sanitizeBtwLabel('7f1c9bc9-0ae3-4fa4-b1be-61552508aac0', '车载屏 HMI 整改建议审查'),
    'Side question (conversation 7f1c9bc9-0ae3-4fa4-b1be-61552508aac0): 车载屏 HMI 整改建议审查'
  );
  assert.equal(
    sanitizeBtwLabel('id[1])\r\n2', '[审查]\r\nHMI 建议]'),
    'Side question (conversation id12): 审查 HMI 建议'
  );
  assert.equal(sanitizeBtwLabel('', '任意标题'), 'Quote');
  assert.equal(sanitizeBtwLabel('[]])\r\n', '任意标题'), 'Quote');
  assert.equal(sanitizeBtwLabel(null, null), 'Quote');
  assert.equal(
    sanitizeBtwLabel('abc-1', ''),
    'Side question (conversation abc-1): '
  );
});

test('normalizeTextBlocks: 数组校验、最多 10 条、空内容过滤、64KB UTF-8 截断与 label 归一化', () => {
  assert.deepEqual(normalizeTextBlocks(null), []);
  assert.deepEqual(normalizeTextBlocks('not-array'), []);

  const longAscii = 'a'.repeat(70000);
  const longCjk = '中'.repeat(30000);
  const longEmoji = '😀'.repeat(20000);
  const res = normalizeTextBlocks([
    null,
    { content: '   \n\t  ' },
    { sideQuestionId: 'sq-1)', title: '[问题]\n一', content: longAscii },
    { label: '[自定义]\r\n标签', content: longCjk },
    { content: longEmoji },
    { sideQuestionId: 'sq-2', title: '标题二', label: 'Side question (conversation sq-2): 标题二', content: 'ok' },
  ]);

  assert.equal(res.length, 4);
  assert.equal(res[0].label, 'Side question (conversation sq-1): 问题 一');
  assert.equal(Buffer.byteLength(res[0].content, 'utf8'), 65536);

  assert.equal(res[1].label, '自定义 标签');
  assert.ok(Buffer.byteLength(res[1].content, 'utf8') <= 65536);
  assert.equal(res[1].content.includes('\uFFFD'), false);

  assert.equal(res[2].label, 'Quote');
  assert.ok(Buffer.byteLength(res[2].content, 'utf8') <= 65536);
  assert.equal(res[2].content.includes('\uFFFD'), false);

  assert.equal(res[3].label, 'Side question (conversation sq-2): 标题二');
  assert.equal(res[3].content, 'ok');

  const many = Array.from({ length: 15 }, (_, i) => ({
    sideQuestionId: `id-${i}`,
    title: `T${i}`,
    content: i === 1 || i === 3 ? '   ' : `body-${i}`,
  }));
  const capped = normalizeTextBlocks(many);
  assert.equal(capped.length, 10);
  assert.equal(capped[0].content, 'body-0');
  assert.equal(capped[1].content, 'body-2');
  assert.equal(capped[9].content, 'body-11');
});

test('buildSendUserItems: 纯引用无正文、多条引用+正文、斜杠命令与 MCP 合并', () => {
  const b1 = { sideQuestionId: 'sq-1', title: 'Q1', content: 'A1' };
  const b2 = { sideQuestionId: 'sq-2', title: 'Q2', content: 'A2' };

  const onlyQuote = buildSendUserItems({ finalText: '', textBlocks: [b1] });
  assert.equal(onlyQuote.isStructured, true);
  assert.deepEqual(onlyQuote.items, [
    { item: { textBlock: { label: 'Side question (conversation sq-1): Q1', content: 'A1' } } },
  ]);
  assert.equal(JSON.stringify(onlyQuote.items).includes('请查看附带的图片'), false);

  const multiWithText = buildSendUserItems({ finalText: '请结合定稿', textBlocks: [b1, b2] });
  assert.equal(multiWithText.isStructured, true);
  assert.deepEqual(multiWithText.items, [
    { item: { textBlock: { label: 'Side question (conversation sq-1): Q1', content: 'A1' } } },
    { item: { textBlock: { label: 'Side question (conversation sq-2): Q2', content: 'A2' } } },
    { text: ' 请结合定稿' },
  ]);

  const slashInfo = { name: 'swarm', type: 'SLASH_COMMAND_TYPE_SKILL' };
  const withSlash = buildSendUserItems({
    finalText: '/swarm 请定稿',
    textBlocks: [b1],
    slashBuilt: {
      isStructured: true,
      matchedName: 'swarm',
      items: [{ item: { slashCommand: { info: slashInfo } } }, { text: ' 请定稿' }],
    },
  });
  assert.equal(withSlash.isStructured, true);
  assert.deepEqual(withSlash.items, [
    { item: { slashCommand: { info: slashInfo } } },
    { text: ' ' },
    { item: { textBlock: { label: 'Side question (conversation sq-1): Q1', content: 'A1' } } },
    { text: ' 请定稿' },
  ]);

  const withMcp = buildSendUserItems({
    finalText: '/mcp:srv:p',
    textBlocks: [b1],
    slashBuilt: { isStructured: true, matchedName: 'mcp:srv:p', items: [{ text: 'Expanded prompt' }] },
  });
  assert.deepEqual(withMcp.items, [
    { item: { textBlock: { label: 'Side question (conversation sq-1): Q1', content: 'A1' } } },
    { text: ' Expanded prompt' },
  ]);
});

test('sendUserMessage: 纯引用无正文禁填图片文案，多条引用+正文正常下发并返回 textBlockCount', async () => {
  const calls = [];
  const cfg = createMockCfg(async (method, body) => {
    if (method === 'SendUserCascadeMessage') calls.push({ method, body });
    return {};
  });

  await assert.rejects(
    () => sendUserMessage(cfg, 'cid-empty', '   ', { textBlocks: [{ content: '   ' }] }),
    /消息内容为空/
  );

  const r1 = await sendUserMessage(cfg, 'cid-only-btw', '', {
    textBlocks: [{ sideQuestionId: 'sq-only', title: '仅引用标题', content: '侧问结论正文' }],
  });
  assert.equal(r1.ok, true);
  assert.equal(r1.textBlockCount, 1);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].method, 'SendUserCascadeMessage');
  assert.deepEqual(calls[0].body.items, [
    {
      item: {
        textBlock: {
          label: 'Side question (conversation sq-only): 仅引用标题',
          content: '侧问结论正文',
        },
      },
    },
  ]);
  assert.equal(JSON.stringify(calls[0].body).includes('请查看附带的图片'), false);

  const r2 = await sendUserMessage(cfg, 'cid-multi', '参考后定稿', {
    textBlocks: [
      { sideQuestionId: 'sq-1', title: '问题一', content: '结论一' },
      { sideQuestionId: 'sq-2', title: '问题二', content: '结论二' },
    ],
  });
  assert.equal(r2.ok, true);
  assert.equal(r2.textBlockCount, 2);
  assert.equal(calls.length, 2);
  assert.deepEqual(calls[1].body.items, [
    { item: { textBlock: { label: 'Side question (conversation sq-1): 问题一', content: '结论一' } } },
    { item: { textBlock: { label: 'Side question (conversation sq-2): 问题二', content: '结论二' } } },
    { text: ' 参考后定稿' },
  ]);
});

test('sendUserMessage: 结构化 textBlock RPC 失败时优雅降级为纯文本引用拼接', async () => {
  const sentPayloads = [];
  let failOnce = true;
  const cfg = createMockCfg(async (method, body) => {
    if (method === 'SendUserCascadeMessage') {
      sentPayloads.push(body);
      if (failOnce) {
        failOnce = false;
        throw new Error('RPC SendUserCascadeMessage → HTTP 400: unsupported textBlock');
      }
      return {};
    }
    return {};
  });

  const res = await sendUserMessage(cfg, 'cid-fallback', '请结合上述审查定稿', {
    textBlocks: [
      { sideQuestionId: 'sq-a', title: 'HMI 审查', content: '结论 A' },
      { sideQuestionId: 'sq-b', title: '卡住排查', content: '结论 B' },
    ],
  });
  assert.equal(res.ok, true);
  assert.equal(res.textBlockCount, 2);
  assert.equal(sentPayloads.length, 2);
  assert.equal(sentPayloads[0].items.length, 3);
  assert.ok(sentPayloads[0].items[0].item.textBlock);
  assert.deepEqual(sentPayloads[1].items, [{
    text:
      '[Side question (conversation sq-a): HMI 审查]\n结论 A\n\n' +
      '[Side question (conversation sq-b): 卡住排查]\n结论 B\n\n' +
      '请结合上述审查定稿',
  }]);

  // 纯引用无正文降级时同样不得出现“请查看附带的图片”
  assert.equal(
    buildTextBlocksPlainFallback([{ sideQuestionId: 'sq-x', title: 'T', content: 'C' }], ''),
    '[Side question (conversation sq-x): T]\nC'
  );
});

test('sendUserMessage: 斜杠命令与 textBlocks 联合发送及 RPC 失败降级', async () => {
  invalidateSlashCmdCache();
  const sent = [];
  const swarmInfo = {
    name: 'swarm',
    type: 'SLASH_COMMAND_TYPE_SKILL',
    description: 'Start a swarm',
  };
  const cfg = createMockCfg(async (method, body) => {
    if (method === 'GetSlashCommands') return { commands: [swarmInfo] };
    if (method === 'ListMcpPrompts') return { prompts: [] };
    if (method === 'SendUserCascadeMessage') {
      sent.push(body);
      return {};
    }
    return {};
  });

  const r = await sendUserMessage(cfg, 'cid-slash-btw', '/swarm 这两项内容参考后再定稿', {
    textBlocks: [{ sideQuestionId: 'sq-slash', title: 'HMI 审查', content: '审查结论' }],
  });
  assert.equal(r.ok, true);
  assert.equal(r.slashCommand, 'swarm');
  assert.equal(r.textBlockCount, 1);
  assert.equal(sent.length, 1);
  assert.deepEqual(sent[0].items, [
    { item: { slashCommand: { info: swarmInfo } } },
    { text: ' ' },
    { item: { textBlock: { label: 'Side question (conversation sq-slash): HMI 审查', content: '审查结论' } } },
    { text: ' 这两项内容参考后再定稿' },
  ]);

  // 同样验证斜杠+textBlock 结构化失败时优雅回退纯文本
  const fallbackSent = [];
  let failFirst = true;
  const cfgFail = createMockCfg(async (method, body) => {
    if (method === 'GetSlashCommands') return { commands: [swarmInfo] };
    if (method === 'ListMcpPrompts') return { prompts: [] };
    if (method === 'SendUserCascadeMessage') {
      fallbackSent.push(body);
      if (failFirst) { failFirst = false; throw new Error('HTTP 400 structured rejected'); }
      return {};
    }
    return {};
  });
  const rf = await sendUserMessage(cfgFail, 'cid-slash-btw-fb', '/swarm 请定稿', {
    textBlocks: [{ sideQuestionId: 'sq-slash', title: 'HMI 审查', content: '审查结论' }],
  });
  assert.equal(rf.ok, true);
  assert.equal(rf.textBlockCount, 1);
  assert.equal(fallbackSent.length, 2);
  assert.deepEqual(fallbackSent[1].items, [{
    text: '[Side question (conversation sq-slash): HMI 审查]\n审查结论\n\n/swarm 请定稿',
  }]);
  invalidateSlashCmdCache();
});

test('parseUserInputV2: 真实历史会话样本 9aef6590 解析双侧问引用、防重复占位且保留正文', () => {
  const engine = createMinimalTimeline();
  const longContent = 'Analyzed native_live_offline.py:L140-260\n' + '核心审查结论'.repeat(80);
  const step = {
    type: 'CORTEX_STEP_TYPE_USER_INPUT',
    userInput: {
      userResponse:
        '/swarm @[Side question (conversation 7f1c9bc9-0ae3-4fa4-b1be-61552508aac0): 车载屏 HMI 整改建议审查] ' +
        '@[Side question (conversation dc9003c3-d63a-43df-8a6f-b5f985eed50d): AGV车体程序任务卡住排查]  ' +
        '这两项内容参考后 然后再确定定稿 ',
      items: [
        { item: { slashCommand: { info: { name: 'swarm' } } } },
        { text: ' ' },
        {
          item: {
            textBlock: {
              label: 'Side question (conversation 7f1c9bc9-0ae3-4fa4-b1be-61552508aac0): 车载屏 HMI 整改建议审查',
              content: longContent,
            },
          },
        },
        { text: ' ' },
        {
          item: {
            textBlock: {
              label: 'Side question (conversation dc9003c3-d63a-43df-8a6f-b5f985eed50d): AGV车体程序任务卡住排查',
              content: '停靠偏差 51.093 mm 超出 50 mm 阈值',
            },
          },
        },
        { text: '  这两项内容参考后 然后再确定定稿 ' },
      ],
    },
  };

  const parsed = engine.parseUserInputV2(step, 202, '9aef6590-1630-45e2-bb25-ddb31f1b8e0a', 1764057480000);
  assert.ok(parsed);
  assert.equal(parsed.text, '/swarm 这两项内容参考后 然后再确定定稿');
  assert.equal(parsed.sideQuestionQuotes.length, 2);
  assert.deepEqual(parsed.sideQuestionQuotes[0], {
    conversationId: '7f1c9bc9-0ae3-4fa4-b1be-61552508aac0',
    title: '车载屏 HMI 整改建议审查',
    label: 'Side question (conversation 7f1c9bc9-0ae3-4fa4-b1be-61552508aac0): 车载屏 HMI 整改建议审查',
    contentPreview: `${longContent.slice(0, 240)}…`,
  });
  assert.deepEqual(parsed.sideQuestionQuotes[1], {
    conversationId: 'dc9003c3-d63a-43df-8a6f-b5f985eed50d',
    title: 'AGV车体程序任务卡住排查',
    label: 'Side question (conversation dc9003c3-d63a-43df-8a6f-b5f985eed50d): AGV车体程序任务卡住排查',
    contentPreview: '停靠偏差 51.093 mm 超出 50 mm 阈值',
  });
});

test('parseUserInputV2: 纯侧问引用无正文不返回 null、兼容 text_block 蛇形字段、忽略普通 Quote 且不误删正文', () => {
  const engine = createMinimalTimeline();

  // 1) 仅含 textBlock（无正文、userResponse 仅占位符）
  const onlyQuoteStep = {
    type: 'CORTEX_STEP_TYPE_USER_INPUT',
    userInput: {
      userResponse: '@[Side question (conversation sq-only-1): 纯侧问标题]',
      items: [{
        item: {
          textBlock: {
            label: 'Side question (conversation sq-only-1): 纯侧问标题',
            content: '这是纯侧问引用内容',
          },
        },
      }],
    },
  };
  const p1 = engine.parseUserInputV2(onlyQuoteStep, 10, 'thr-1', 1000);
  assert.ok(p1);
  assert.equal(p1.text, '');
  assert.equal(p1.sideQuestionQuotes.length, 1);
  assert.equal(p1.sideQuestionQuotes[0].conversationId, 'sq-only-1');
  assert.equal(p1.sideQuestionQuotes[0].title, '纯侧问标题');

  // 2) snake_case text_block + 普通 Quote 忽略 + 多行缩进正文保留
  const snakeStep = {
    type: 'CORTEX_STEP_TYPE_USER_INPUT',
    userInput: {
      userResponse: '@[Side question (conversation sq-snake): 蛇形字段]\n第一行正文\n  保留缩进第二行\n@[Side question (conversation fake-not-in-items): 普通文字]',
      items: [
        { item: { text_block: { label: 'Side question (conversation sq-snake): 蛇形字段', content: '蛇形内容' } } },
        { item: { textBlock: { label: 'Quote', content: '普通引用不算侧问' } } },
      ],
    },
  };
  const p2 = engine.parseUserInputV2(snakeStep, 11, 'thr-1', 2000);
  assert.ok(p2);
  assert.equal(p2.sideQuestionQuotes.length, 1);
  assert.equal(p2.sideQuestionQuotes[0].conversationId, 'sq-snake');
  assert.equal(
    p2.text,
    '第一行正文\n  保留缩进第二行\n@[Side question (conversation fake-not-in-items): 普通文字]'
  );

  // 3) 独立辅助函数直测
  assert.deepEqual(extractSideQuestionQuotes([]), []);
  assert.equal(
    stripSideQuestionPlaceholders(
      '@[Side question (conversation id-empty): ] 补充一句',
      [{ label: 'Side question (conversation id-empty):' }]
    ),
    '补充一句'
  );
});

test('POST /api/v2/threads/:id/send: 支持空正文+textBlocks 透传、拒绝仅空内容 textBlocks 与只读拦截', async () => {
  const invokeRoute = async (payload, role = 'full', onRpc = async () => ({})) => {
    const req = new EventEmitter();
    req.method = 'POST';
    req.headers = { authorization: 'Bearer test-token', 'content-type': 'application/json' };
    req.destroy = () => {};
    let statusCode = 0;
    let bodyRaw = '';
    const res = {
      writeHead(code) { statusCode = code; },
      end(chunk) { bodyRaw = chunk ? String(chunk) : ''; },
    };
    const cfg = createMockCfg(onRpc);
    const route = '/api/v2/threads/thr-route-1/send';
    const url = new URL(`http://localhost${route}`);
    const p = handleV2Route(req, res, cfg, route, url, { role });
    process.nextTick(() => {
      req.emit('data', Buffer.from(JSON.stringify(payload), 'utf8'));
      req.emit('end');
    });
    await p;
    return { statusCode, json: bodyRaw ? JSON.parse(bodyRaw) : null };
  };

  const sent = [];
  const okRes = await invokeRoute(
    { text: '', textBlocks: [{ sideQuestionId: 'sq-route', title: '路由侧问', content: '路由正文' }] },
    'full',
    async (method, body) => { if (method === 'SendUserCascadeMessage') sent.push(body); return {}; }
  );
  assert.equal(okRes.statusCode, 200);
  assert.equal(okRes.json.status, 'ok');
  assert.equal(okRes.json.result.textBlockCount, 1);
  assert.equal(sent.length, 1);
  assert.deepEqual(sent[0].items, [
    { item: { textBlock: { label: 'Side question (conversation sq-route): 路由侧问', content: '路由正文' } } },
  ]);

  const emptyRes = await invokeRoute({ text: '   ', images: [], textBlocks: [{ content: '   ' }] });
  assert.equal(emptyRes.statusCode, 400);
  assert.match(emptyRes.json.message || '', /消息内容为空/);

  const roRes = await invokeRoute(
    { text: '', textBlocks: [{ sideQuestionId: 'sq-ro', title: 'T', content: 'C' }] },
    'readonly'
  );
  assert.equal(roRes.statusCode, 403);
});
