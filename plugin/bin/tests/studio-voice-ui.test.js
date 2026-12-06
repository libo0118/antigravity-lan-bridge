'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const WEB_DIR = path.resolve(__dirname, '../../web');
const html = fs.readFileSync(path.join(WEB_DIR, 'studio.html'), 'utf8');
const css = fs.readFileSync(path.join(WEB_DIR, 'studio.css'), 'utf8');
const appJs = fs.readFileSync(path.join(WEB_DIR, 'studio-app.js'), 'utf8');
const renderJs = fs.readFileSync(path.join(WEB_DIR, 'studio-render.js'), 'utf8');

function extractFunctionSource(source, fnName) {
  const sig = `function ${fnName}(`;
  const start = source.indexOf(sig);
  assert.notEqual(start, -1, `未找到函数 ${fnName}`);
  let pDepth = 0;
  let paramsEnd = -1;
  for (let i = start + sig.length - 1; i < source.length; i++) {
    if (source[i] === '(') pDepth += 1;
    else if (source[i] === ')') {
      pDepth -= 1;
      if (pDepth === 0) {
        paramsEnd = i;
        break;
      }
    }
  }
  assert.notEqual(paramsEnd, -1, `未找到参数表结尾 ${fnName}`);
  const bodyStart = source.indexOf('{', paramsEnd);
  assert.notEqual(bodyStart, -1, `未找到函数体 ${fnName}`);
  let depth = 0;
  let inSingle = false;
  let inDouble = false;
  let inTemplate = false;
  let escaped = false;
  for (let i = bodyStart; i < source.length; i++) {
    const ch = source[i];
    if (escaped) {
      escaped = false;
      continue;
    }
    if (inSingle) {
      if (ch === '\\') escaped = true;
      else if (ch === "'") inSingle = false;
      continue;
    }
    if (inDouble) {
      if (ch === '\\') escaped = true;
      else if (ch === '"') inDouble = false;
      continue;
    }
    if (inTemplate) {
      if (ch === '\\') escaped = true;
      else if (ch === '`') inTemplate = false;
      continue;
    }
    if (ch === "'") inSingle = true;
    else if (ch === '"') inDouble = true;
    else if (ch === '`') inTemplate = true;
    else if (ch === '{') depth += 1;
    else if (ch === '}') {
      depth -= 1;
      if (depth === 0) return source.slice(start, i + 1);
    }
  }
  throw new Error(`函数 ${fnName} 大括号未闭合`);
}

test('studio.html: 已合并模型与模式按钮并新增语音按钮组，无残留旧按钮 ID', () => {
  assert.match(html, /id="btn-composer-settings"[^>]*class="[^"]*composer-pill[^"]*composer-settings-pill[^"]*"/);
  assert.match(html, /class="composer-tools-right"/);
  assert.match(html, /id="btn-voice-cancel"[^>]*hidden/);
  assert.match(html, /id="btn-voice"[^>]*class="[^"]*composer-voice-btn[^"]*"/);
  assert.match(html, /class="ico-mic"/);
  assert.match(html, /class="ico-rec-stop"/);
  assert.match(html, /class="ico-rec-spin"/);
  assert.match(html, /class="voice-timer"[^>]*hidden/);
  for (const id of [
    'btn-mobile-input-toggle',
    'btn-hold-talk',
    'btn-mobile-more',
    'mobile-more-drawer',
    'voice-hold-hud',
    'mobile-more-settings-sub',
  ]) {
    assert.ok(html.includes(`id="${id}"`), `studio.html 缺少 id="${id}"`);
  }
  for (const attr of [
    'data-voice-state="idle"',
    'data-mobile-has-text="0"',
    'data-mobile-multiline="0"',
    'data-mobile-action="attach"',
    'data-mobile-action="slash"',
    'data-mobile-action="voice-dictate"',
    'data-mobile-action="settings"',
  ]) {
    assert.ok(html.includes(attr), `studio.html 缺少 ${attr}`);
  }
  assert.doesNotMatch(html, /id="btn-model"/);
  assert.doesNotMatch(html, /id="btn-mode"/);
});

test('studio.css: 包含 4 列微信布局、满宽输入、绿麦呼吸样式与合并弹窗样式，无残留旧 ID 选择器', () => {
  for (const token of [
    '.composer-tools-right',
    '.composer-settings-pill',
    '.composer-voice-btn.is-recording',
    '.composer-voice-btn.is-transcribing',
    '.composer-voice-cancel',
    '.settings-modal-section',
    '.settings-mode-grid',
    '.composer-main-bar',
    '.btn-hold-talk',
    '.voice-hold-hud',
    '.mobile-more-drawer',
    '[data-mobile-mode="voice"]',
    '[data-mobile-mode="text"]',
    '[data-mobile-right="more"]',
    '[data-mobile-right="send"]',
    '[data-mobile-has-text="1"][data-voice-state="idle"] #btn-voice',
    '#07c160',
    'touch-action: none;',
    '-webkit-user-select: none;',
    '-webkit-touch-callout: none;',
  ]) {
    assert.ok(css.includes(token), `studio.css 缺少 ${token}`);
  }
  assert.doesNotMatch(css, /#btn-model\b/);
  assert.doesNotMatch(css, /#btn-mode\b/);
  assert.doesNotMatch(css, /data-mobile-right="send"[^}]*#btn-mobile-more/);
  assert.match(css, /grid-template-columns:\s*36px minmax\(0,\s*1fr\) 36px auto;/);
  assert.match(css, /#btn-slash,\s*#btn-voice-cancel\s*\{\s*display:\s*none;/);
  assert.match(css, /#btn-mobile-more\s*\{[^}]*grid-column:\s*3\b/);
  assert.match(css, /#btn-send\s*\{[^}]*grid-column:\s*4\b/);
  assert.match(css, /\.composer-input\s*\{[^}]*grid-column:\s*2\b/);
  assert.match(css, /#btn-voice\s*\{[^}]*grid-column:\s*2\b[^}]*width:\s*26px;\s*height:\s*26px;/);
  assert.match(css, /#btn-voice\.is-recording\s*\{[^}]*width:\s*26px;\s*height:\s*26px;/);
  assert.match(css, /html,\s*body\s*\{[^}]*-webkit-text-size-adjust:\s*100%;[^}]*text-size-adjust:\s*100%;/);
});

test('studio-app.js 与 studio-render.js: 语法有效、无残留旧按钮绑定且使用原生 fetch 请求 /ai/api/asr', () => {
  assert.doesNotThrow(() => new vm.Script(appJs, { filename: 'studio-app.js' }));
  assert.doesNotMatch(renderJs, /btn-model|btn-mode/);
  assert.doesNotMatch(appJs, /['"]btn-model['"]|['"]btn-mode['"]/);
  assert.doesNotMatch(appJs, /\bopenModelPickerModal\b|\bopenModePickerModal\b/);

  for (const sym of [
    'function openComposerSettingsModal(',
    'function openNewChatModal(',
    'function encodeWav16k(',
    'function toggleVoiceRecording(',
    'function cancelVoiceRecording(',
    'function stopAndTranscribeVoice(',
  ]) {
    assert.ok(appJs.includes(sym), `studio-app.js 缺少 ${sym}`);
  }

  assert.match(appJs, /fetch\(\s*['"]\/ai\/api\/asr['"]/);
  assert.match(appJs, /fetch\(\s*`\/ai\/api\/asr\/stream\?/);
  assert.doesNotMatch(appJs, /apiFetch\(\s*[^)]*\/ai\/api\/asr/);
  assert.doesNotMatch(appJs, /withBase\(\s*['"`]\/ai\/api\/asr/);
  assert.ok(appJs.includes('function applyLiveVoiceText('), 'studio-app.js 缺少 applyLiveVoiceText');
  assert.ok(appJs.includes('VOICE_STREAM_INTERVAL_MS = 1100'), 'studio-app.js 缺少 VOICE_STREAM_INTERVAL_MS');
});

test('encodeWav16k: 正确将 48kHz Float32 PCM 重采样并封装为 16kHz 单声道 16-bit WAV', async () => {
  const fnSrc = extractFunctionSource(appJs, 'encodeWav16k');
  const ctx = { VOICE_TARGET_SAMPLE_RATE: 16000, Blob, ArrayBuffer, DataView, Float32Array, Math, Number, Array };
  const encodeWav16k = vm.runInNewContext(`(${fnSrc})`, ctx);

  const sr = 48000;
  const total = sr / 2; // 0.5 秒 -> 16kHz 应为 8000 采样点
  const c1 = new Float32Array(total / 2);
  const c2 = new Float32Array(total / 2);
  for (let i = 0; i < total; i++) {
    const val = Math.sin((2 * Math.PI * 440 * i) / sr) * 0.6;
    if (i < c1.length) c1[i] = val;
    else c2[i - c1.length] = val;
  }

  const blob = encodeWav16k([c1, c2], sr);
  assert.equal(blob.type, 'audio/wav');
  const buf = Buffer.from(await blob.arrayBuffer());
  assert.equal(buf.toString('ascii', 0, 4), 'RIFF');
  assert.equal(buf.toString('ascii', 8, 12), 'WAVE');
  assert.equal(buf.toString('ascii', 12, 16), 'fmt ');
  assert.equal(buf.toString('ascii', 36, 40), 'data');
  assert.equal(buf.readUInt32LE(16), 16); // PCM fmt chunk size
  assert.equal(buf.readUInt16LE(20), 1);  // PCM format
  assert.equal(buf.readUInt16LE(22), 1);  // mono
  assert.equal(buf.readUInt32LE(24), 16000); // sampleRate
  assert.equal(buf.readUInt32LE(28), 32000); // byteRate
  assert.equal(buf.readUInt16LE(32), 2);  // blockAlign
  assert.equal(buf.readUInt16LE(34), 16); // bitsPerSample

  const dataLen = buf.readUInt32LE(40);
  assert.equal(dataLen, 8000 * 2);
  assert.equal(buf.length, 44 + dataLen);
  assert.equal(buf.readUInt32LE(4), 36 + dataLen);

  let peak = 0;
  for (let p = 44; p < buf.length; p += 2) {
    peak = Math.max(peak, Math.abs(buf.readInt16LE(p)));
  }
  assert.ok(peak > 15000 && peak <= 22000, `期望正弦波峰值在合理范围内，实际 ${peak}`);

  // 边界值与空数组校验
  const clipped = Buffer.from(await encodeWav16k([new Float32Array([2.5, -3.0, Number.NaN, 0])], 16000).arrayBuffer());
  assert.equal(clipped.readInt16LE(44), 32767);
  assert.equal(clipped.readInt16LE(46), -32768);
  assert.equal(clipped.readInt16LE(48), 0);
  assert.equal(clipped.readInt16LE(50), 0);

  const empty = Buffer.from(await encodeWav16k([], 48000).arrayBuffer());
  assert.equal(empty.length, 44);
  assert.equal(empty.readUInt32LE(40), 0);
});

test('shortPermissionLabel 与 shortModelName: 紧凑文案去掉冗余“模式”并缩写 Orchestrator', () => {
  const permSrc = extractFunctionSource(appJs, 'shortPermissionLabel');
  const modelSrc = extractFunctionSource(appJs, 'shortModelName');
  const ctx = {
    PERM_MAP: {
      'read-only': { label: '请求审查' },
      auto: { label: '自动' },
      'auto-decide': { label: '自动决策' },
      'full-access': { label: '极速模式' },
      plan: { label: '规划模式' },
    },
    S: { thread: null },
    findModelMeta: id => (id === 'orch' ? { model_display_name: 'Orchestrator · New' } : null),
    cleanModelDisplay: s => String(s || '').replace(/\s*·\s*(New|Notice)$/i, '').trim(),
  };
  const shortPermissionLabel = vm.runInNewContext(`(${permSrc})`, ctx);
  const shortModelName = vm.runInNewContext(`(${modelSrc})`, ctx);

  assert.equal(shortPermissionLabel('full-access'), '极速');
  assert.equal(shortPermissionLabel('plan'), '规划');
  assert.equal(shortPermissionLabel('auto-decide'), '自动决策');
  assert.equal(shortModelName('orch'), 'Orch');
});

test('手机端仿微信交互与 P3 直连前置校验: startVoiceRecording 先检 isAiHubEmbed 且具备按住说话完整手势', () => {
  const startSrc = extractFunctionSource(appJs, 'startVoiceRecording');
  const idxEmbed = startSrc.indexOf('!isAiHubEmbed()');
  const idxMedia = startSrc.indexOf('navigator.mediaDevices');
  const idxGetUm = startSrc.indexOf('getUserMedia');
  assert.notEqual(idxEmbed, -1, 'startVoiceRecording 缺少 !isAiHubEmbed() 校验');
  assert.notEqual(idxMedia, -1, 'startVoiceRecording 缺少 navigator.mediaDevices 校验');
  assert.ok(idxEmbed < idxMedia && idxEmbed < idxGetUm, 'P3 校验 !isAiHubEmbed() 必须位于 getUserMedia / mediaDevices 之前');

  for (const token of [
    "matchMedia('(max-width: 860px)')",
    'function setMobileInputMode(',
    'function setMobileMoreOpen(',
    'function syncMobileComposerUi(',
    'setPointerCapture',
    '> 52',
    '< 250',
    '说话时间太短',
    'switchToTextOnResult: true',
    "$('btn-hold-talk')",
    "$('btn-mobile-input-toggle')",
    "$('btn-mobile-more')",
    'VOICE_HOLD_TAIL_MS = 180',
    'echoCancellation: false',
    'createScriptProcessor(2048, 1, 1)',
    'holdFinishing',
    'tailTimer',
  ]) {
    assert.ok(appJs.includes(token), `studio-app.js 缺少 ${token}`);
  }
});

test('encodeWav16k 抗混叠抑制: 48kHz 12kHz 高频强衰减 (<5%) 且 440Hz 语音通带保真', async () => {
  const fnSrc = extractFunctionSource(appJs, 'encodeWav16k');
  const ctx = { VOICE_TARGET_SAMPLE_RATE: 16000, Blob, ArrayBuffer, DataView, Float32Array, Math, Number, Array };
  const encodeWav16k = vm.runInNewContext(`(${fnSrc})`, ctx);

  const sr = 48000;
  const total = sr / 2; // 0.5 秒
  const amp = 0.8;
  const sig12k = new Float32Array(total);
  const sig440 = new Float32Array(total);
  for (let i = 0; i < total; i++) {
    sig12k[i] = Math.sin((2 * Math.PI * 12000 * i) / sr) * amp;
    sig440[i] = Math.sin((2 * Math.PI * 440 * i) / sr) * amp;
  }

  const measureWav = async sig => {
    const buf = Buffer.from(await encodeWav16k([sig], sr).arrayBuffer());
    const dataLen = buf.readUInt32LE(40);
    const n = dataLen / 2;
    assert.equal(n, 8000);
    let sq = 0;
    let peak = 0;
    for (let i = 0; i < n; i++) {
      const v = buf.readInt16LE(44 + i * 2) / 32768;
      sq += v * v;
      if (i >= 16 && i < n - 16) peak = Math.max(peak, Math.abs(v));
    }
    return { rms: Math.sqrt(sq / n), peak };
  };

  const inRms = amp / Math.SQRT2;
  const res12k = await measureWav(sig12k);
  const res440 = await measureWav(sig440);

  assert.ok(res12k.rms < amp * 0.05 && res12k.peak < amp * 0.05,
    `12kHz 混叠信号应衰减至 <5% (amp=${amp})，实际 rms=${res12k.rms.toFixed(5)}, peak=${res12k.peak.toFixed(5)}`);
  assert.ok(res440.rms > inRms * 0.95 && res440.rms < inRms * 1.05,
    `440Hz 通带信号应保持不衰减 (inRms=${inRms.toFixed(4)})，实际 rms=${res440.rms.toFixed(4)}`);
});

test('applyLiveVoiceText: 实时整段回改前文并在用户手动编辑后保留改动不覆盖', () => {
  const joinSrc = extractFunctionSource(appJs, 'smartJoinVoiceText');
  const applySrc = extractFunctionSource(appJs, 'applyLiveVoiceText');
  const inp = {
    value: 'Hello',
    scrollHeight: 60,
    scrollTop: 0,
    caret: 5,
    setSelectionRange(a, b) { this.caret = b; },
  };
  const S = {
    voice: {
      anchorPrefix: 'Hello',
      anchorSuffix: '',
      lastAppliedValue: 'Hello',
    },
  };
  const ctx = {
    S,
    $: id => (id === 'composer-input' ? inp : null),
    isReadonly: () => false,
    autoGrowInput: () => {},
    saveCurrentDraft: () => {},
    syncComposerState: () => {},
    syncVoiceUi: () => {},
  };
  const applyLiveVoiceText = vm.runInNewContext(`${joinSrc}\n(${applySrc})`, ctx);

  applyLiveVoiceText('JSON配置');
  assert.equal(inp.value, 'Hello JSON配置');
  assert.equal(inp.scrollTop, 60);

  // 后文修正前文：整段替换旧实时文本
  applyLiveVoiceText('JSON 格式配置与 JS 脚本');
  assert.equal(inp.value, 'Hello JSON 格式配置与 JS 脚本');

  // 用户听写中途手动修改输入框：保留手动内容，锚点移至末尾
  inp.value = '手动改写前缀';
  applyLiveVoiceText('补充内容');
  assert.equal(inp.value, '手动改写前缀补充内容');
});

test('折叠屏大屏常驻侧边栏: 解耦 640px 抽屉与 860px 触控输入栏，支持 641-960px 212px 固定栏与可选折叠态', () => {
  assert.match(css, /@media \(min-width:\s*641px\) and \(max-width:\s*960px\)\s*\{[^}]*--sidebar-w:\s*212px;/);
  assert.match(css, /@media \(min-width:\s*641px\)\s*\{[^}]*body\.sidebar-collapsed \.app-shell/);
  assert.match(css, /body\.sidebar-collapsed \.sidebar\s*\{\s*display:\s*none;/);
  assert.match(css, /@media \(max-width:\s*640px\)\s*\{[\s\S]*?\.sidebar\s*\{[^}]*position:\s*fixed;/);

  const m860Start = css.indexOf('@media (max-width: 860px)');
  const m640Start = css.indexOf('@media (max-width: 640px)');
  const mFoldStart = css.indexOf('@media (min-width: 641px) and (max-width: 960px)');
  assert.ok(m860Start !== -1 && m640Start > m860Start, '应先定义 860px 再定义 640px 媒体查询');
  assert.ok(mFoldStart > m860Start, '折叠屏 641-960px 紧凑侧边栏规则必须位于 860px 区块之后以覆盖抽屉字号');
  assert.match(css, /\.btn-icon-text\s*\{[^}]*white-space:\s*nowrap;[^}]*flex-shrink:\s*0;/);
  const foldBlock = css.slice(mFoldStart);
  assert.match(foldBlock, /\.sidebar-search\s*\{[^}]*font-size:\s*12\.2px;/);
  assert.match(foldBlock, /\.thread-item\s*\{[^}]*font-size:\s*12px;/);
  assert.match(foldBlock, /\.sidebar-footer-btn\s*\{[^}]*height:\s*32px;/);
  assert.match(foldBlock, /\.sidebar \.thread-sub-badge\s*\{[^}]*font-size:\s*10px;/);
  assert.match(foldBlock, /\.sidebar \.proj-more-btn\s*\{[^}]*font-size:\s*11\.5px;/);
  const m860Block = css.slice(m860Start, m640Start);
  assert.doesNotMatch(m860Block, /\.sidebar\s*\{[^}]*position:\s*fixed;/, '860px 区块不得包含侧边栏抽屉化规则');

  assert.ok(appJs.includes('function isSidebarDrawerLayout('), 'studio-app.js 缺少 isSidebarDrawerLayout');
  assert.ok(appJs.includes('function setSidebarCollapsed('), 'studio-app.js 缺少 setSidebarCollapsed');
  assert.ok(appJs.includes('agy_sidebar_collapsed'), 'studio-app.js 缺少折叠状态持久化键');
  assert.match(appJs, /function isSidebarDrawerLayout\(\)\s*\{\s*return window\.innerWidth <= 640;/);
});

test('实时语音失焦与外部交互立即打断停麦: 覆盖 interruptLiveVoiceRecording、immediate、blur 与 pointerdown', () => {
  assert.ok(appJs.includes('function interruptLiveVoiceRecording('), '缺少 interruptLiveVoiceRecording');
  assert.ok(appJs.includes('stopAndTranscribeVoice({ immediate: true })'), '缺少 immediate: true 立即停麦调用');
  const finSrc = extractFunctionSource(appJs, 'finalizeLiveVoiceStream');
  assert.match(finSrc, /opts && opts\.immediate/, 'finalizeLiveVoiceStream 应支持 opts.immediate 跳过尾音等待');
  assert.match(appJs, /inp\.addEventListener\('blur'[\s\S]*?relatedTarget[\s\S]*?interruptLiveVoiceRecording/);
  assert.match(appJs, /document\.addEventListener\('pointerdown'[\s\S]*?#btn-voice,\s*#composer-input,\s*#btn-send[\s\S]*?interruptLiveVoiceRecording/);
  assert.match(appJs, /window\.addEventListener\('blur'[\s\S]*?interruptLiveVoiceRecording/);
  const visSrc = extractFunctionSource(appJs, 'handleVisibilityStateChange');
  assert.ok(visSrc.includes('interruptLiveVoiceRecording()'), 'handleVisibilityStateChange 不可见时应打断停麦');
});

test('鸿蒙原生 CoreSpeechKit JSBridge: 支持同源 iframe 探测、实时/按住模式回调与取消清理', () => {
  for (const sym of [
    'function getNativeAsrBridge(',
    'function shouldUseNativeAsr(',
    'function handleNativeAsrEvent(',
    'function startNativeVoiceRecording(',
    'function finalizeNativeVoiceRecording(',
    '__aiHubNativeAsr',
    'aihub:native-asr',
  ]) {
    assert.ok(appJs.includes(sym), `studio-app.js 缺少 ${sym}`);
  }
  assert.match(appJs, /ev\.origin !== window\.location\.origin[\s\S]*?aihub:native-asr[\s\S]*?handleNativeAsrEvent/);

  const bridgeCalls = [];
  const toasts = [];
  const inserted = [];
  let mobileMode = 'voice';
  const inp = {
    value: '前缀',
    selectionStart: 2,
    selectionEnd: 2,
    scrollHeight: 40,
    scrollTop: 0,
    setSelectionRange(a, b) { this.selectionStart = a; this.selectionEnd = b; },
  };
  const fakeBridge = {
    enabled: true,
    isEnabled() { return this.enabled; },
    start(sid, maxSec) { bridgeCalls.push(['start', sid, maxSec]); return true; },
    stop(sid) { bridgeCalls.push(['stop', sid]); return true; },
    cancel(sid) { bridgeCalls.push(['cancel', sid]); return true; },
  };
  const S = {
    voice: {
      state: 'idle',
      liveMode: false,
      holdActive: false,
      holdPointerId: null,
      holdCancel: false,
      holdFinishing: false,
      anchorPrefix: '',
      anchorSuffix: '',
      lastAppliedValue: '',
      startedAt: 0,
      tickTimer: null,
      maxTimer: null,
      tailTimer: null,
      reqGen: 0,
      nativeActive: false,
      nativeSessionId: '',
      nativeText: '',
      nativeSwitchToText: false,
      nativeFinishTimer: null,
      nativeStopResolve: null,
    },
  };
  const fns = [
    'smartJoinVoiceText',
    'applyLiveVoiceText',
    'getNativeAsrBridge',
    'shouldUseNativeAsr',
    'clearNativeVoiceState',
    'handleNativeAsrEvent',
    'startNativeVoiceRecording',
    'finalizeNativeVoiceRecording',
  ].map(name => extractFunctionSource(appJs, name)).join('\n');

  const ctx = {
    window: { top: { __aiHubNativeAsr: fakeBridge } },
    document: { activeElement: inp },
    S,
    VOICE_MAX_SECONDS: 120,
    $: id => (id === 'composer-input' ? inp : null),
    isReadonly: () => false,
    isMobileLayout: () => true,
    setMobileInputMode: mode => { mobileMode = mode; },
    insertVoiceTextIntoComposer: txt => { inserted.push(txt); },
    genVoiceSessionId: () => 'sid_native_01',
    releaseVoiceResources: () => {
      if (S.voice.tickTimer) { clearInterval(S.voice.tickTimer); S.voice.tickTimer = null; }
      if (S.voice.maxTimer) { clearTimeout(S.voice.maxTimer); S.voice.maxTimer = null; }
    },
    autoGrowInput: () => {},
    saveCurrentDraft: () => {},
    syncComposerState: () => {},
    syncVoiceUi: () => {},
    showToast: (msg, type) => { toasts.push([msg, type]); },
    stopAndTranscribeVoice: () => {},
    setInterval,
    clearInterval,
    setTimeout,
    clearTimeout,
    Date,
    String,
    Boolean,
    Promise,
  };
  const api = vm.runInNewContext(
    `${fns}\n({ shouldUseNativeAsr, startNativeVoiceRecording, handleNativeAsrEvent, finalizeNativeVoiceRecording, clearNativeVoiceState })`,
    ctx
  );

  // 1. Live mode
  assert.equal(api.shouldUseNativeAsr(), true);
  assert.equal(api.startNativeVoiceRecording({ liveMode: true }), true);
  assert.equal(S.voice.state, 'recording');
  assert.deepEqual(bridgeCalls[0], ['start', 'sid_native_01', 120]);
  api.handleNativeAsrEvent({ type: 'result', sessionId: 'sid_native_01', text: '测试本机识别' });
  assert.equal(inp.value, '前缀测试本机识别');
  api.handleNativeAsrEvent({ type: 'complete', sessionId: 'sid_native_01', text: '测试本机识别完成' });
  assert.equal(inp.value, '前缀测试本机识别完成');
  assert.equal(S.voice.state, 'idle');
  assert.equal(S.voice.nativeActive, false);

  // 2. Hold mode -> switches mobile mode to text and inserts on complete
  assert.equal(api.startNativeVoiceRecording({ holdMode: true }), true);
  api.handleNativeAsrEvent({ type: 'result', sessionId: 'sid_native_01', text: '按住说话内容' });
  assert.equal(inserted.length, 0);
  api.handleNativeAsrEvent({ type: 'complete', sessionId: 'sid_native_01', text: '按住说话内容' });
  assert.equal(mobileMode, 'text');
  assert.deepEqual(inserted, ['按住说话内容']);
  assert.equal(S.voice.state, 'idle');

  // 3. Error resets cleanly and shows toast
  assert.equal(api.startNativeVoiceRecording({ liveMode: true }), true);
  api.handleNativeAsrEvent({ type: 'error', sessionId: 'sid_native_01', message: '权限拒绝' });
  assert.equal(S.voice.state, 'idle');
  assert.equal(toasts[toasts.length - 1][0], '权限拒绝');

  // 4. Disabled flag falls back to server ASR
  fakeBridge.enabled = false;
  assert.equal(api.shouldUseNativeAsr(), false);
});

test('语音引擎切换 UI 与豆包/本机路由契约: HTML/CSS/JS 关键节点与切换逻辑完整', async () => {
  // HTML 检查
  assert.ok(html.includes('data-mobile-action="voice-engine"'), 'studio.html 缺少 data-mobile-action="voice-engine"');
  assert.ok(html.includes('id="mobile-more-voice-sub"'), 'studio.html 缺少 id="mobile-more-voice-sub"');

  // CSS 检查
  for (const token of [
    '.mobile-more-tile-wide',
    '.mobile-more-tile-copy',
    '.voice-engine-form',
    '.voice-engine-field',
    '.voice-engine-status',
    '.voice-engine-actions',
  ]) {
    assert.ok(css.includes(token), `studio.css 缺少 ${token}`);
  }

  // JS 符号与 API 路由检查（仍禁止 apiFetch/withBase 请求 /ai/api/asr）
  for (const sym of [
    'VOICE_ENGINE_STORAGE_KEY',
    'function getVoiceEnginePref(',
    'function setVoiceEnginePref(',
    'function getNativeAsrPlatform(',
    'function getWebSpeechRecognitionCtor(',
    'function syncVoiceEngineUi(',
    'function openVoiceEngineModal(',
    '?provider=doubao',
    '&provider=doubao',
    '/ai/api/asr/config',
    '/ai/api/asr/test',
  ]) {
    assert.ok(appJs.includes(sym), `studio-app.js 缺少 ${sym}`);
  }
  assert.doesNotMatch(appJs, /apiFetch\(\s*[^)]*\/ai\/api\/asr/);
  assert.doesNotMatch(appJs, /withBase\(\s*['"`]\/ai\/api\/asr/);

  // 沙箱行为验证：native <-> doubao <-> local 切换、平台探测、Web SpeechRecognition 回退接管
  const store = new Map();
  let uiSyncCount = 0;
  const subEl = { textContent: '' };
  const speechInstances = [];
  class FakeSpeechRecognition {
    constructor() {
      this.lang = '';
      this.interimResults = false;
      this.continuous = false;
      this.started = false;
      this.stopped = false;
      this.aborted = false;
      this.onresult = null;
      this.onerror = null;
      this.onend = null;
      speechInstances.push(this);
    }
    start() { this.started = true; }
    stop() {
      this.stopped = true;
      if (typeof this.onend === 'function') this.onend();
    }
    abort() { this.aborted = true; }
  }

  const inp = {
    value: '',
    selectionStart: 0,
    selectionEnd: 0,
    scrollHeight: 40,
    scrollTop: 0,
    setSelectionRange(a, b) { this.selectionStart = a; this.selectionEnd = b; },
  };
  const S = {
    voice: {
      state: 'idle',
      liveMode: false,
      holdActive: false,
      holdPointerId: null,
      holdCancel: false,
      holdFinishing: false,
      anchorPrefix: '',
      anchorSuffix: '',
      lastAppliedValue: '',
      startedAt: 0,
      tickTimer: null,
      maxTimer: null,
      tailTimer: null,
      reqGen: 0,
      nativeActive: false,
      nativeSessionId: '',
      nativeText: '',
      nativeSwitchToText: false,
      nativeFinishTimer: null,
      nativeStopResolve: null,
      speechRec: null,
      speechBuffer: '',
      streamSessionId: '',
      streamPendingChunks: [],
      chunks: [],
    },
  };
  const fns = [
    'lsGet',
    'lsSet',
    'smartJoinVoiceText',
    'applyLiveVoiceText',
    'getNativeAsrBridge',
    'getVoiceEnginePref',
    'setVoiceEnginePref',
    'getWebSpeechRecognitionCtor',
    'getNativeAsrPlatform',
    'getVoiceEngineDisplayLabel',
    'syncVoiceEngineUi',
    'shouldUseNativeAsr',
    'clearNativeVoiceState',
    'handleNativeAsrEvent',
    'startNativeVoiceRecording',
    'finalizeNativeVoiceRecording',
    'cancelVoiceRecording',
  ].map(name => extractFunctionSource(appJs, name)).join('\n');

  const winObj = {
    webkitSpeechRecognition: FakeSpeechRecognition,
    __aiHubHarmonyHost: false,
    top: null,
  };
  winObj.top = winObj;

  const ctx = {
    VOICE_ENGINE_STORAGE_KEY: 'agy_voice_engine',
    VOICE_MAX_SECONDS: 120,
    localStorage: {
      getItem: k => (store.has(k) ? store.get(k) : null),
      setItem: (k, v) => { store.set(k, String(v)); },
    },
    window: winObj,
    navigator: { userAgent: 'Mozilla/5.0 (Linux; Android 14) Chrome/126.0' },
    document: { activeElement: inp },
    S,
    $: id => {
      if (id === 'mobile-more-voice-sub') return subEl;
      if (id === 'composer-input') return inp;
      return null;
    },
    isReadonly: () => false,
    isMobileLayout: () => true,
    setMobileInputMode: () => {},
    insertVoiceTextIntoComposer: txt => { inp.value += txt; },
    genVoiceSessionId: () => 'sid_web_speech_01',
    releaseVoiceResources: () => {
      if (S.voice.tickTimer) { clearInterval(S.voice.tickTimer); S.voice.tickTimer = null; }
      if (S.voice.maxTimer) { clearTimeout(S.voice.maxTimer); S.voice.maxTimer = null; }
    },
    autoGrowInput: () => {},
    saveCurrentDraft: () => {},
    syncComposerState: () => {},
    syncVoiceUi: () => { uiSyncCount += 1; },
    showToast: () => {},
    stopAndTranscribeVoice: () => {},
    fetch: () => Promise.resolve({ ok: true }),
    setInterval,
    clearInterval,
    setTimeout,
    clearTimeout,
    Date,
    String,
    Boolean,
    Promise,
  };

  const api = vm.runInNewContext(
    `${fns}\n({ getVoiceEnginePref, setVoiceEnginePref, getNativeAsrPlatform, getWebSpeechRecognitionCtor, shouldUseNativeAsr, syncVoiceEngineUi, startNativeVoiceRecording, finalizeNativeVoiceRecording, cancelVoiceRecording })`,
    ctx
  );

  // 默认 native + 无 bridge 时：探测到 Android UA & Web SpeechRecognition，shouldUseNativeAsr 为 true
  assert.equal(api.getVoiceEnginePref(), 'native');
  assert.equal(api.getNativeAsrPlatform(), 'android');
  assert.equal(api.getWebSpeechRecognitionCtor(), FakeSpeechRecognition);
  assert.equal(api.shouldUseNativeAsr(), true);
  api.syncVoiceEngineUi();
  assert.equal(subEl.textContent, '本机（浏览器）');

  // 无 bridge 时使用 Web SpeechRecognition 平滑接管 liveMode
  assert.equal(api.startNativeVoiceRecording({ liveMode: true }), true);
  assert.equal(speechInstances.length, 1);
  const rec1 = speechInstances[0];
  assert.equal(rec1.lang, 'zh-CN');
  assert.equal(rec1.interimResults, true);
  assert.equal(rec1.continuous, true);
  assert.equal(rec1.started, true);
  rec1.onresult({ results: [[{ transcript: '浏览器本机语音' }]] });
  assert.equal(inp.value, '浏览器本机语音');
  await api.finalizeNativeVoiceRecording();
  assert.equal(rec1.stopped, true);
  assert.equal(S.voice.state, 'idle');
  assert.equal(S.voice.nativeActive, false);

  // 无 bridge 时取消录音触发 abort
  assert.equal(api.startNativeVoiceRecording({ liveMode: true }), true);
  const rec2 = speechInstances[1];
  api.cancelVoiceRecording({ silent: true });
  assert.equal(rec2.aborted, true);
  assert.equal(S.voice.state, 'idle');

  // 切换到 doubao / local 后应关闭本机优先并更新副标题
  assert.equal(api.setVoiceEnginePref('doubao'), 'doubao');
  assert.equal(api.getVoiceEnginePref(), 'doubao');
  assert.equal(api.shouldUseNativeAsr(), false);
  assert.equal(subEl.textContent, '豆包火山引擎');

  assert.equal(api.setVoiceEnginePref('local'), 'local');
  assert.equal(api.getVoiceEnginePref(), 'local');
  assert.equal(api.shouldUseNativeAsr(), false);
  assert.equal(subEl.textContent, '本地服务端');

  // 切回 native 且挂载鸿蒙 bridge（含 getPlatform）
  winObj.__aiHubNativeAsr = {
    getPlatform: () => 'harmony',
    isAvailable: () => true,
    start: () => true,
    stop: () => true,
    cancel: () => true,
  };
  assert.equal(api.setVoiceEnginePref('native'), 'native');
  assert.equal(api.getNativeAsrPlatform(), 'harmony');
  assert.equal(api.shouldUseNativeAsr(), true);
  assert.equal(subEl.textContent, '本机（鸿蒙）');
  assert.ok(uiSyncCount >= 1);
});

test('豆包实时识别防重、增量切分与手写打断: 覆盖 lastAppliedText、textBase 与 input/compositionstart 停麦', () => {
  const joinSrc = extractFunctionSource(appJs, 'smartJoinVoiceText');
  const applySrc = extractFunctionSource(appJs, 'applyLiveVoiceText');
  const bindSrc = extractFunctionSource(appJs, 'bindComposerAndInspectorEvents');

  assert.match(bindSrc, /!S\.voice\.applyingLiveText\s*&&\s*S\.voice\.state === 'recording'\s*&&\s*S\.voice\.liveMode[\s\S]*?cancelVoiceRecording\(\{\s*silent:\s*true\s*\}\)/);
  assert.match(bindSrc, /addEventListener\('compositionstart'[\s\S]*?S\.voice\.state === 'recording'\s*&&\s*S\.voice\.liveMode[\s\S]*?cancelVoiceRecording\(\{\s*silent:\s*true\s*\}\)/);

  const inp = {
    value: '前缀',
    scrollHeight: 60,
    scrollTop: 0,
    caret: 2,
    setSelectionRange(a, b) { this.caret = b; },
  };
  const S = {
    voice: {
      state: 'recording',
      liveMode: true,
      anchorPrefix: '前缀',
      anchorSuffix: '',
      lastAppliedValue: '前缀',
      lastAppliedText: '',
      textBase: '',
      applyingLiveText: false,
    },
  };
  let wasApplyingDuringSync = null;
  const ctx = {
    S,
    $: id => (id === 'composer-input' ? inp : null),
    isReadonly: () => false,
    autoGrowInput: () => {},
    saveCurrentDraft: () => {},
    syncComposerState: () => { wasApplyingDuringSync = S.voice.applyingLiveText; },
    syncVoiceUi: () => {},
  };
  const applyLiveVoiceText = vm.runInNewContext(`${joinSrc}\n(${applySrc})`, ctx);

  // 1. 首次写入实时识别结果
  applyLiveVoiceText('今天天气');
  assert.equal(inp.value, '前缀今天天气');
  assert.equal(S.voice.lastAppliedText, '今天天气');
  assert.equal(wasApplyingDuringSync, true);
  assert.equal(S.voice.applyingLiveText, false);

  // 2. 用户修改输入框后，相同识别文本重复回调绝不重复追加
  inp.value = '前缀手动改写';
  applyLiveVoiceText('今天天气');
  assert.equal(inp.value, '前缀手动改写');

  // 3. 用户编辑后产生包含旧前缀的增量文本，仅追加增量部分（不重复旧前缀）
  applyLiveVoiceText('今天天气真不错');
  assert.equal(inp.value, '前缀手动改写真不错');
  assert.equal(S.voice.textBase, '今天天气');
  assert.equal(S.voice.lastAppliedText, '今天天气真不错');

  // 4. 在沙箱中验证 bindComposerAndInspectorEvents 的 input / compositionstart 自动静默停麦
  const listeners = new Map();
  const cancelCalls = [];
  const fakeInp = {
    addEventListener(ev, fn) {
      if (!listeners.has(ev)) listeners.set(ev, []);
      listeners.get(ev).push(fn);
    },
  };
  const bindCtx = {
    S: {
      voice: { state: 'recording', liveMode: true, applyingLiveText: false },
      slashMenu: { open: false, items: [] },
    },
    $: id => (id === 'composer-input' ? fakeInp : null),
    window: { addEventListener: () => {} },
    document: { addEventListener: () => {}, querySelector: () => null },
    autoGrowInput: () => {},
    saveCurrentDraft: () => {},
    syncComposerState: () => {},
    updateSlashMenuFromInput: () => {},
    handleVisibilityStateChange: () => {},
    cancelVoiceRecording: opts => { cancelCalls.push({ silent: Boolean(opts && opts.silent) }); bindCtx.S.voice.state = 'idle'; bindCtx.S.voice.liveMode = false; },
  };
  const bindFn = vm.runInNewContext(`(${bindSrc})`, bindCtx);
  bindFn();

  // applyingLiveText=true 时触发 input 不应取消录音
  bindCtx.S.voice.applyingLiveText = true;
  for (const fn of listeners.get('input') || []) fn();
  assert.equal(cancelCalls.length, 0);

  // 手动输入触发 input 立即静默取消录制
  bindCtx.S.voice.applyingLiveText = false;
  for (const fn of listeners.get('input') || []) fn();
  assert.deepEqual(cancelCalls, [{ silent: true }]);

  // 恢复录制态，触发 compositionstart 立即静默取消录制
  bindCtx.S.voice.state = 'recording';
  bindCtx.S.voice.liveMode = true;
  for (const fn of listeners.get('compositionstart') || []) fn();
  assert.deepEqual(cancelCalls, [{ silent: true }, { silent: true }]);
});

test('火山官方额度展示与 IAM AK/SK 设置弹窗交互: 覆盖副标题余量、缓存去重、保存/试查/清空', async () => {
  for (const token of ['.voice-quota-card', '.voice-quota-main', '.voice-quota-meta']) {
    assert.ok(css.includes(token), `studio.css 缺少 ${token}`);
  }
  for (const sym of [
    'function loadDoubaoQuota(',
    '/ai/api/asr/quota',
    've-volc-ak',
    've-volc-sk',
    've-volc-project',
    'btn-ve-quota-save',
    'btn-ve-quota-refresh',
    'btn-ve-quota-clear',
    'clearVolcIam',
  ]) {
    assert.ok(appJs.includes(sym), `studio-app.js 缺少 ${sym}`);
  }
  assert.doesNotMatch(appJs, /apiFetch\(\s*[^)]*\/ai\/api\/asr/);
  assert.doesNotMatch(appJs, /withBase\(\s*['"`]\/ai\/api\/asr/);

  const store = new Map([['agy_voice_engine', 'doubao']]);
  const subEl = { textContent: '' };
  const fetchCalls = [];
  let mockQuotaGet = {
    ok: true,
    configured: true,
    found: true,
    resourceId: 'volc.seedasr.sauc.duration',
    projectName: 'default',
    shortLabel: '剩 19.98h',
    detailLabel: '剩余 19.98 / 20.00 小时 · 有效期至 2027-06-06',
    packCount: 1,
  };
  let mockConfigGet = {
    ok: true,
    doubao: {
      configured: true,
      authMode: 'apikey',
      resourceId: 'volc.seedasr.sauc.duration',
      mode: 'stream',
      apiKeyMask: 'ak_***89',
      quotaConfigured: false,
      volcAccessKeyIdMask: '',
      volcSecretAccessKeyMask: '',
      volcProjectName: 'default',
    },
    local: { configured: true },
  };

  const S = {
    voice: {
      doubaoQuota: null,
      doubaoQuotaLoading: false,
      doubaoQuotaFetchedAt: 0,
      doubaoQuotaPromise: null,
    },
  };

  const fns = [
    'lsGet',
    'lsSet',
    'getNativeAsrBridge',
    'getVoiceEnginePref',
    'setVoiceEnginePref',
    'getWebSpeechRecognitionCtor',
    'getNativeAsrPlatform',
    'loadDoubaoQuota',
    'getVoiceEngineDisplayLabel',
    'syncVoiceEngineUi',
    'openVoiceEngineModal',
  ].map(name => extractFunctionSource(appJs, name)).join('\n');

  const inputMap = new Map();
  let lastWrap = null;
  function makeFakeElement() {
    const listeners = new Map();
    let htmlStr = '';
    const el = {
      isConnected: true,
      scrollTop: 0,
      addEventListener(ev, fn) {
        if (!listeners.has(ev)) listeners.set(ev, []);
        listeners.get(ev).push(fn);
      },
      async dispatch(evName, target) {
        for (const fn of listeners.get(evName) || []) {
          await fn({ target });
        }
      },
      querySelector(sel) {
        if (sel === '.modal-body') return { scrollTop: 0 };
        if (sel.startsWith('#ve-')) {
          const id = sel.slice(1);
          if (!inputMap.has(id)) inputMap.set(id, { id, value: id === 've-volc-project' ? 'default' : '' });
          return inputMap.get(id);
        }
        return null;
      },
      querySelectorAll() { return []; },
      get innerHTML() { return htmlStr; },
      set innerHTML(v) {
        htmlStr = String(v);
        const ridMatch = /id="ve-resource-id"[^>]*value="([^"]*)"/.exec(htmlStr);
        if (ridMatch) inputMap.set('ve-resource-id', { id: 've-resource-id', value: ridMatch[1] });
        const projMatch = /id="ve-volc-project"[^>]*value="([^"]*)"/.exec(htmlStr);
        if (projMatch) inputMap.set('ve-volc-project', { id: 've-volc-project', value: projMatch[1] });
      },
    };
    lastWrap = el;
    return el;
  }

  const fakeTarget = selector => ({
    id: selector.startsWith('#') ? selector.slice(1) : '',
    closest(sel) {
      return sel.split(',').map(s => s.trim()).includes(selector) ? this : null;
    },
  });

  const ctx = {
    VOICE_ENGINE_STORAGE_KEY: 'agy_voice_engine',
    DOUBAO_ASR_PRESETS: [{ id: 'volc.seedasr.sauc.duration', label: '豆包流式 2.0（推荐）' }],
    localStorage: {
      getItem: k => (store.has(k) ? store.get(k) : null),
      setItem: (k, v) => { store.set(k, String(v)); },
    },
    window: { top: null },
    navigator: { userAgent: 'Mozilla/5.0' },
    document: { createElement: () => makeFakeElement() },
    S,
    $: id => (id === 'mobile-more-voice-sub' ? subEl : null),
    esc: s => String(s == null ? '' : s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c])),
    isAiHubEmbed: () => true,
    isReadonly: () => false,
    closeSlashMenu: () => {},
    openModal: () => {},
    fetch: async (url, init = {}) => {
      const method = (init && init.method) || 'GET';
      const body = init && init.body ? JSON.parse(init.body) : null;
      fetchCalls.push({ url, method, body });
      if (url === '/ai/api/asr/config' && method === 'GET') {
        return { ok: true, status: 200, text: async () => JSON.stringify(mockConfigGet) };
      }
      if (url === '/ai/api/asr/config' && method === 'POST') {
        if (body && body.clearVolcIam) {
          mockConfigGet.doubao.quotaConfigured = false;
          mockConfigGet.doubao.volcAccessKeyIdMask = '';
          mockConfigGet.doubao.volcSecretAccessKeyMask = '';
          mockQuotaGet = { ok: true, configured: false, found: false, message: '未配置火山 IAM AK/SK' };
        } else {
          if (body && body.volcAccessKeyId) {
            mockConfigGet.doubao.quotaConfigured = true;
            mockConfigGet.doubao.volcAccessKeyIdMask = 'AKLT***12';
          }
          if (body && body.volcSecretAccessKey) {
            mockConfigGet.doubao.volcSecretAccessKeyMask = 'sk***99';
          }
          if (body && body.volcProjectName) {
            mockConfigGet.doubao.volcProjectName = body.volcProjectName;
          }
        }
        return { ok: true, status: 200, text: async () => JSON.stringify(mockConfigGet) };
      }
      if (url === '/ai/api/asr/quota' || url === '/ai/api/asr/quota?refresh=1') {
        if (method === 'POST') {
          return {
            ok: true,
            status: 200,
            text: async () => JSON.stringify({
              ok: true,
              configured: true,
              found: true,
              resourceId: 'volc.seedasr.sauc.duration',
              projectName: (body && body.volcProjectName) || 'default',
              shortLabel: '剩 12h',
              detailLabel: '剩余 12.00 / 20.00 小时',
            }),
          };
        }
        return { ok: true, status: 200, text: async () => JSON.stringify(mockQuotaGet) };
      }
      return { ok: false, status: 404, text: async () => '{}' };
    },
    Date,
    String,
    Boolean,
    Promise,
  };
  ctx.window.top = ctx.window;

  const api = vm.runInNewContext(
    `${fns}\n({ loadDoubaoQuota, syncVoiceEngineUi, getVoiceEngineDisplayLabel, openVoiceEngineModal })`,
    ctx
  );

  // 1. 未查到/未配置时仅展示基础名称
  api.syncVoiceEngineUi();
  assert.equal(subEl.textContent, '豆包火山引擎');

  // 2. 拉取额度后自动拼接余量并在 60s 内走缓存
  await api.loadDoubaoQuota();
  assert.equal(subEl.textContent, '豆包火山引擎 · 剩 19.98h');
  const firstQuotaCalls = fetchCalls.filter(c => c.url.startsWith('/ai/api/asr/quota')).length;
  assert.equal(firstQuotaCalls, 1);
  await api.loadDoubaoQuota();
  assert.equal(fetchCalls.filter(c => c.url.startsWith('/ai/api/asr/quota')).length, 1);

  // 3. 额度未找到或未配置时不显示余量后缀
  mockQuotaGet = { ok: true, configured: false, found: false };
  await api.loadDoubaoQuota({ force: true });
  assert.equal(subEl.textContent, '豆包火山引擎');
  assert.ok(fetchCalls.some(c => c.url === '/ai/api/asr/quota?refresh=1'));

  // 4. 打开弹窗：保存 AK/SK -> 试查 -> 清空 AK/SK
  mockQuotaGet = {
    ok: true,
    configured: true,
    found: true,
    resourceId: 'volc.seedasr.sauc.duration',
    projectName: 'voice-proj',
    shortLabel: '剩 19.5h',
    detailLabel: '剩余 19.50 / 20.00 小时 · 有效期至 2027-06-06',
    packCount: 2,
  };
  api.openVoiceEngineModal();
  await new Promise(r => setTimeout(r, 10));
  assert.ok(lastWrap.innerHTML.includes('官方额度查询（火山 IAM AK/SK）'));
  assert.ok(lastWrap.innerHTML.includes('btn-ve-quota-save'));
  assert.ok(lastWrap.innerHTML.includes('btn-ve-quota-refresh'));

  // 填写 AK/SK 并点击保存并查额度
  inputMap.set('ve-volc-ak', { id: 've-volc-ak', value: 'AKLT_TEST_1234' });
  inputMap.set('ve-volc-sk', { id: 've-volc-sk', value: 'SK_TEST_5678' });
  inputMap.set('ve-volc-project', { id: 've-volc-project', value: 'voice-proj' });
  await lastWrap.dispatch('click', fakeTarget('#btn-ve-quota-save'));
  await new Promise(r => setTimeout(r, 10));

  const saveCfgCall = fetchCalls.find(c => c.url === '/ai/api/asr/config' && c.method === 'POST' && c.body && c.body.volcAccessKeyId === 'AKLT_TEST_1234');
  assert.ok(saveCfgCall, '应提交火山 IAM AK/SK 到 /ai/api/asr/config');
  assert.equal(saveCfgCall.body.volcSecretAccessKey, 'SK_TEST_5678');
  assert.equal(saveCfgCall.body.volcProjectName, 'voice-proj');
  assert.equal(subEl.textContent, '豆包火山引擎 · 剩 19.5h');
  assert.ok(lastWrap.innerHTML.includes('剩余 19.50 / 20.00 小时 · 有效期至 2027-06-06'));
  assert.ok(lastWrap.innerHTML.includes('btn-ve-quota-clear'), '已配置 AK/SK 后应展示清空按钮');

  // 填写临时未保存 AK 后点击刷新额度应走 POST /ai/api/asr/quota 试查
  inputMap.set('ve-volc-ak', { id: 've-volc-ak', value: 'AKLT_OVERRIDE' });
  inputMap.set('ve-volc-sk', { id: 've-volc-sk', value: '' });
  await lastWrap.dispatch('click', fakeTarget('#btn-ve-quota-refresh'));
  await new Promise(r => setTimeout(r, 10));
  const testQuotaCall = fetchCalls.find(c => c.url === '/ai/api/asr/quota' && c.method === 'POST');
  assert.ok(testQuotaCall, '填写未保存 AK/SK 时刷新应 POST /ai/api/asr/quota 试查');
  assert.equal(testQuotaCall.body.volcAccessKeyId, 'AKLT_OVERRIDE');
  assert.equal(subEl.textContent, '豆包火山引擎 · 剩 12h');

  // 点击清空 AK/SK 应发送 clearVolcIam: true 并清空额度状态
  await lastWrap.dispatch('click', fakeTarget('#btn-ve-quota-clear'));
  await new Promise(r => setTimeout(r, 10));
  const clearCall = fetchCalls.find(c => c.url === '/ai/api/asr/config' && c.method === 'POST' && c.body && c.body.clearVolcIam === true);
  assert.ok(clearCall, '清空应发送 { clearVolcIam: true }');
  assert.equal(S.voice.doubaoQuota, null);
  assert.equal(subEl.textContent, '豆包火山引擎');
});
