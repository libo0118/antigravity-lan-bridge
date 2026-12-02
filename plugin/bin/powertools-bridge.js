'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { pathToFileURL } = require('url');

const VALID_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}$/;
const BUILTIN_VERSION = 'builtin-2.19.8';
const DEFAULT_DETECT_TTL_MS = 10000;
const DEFAULT_FAIL_BACKOFF_MS = 30000;
const RATE_REFRESH_TTL_MS = 24 * 60 * 60 * 1000;
const RATE_FAIL_BACKOFF_MS = 15 * 60 * 1000;
const MAX_CACHE_ENTRIES = 32;
const MAX_SUBAGENT_CACHE_ENTRIES = 128;
const MAX_SUBAGENTS_PER_THREAD = 40;

const DEFAULT_SETTINGS = Object.freeze({
  enabled: true,
  contextRing: true,
  speedStats: true,
  progress: true,
  turnMeta: true,
  subagentTelemetry: true,
  tone: 'semantic',
  compact: false,
  currency: 'USD',
  pricingMode: 'standard',
  tokenUnit: 'compact',
});

function readJsonSafe(filePath) {
  try {
    if (!fs.existsSync(filePath)) return null;
    return JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch {
    return null;
  }
}

function statStamp(filePath) {
  try {
    const st = fs.statSync(filePath);
    return `${Math.trunc(st.mtimeMs)}:${st.size}`;
  } catch {
    return '0';
  }
}

function isAuxRequest(r) {
  return Boolean(r && (r.kind === 'compaction' || r.role === 'compaction' || r.kind === 'checkpoint' || r.role === 'checkpoint'));
}

function normalizeSettings(raw) {
  const s = raw && typeof raw === 'object' ? raw : {};
  const rawTone = s.tone !== undefined ? s.tone : s.composerIndicatorTone;
  const rawCompact = s.compact !== undefined ? s.compact : s.composerIndicatorCompact;
  return {
    enabled: s.enabled !== false,
    contextRing: s.contextRing !== false,
    speedStats: s.speedStats !== false,
    progress: s.progress !== false,
    turnMeta: s.turnMeta !== false,
    subagentTelemetry: s.subagentTelemetry !== false,
    tone: rawTone === 'muted' ? 'muted' : DEFAULT_SETTINGS.tone,
    compact: Boolean(rawCompact),
    currency: s.currency === 'CNY' ? 'CNY' : 'USD',
    pricingMode: s.pricingMode === 'promo' ? 'promo' : 'standard',
    tokenUnit: s.tokenUnit === 'full' ? 'full' : 'compact',
  };
}

function writeJsonAtomic(filePath, data) {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  const tmpPath = `${filePath}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2, 8)}`;
  try {
    fs.writeFileSync(tmpPath, JSON.stringify(data, null, 2) + '\n', 'utf8');
    fs.renameSync(tmpPath, filePath);
  } catch (err) {
    try { if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath); } catch {}
    throw err;
  }
}

function truncateText(value, maxLen) {
  const s = typeof value === 'string' ? value : '';
  if (!s || s.length <= maxLen) return s;
  return s.slice(0, maxLen) + '…';
}

function mapThreadStepToolName(step) {
  if (!step || typeof step !== 'object') return '';
  if (step.kind === 'command') return 'run_command';
  if (step.kind === 'edit') return 'edit_file';
  if (step.kind === 'explore' || step.kind === 'search') return 'search';
  if (step.kind === 'mcp') return step.toolName || step.title || 'mcp_tool';
  return step.toolName || step.title || '';
}

function buildExecutionHint(cascadeId, thread) {
  if (!thread || typeof thread !== 'object' || !VALID_ID_RE.test(String(cascadeId || ''))) return null;
  const turns = Array.isArray(thread.turns) ? thread.turns : [];
  const lastTurn = turns.length ? turns[turns.length - 1] : null;
  const startIdx = lastTurn && Number.isInteger(lastTurn.firstStepIndex) ? lastTurn.firstStepIndex : null;
  if (startIdx == null) return null;

  const running = Boolean(thread.running);
  const subagents = Array.isArray(thread.subagents) ? thread.subagents : [];
  const activeSubagents = subagents
    .filter(s => s && s.status === 'running')
    .map(s => ({ id: s.id, title: s.title || '' }));
  const bgTasks = Array.isArray(thread.backgroundTasks) ? thread.backgroundTasks : [];
  const pending = Array.isArray(thread.pendingInteractions) ? thread.pendingInteractions : [];

  let runningToolName = '';
  if (lastTurn && Array.isArray(lastTurn.blocks)) {
    for (let i = lastTurn.blocks.length - 1; i >= 0; i--) {
      const blk = lastTurn.blocks[i];
      if (!blk) continue;
      if (blk.type === 'workGroup' && Array.isArray(blk.steps)) {
        for (let j = blk.steps.length - 1; j >= 0; j--) {
          const st = blk.steps[j];
          if (st && st.status === 'running' && st.kind !== 'thinking') {
            runningToolName = mapThreadStepToolName(st);
            if (runningToolName) break;
          }
        }
      }
      if (runningToolName) break;
    }
  }

  const waiting = pending.some(it => it && it.mode !== 'reply');
  const notFullyIdle = activeSubagents.length > 0 || bgTasks.length > 0 || Number(thread.activeTaskCount) > 0;
  const status = running ? 2 : 1;

  let live = null;
  if (running || waiting || runningToolName) {
    live = {
      waiting,
      toolName: runningToolName || (waiting ? 'waiting' : ''),
      lastCase: runningToolName ? 'toolCall' : '',
      lastStatus: runningToolName ? 2 : 0,
      hasThinking: Boolean(thread.currentFocus && /思考|think/i.test(thread.currentFocus)),
      hasResponse: false,
      toolCallCount: runningToolName ? 1 : 0,
      genError: '',
      errorText: '',
    };
  }

  return {
    conversationId: cascadeId,
    turnStartStepIndex: startIdx,
    userTurnStartStepIndex: startIdx,
    status,
    terminationReason: running ? 0 : 4,
    activeSubagents,
    notFullyIdle,
    live,
  };
}

function buildCompactPayload({ parsed, det, rates, fxRate, settings }) {
  const cw = parsed.contextWindow || {};
  const tel = parsed.telemetry || {};
  const prog = parsed.progress || {};

  const categories = Array.isArray(cw.categories)
    ? cw.categories.slice(0, 12).map(c => ({
        key: c.key || '',
        label: c.label || '',
        tokens: Number(c.tokens) || 0,
        percent: c.percent != null ? Number(c.percent) : null,
        estimated: Boolean(c.estimated),
        tone: c.tone || '',
      }))
    : [];

  const models = Array.isArray(cw.models)
    ? cw.models.slice(0, 6).map(m => ({
        key: m.key || '',
        role: m.role || '',
        shortName: m.shortName || '',
        fullName: m.fullName || '',
        usedTokens: Number(m.usedTokens) || 0,
        maxTokens: m.maxTokens != null ? Number(m.maxTokens) : null,
        usedPercent: m.usedPercent != null ? Number(m.usedPercent) : null,
        compactions: Number(m.compactions) || 0,
        isCurrent: Boolean(m.isCurrent),
      }))
    : [];

  const requests = Array.isArray(parsed.requests) ? parsed.requests : [];
  const decodeReqs = requests.filter(r => !isAuxRequest(r) && Number.isFinite(r.tps));
  const recentSpeeds = decodeReqs.slice(-14).map(r => Number(r.tps));

  const tasks = Array.isArray(prog.tasks)
    ? prog.tasks.map(t => ({
        title: String(t && t.title ? t.title : ''),
        status: String(t && t.status ? t.status : 'pending'),
      }))
    : [];

  const recentActivity = Array.isArray(prog.recentActivity)
    ? prog.recentActivity.slice(-6).map(a => ({
        id: String(a.id || ''),
        label: truncateText(String(a.label || ''), 80),
        detail: truncateText(String(a.detail || ''), 220),
        groupKey: String(a.groupKey || ''),
        status: String(a.status || 'complete'),
        durationMs: Number.isFinite(a.durationMs) ? Math.round(a.durationMs) : null,
      }))
    : [];

  let sessionCostUsd = null;
  let estimateFn = null;
  if (det.estimateRequestsCost && Array.isArray(rates) && rates.length) {
    estimateFn = list => det.estimateRequestsCost(list, rates, { pricingMode: settings.pricingMode });
    try {
      sessionCostUsd = estimateFn(requests);
    } catch {
      sessionCostUsd = null;
    }
  }

  const indexedReqs = estimateFn
    ? requests.filter(r => !isAuxRequest(r) && Number.isInteger(r.stepIndex)).sort((a, b) => a.stepIndex - b.stepIndex)
    : [];
  let reqCursor = 0;
  const turnsMeta = (Array.isArray(parsed.turns) ? parsed.turns : []).map(turn => {
    let costUsd = null;
    if (estimateFn && indexedReqs.length) {
      while (reqCursor < indexedReqs.length && indexedReqs[reqCursor].stepIndex < turn.stepIndexStart) reqCursor++;
      const sliceStart = reqCursor;
      while (reqCursor < indexedReqs.length && indexedReqs[reqCursor].stepIndex <= turn.stepIndexEnd) reqCursor++;
      if (reqCursor > sliceStart) {
        try {
          costUsd = estimateFn(indexedReqs.slice(sliceStart, reqCursor));
        } catch {
          costUsd = null;
        }
      }
    }
    return {
      turnNumber: Number(turn.turnNumber) || 0,
      stepIndexStart: Number(turn.stepIndexStart) || 0,
      stepIndexEnd: Number(turn.stepIndexEnd) || 0,
      shortModel: turn.shortModel || '',
      models: Array.isArray(turn.models) ? turn.models.slice(0, 4) : [],
      modelName: turn.modelName || '',
      newInputTokens: Number(turn.newInputTokens) || 0,
      cacheReadTokens: Number(turn.cacheReadTokens) || 0,
      totalInputTokens: Number(turn.totalInputTokens) || 0,
      outputTokens: Number(turn.outputTokens) || 0,
      thinkingTokens: Number(turn.thinkingTokens) || 0,
      cacheHitPercent: turn.cacheHitPercent != null ? Number(turn.cacheHitPercent) : null,
      requestCount: Number(turn.requestCount) || 0,
      tps: turn.tps != null ? Number(turn.tps) : null,
      costUsd: typeof costUsd === 'number' && Number.isFinite(costUsd) ? costUsd : null,
    };
  });

  return {
    available: true,
    hasData: true,
    version: det.version || '',
    settings: {
      contextRing: settings.contextRing,
      speedStats: settings.speedStats,
      progress: settings.progress,
      turnMeta: settings.turnMeta,
      subagentTelemetry: settings.subagentTelemetry,
      tone: settings.tone,
      compact: settings.compact,
      currency: settings.currency,
      fxRate,
      tokenUnit: settings.tokenUnit,
    },
    contextWindow: {
      usedPercent: cw.usedPercent != null ? Number(cw.usedPercent) : null,
      usedTokens: Number(cw.usedTokens) || 0,
      maxTokens: cw.maxTokens != null ? Number(cw.maxTokens) : null,
      compactedPending: Boolean(cw.compactedPending),
      preCompactUsedTokens: cw.preCompactUsedTokens != null ? Number(cw.preCompactUsedTokens) : null,
      preCompactPercent: cw.preCompactPercent != null ? Number(cw.preCompactPercent) : null,
      inputTokens: Number(cw.inputTokens) || 0,
      cacheReadTokens: Number(cw.cacheReadTokens) || 0,
      outputTokens: Number(cw.outputTokens) || 0,
      categories,
      models,
      hasOrchestrator: Boolean(cw.hasOrchestrator),
      compactions: Number(cw.compactions) || 0,
    },
    telemetry: {
      turnCount: Number(tel.turnCount) || 0,
      stepCount: Number(tel.stepCount) || 0,
      latestTps: tel.latestTps != null ? Number(tel.latestTps) : null,
      tps: tel.tps != null ? Number(tel.tps) : null,
      peakTps: tel.peakTps != null ? Number(tel.peakTps) : null,
      avgTtftMs: tel.avgTtftMs != null ? Number(tel.avgTtftMs) : null,
      modelTimeMs: Number.isFinite(tel.modelTimeMs) ? Math.round(tel.modelTimeMs) : null,
      toolTimeMs: Number.isFinite(tel.toolTimeMs) ? Math.round(tel.toolTimeMs) : null,
      cacheHitPercent: tel.cacheHitPercent != null ? Number(tel.cacheHitPercent) : null,
      requestCount: Number(tel.requestCount) || 0,
      errorCount: Number(tel.errorCount) || 0,
      toolCount: Number(tel.toolCount) || 0,
      inputTokens: Number(tel.inputTokens) || 0,
      cacheReadTokens: Number(tel.cacheReadTokens) || 0,
      outputTokens: Number(tel.outputTokens) || 0,
      thinkingTokens: Number(tel.thinkingTokens) || 0,
      totalTokens: Number(tel.totalTokens) || 0,
      costUsd: typeof sessionCostUsd === 'number' && Number.isFinite(sessionCostUsd) ? sessionCostUsd : null,
      recentSpeeds,
    },
    progress: {
      tasks,
      completed: Number(prog.completed) || 0,
      total: Number(prog.total) || 0,
      percent: prog.percent != null ? Number(prog.percent) : null,
      title: truncateText(String(prog.title || ''), 120),
      current: truncateText(String(prog.current || ''), 120),
      status: String(prog.status || 'idle'),
      source: String(prog.source || ''),
      startedAtMs: Number.isFinite(prog.startedAtMs) ? prog.startedAtMs : null,
      updatedAtMs: Number.isFinite(prog.updatedAtMs) ? prog.updatedAtMs : null,
      elapsedMs: Number.isFinite(prog.elapsedMs) ? prog.elapsedMs : null,
      toolCount: Number(prog.toolCount) || 0,
      recentActivity,
      phase: String(prog.phase || ''),
      phaseDetail: truncateText(String(prog.phaseDetail || ''), 120),
      phaseStartedAtMs: Number.isFinite(prog.phaseStartedAtMs) ? prog.phaseStartedAtMs : null,
      phaseElapsedMs: Number.isFinite(prog.phaseElapsedMs) ? prog.phaseElapsedMs : null,
      retryCount: Number(prog.retryCount) || 0,
      retryError: truncateText(String(prog.retryError || ''), 200),
      retrySummary: prog.retrySummary && typeof prog.retrySummary === 'object' ? prog.retrySummary : null,
      activeSubagentCount: Number(prog.activeSubagentCount) || 0,
      stale: Boolean(prog.stale),
    },
    turnsMeta,
  };
}

function createPowertoolsBridge(opts = {}) {
  const homeDir = opts.homeDir || os.homedir();
  const builtinDir = opts.builtinDir || path.join(__dirname, 'powertools-builtin');
  const libDir = opts.builtinDir
    ? opts.builtinDir
    : (opts.pluginDir ? path.join(opts.pluginDir, 'lib') : builtinDir);
  const appDataDir = opts.appDataDir || process.env.ANTIGRAVITY_APP_DATA_DIR || path.join(homeDir, '.gemini', 'antigravity');
  const pluginDataDir = opts.pluginDataDir
    || process.env.AGY_BRIDGE_DATA
    || process.env.PLUGIN_DATA
    || path.join(appDataDir, 'plugin_data', 'antigravity-lan-bridge');
  const settingsFileName = opts.settingsFileName || 'telemetry-settings.json';
  const settingsPath = path.join(pluginDataDir, settingsFileName);
  const detectTtlMs = Number.isFinite(Number(opts.detectTtlMs)) ? Number(opts.detectTtlMs) : DEFAULT_DETECT_TTL_MS;
  const failBackoffMs = Number.isFinite(Number(opts.failBackoffMs)) ? Number(opts.failBackoffMs) : DEFAULT_FAIL_BACKOFF_MS;
  const autoRefresh = opts.autoRefresh !== false;
  const pricingFetcher = typeof opts.pricingFetcher === 'function' ? opts.pricingFetcher : null;
  const fxFetcher = typeof opts.fxFetcher === 'function' ? opts.fxFetcher : null;

  let cachedDetect = null;
  let cachedDetectAt = 0;
  let lastLoadFailedAt = 0;
  let loadedMods = null;
  let loadedSourceDir = '';
  let loadingPromise = null;
  let pricingStore = null;
  let fxStore = null;
  let pricingRefreshInFlight = null;
  let fxRefreshInFlight = null;
  let lastPricingRefreshFailAt = 0;
  let lastFxRefreshFailAt = 0;
  const sessionCache = new Map();
  const subagentCache = new Map();

  function detectInstallation({ force = false } = {}) {
    const now = Date.now();
    if (!force && cachedDetect && (now - cachedDetectAt) < detectTtlMs) {
      return cachedDetect;
    }

    const parserPath = path.join(libDir, 'session-parser.mjs');
    if (!fs.existsSync(parserPath)) {
      cachedDetect = { available: false, reason: 'missing_builtin_parser', version: '' };
      cachedDetectAt = now;
      return cachedDetect;
    }

    const rawSettings = readJsonSafe(settingsPath);
    const settings = normalizeSettings(rawSettings);
    if (!settings.enabled) {
      cachedDetect = { available: false, reason: 'disabled', version: BUILTIN_VERSION, settings };
      cachedDetectAt = now;
      return cachedDetect;
    }

    if (lastLoadFailedAt > 0 && (now - lastLoadFailedAt) < failBackoffMs) {
      cachedDetect = { available: false, reason: 'load_error', version: BUILTIN_VERSION, settings };
      cachedDetectAt = now;
      return cachedDetect;
    }

    cachedDetect = {
      available: true,
      reason: 'ok',
      source: 'builtin',
      version: BUILTIN_VERSION,
      pluginDir: libDir,
      libDir,
      appDataDir,
      pluginDataDir,
      settings,
    };
    cachedDetectAt = now;
    return cachedDetect;
  }

  async function loadModules(det) {
    const targetDir = (det && det.libDir) || libDir;
    if (loadedMods && loadedSourceDir === targetDir) return loadedMods;
    if (loadingPromise) return loadingPromise;
    loadingPromise = (async () => {
      try {
        const parserUrl = pathToFileURL(path.join(targetDir, 'session-parser.mjs')).href;
        const parserMod = await import(parserUrl);
        if (typeof parserMod.parseSessionData !== 'function') {
          throw new Error('session-parser.mjs missing parseSessionData');
        }
        let createPricingStore = null;
        let createExchangeRateStore = null;
        let estimateRequestsCost = null;
        let summarizeSubagentSession = null;
        let shortSubagentModel = null;
        try {
          const pricingMod = await import(pathToFileURL(path.join(targetDir, 'pricing.mjs')).href);
          createPricingStore = pricingMod.createPricingStore || null;
          createExchangeRateStore = pricingMod.createExchangeRateStore || null;
        } catch {}
        try {
          const subMod = await import(pathToFileURL(path.join(targetDir, 'subagents.mjs')).href);
          estimateRequestsCost = subMod.estimateRequestsCost || null;
          summarizeSubagentSession = subMod.summarizeSubagentSession || null;
          shortSubagentModel = subMod.shortSubagentModel || null;
        } catch {}
        loadedMods = {
          parseSessionData: parserMod.parseSessionData,
          createPricingStore,
          createExchangeRateStore,
          estimateRequestsCost,
          summarizeSubagentSession,
          shortSubagentModel,
        };
        loadedSourceDir = targetDir;
        lastLoadFailedAt = 0;
        return loadedMods;
      } catch (e) {
        lastLoadFailedAt = Date.now();
        cachedDetect = null;
        loadedMods = null;
        loadedSourceDir = '';
        return null;
      } finally {
        loadingPromise = null;
      }
    })();
    return loadingPromise;
  }

  function getConversationFiles(cascadeId) {
    return {
      dbPath: path.join(appDataDir, 'conversations', `${cascadeId}.db`),
      walPath: path.join(appDataDir, 'conversations', `${cascadeId}.db-wal`),
      transcriptPath: path.join(appDataDir, 'brain', cascadeId, '.system_generated', 'logs', 'transcript.jsonl'),
      taskMdPath: path.join(appDataDir, 'brain', cascadeId, 'task.md'),
      settingsPath,
      pricingPath: path.join(pluginDataDir, 'pricing.json'),
      fxPath: path.join(pluginDataDir, 'fx-rate.json'),
    };
  }

  function getQuickStamp(cascadeId, extraIds = null) {
    if (!VALID_ID_RE.test(String(cascadeId || ''))) return '';
    const det = detectInstallation();
    if (!det.available) return '';
    const f = getConversationFiles(cascadeId);
    const dbStamp = statStamp(f.dbPath);
    const walStamp = statStamp(f.walPath);
    const trStamp = statStamp(f.transcriptPath);
    if (dbStamp === '0' && trStamp === '0') return '';
    let base = `${dbStamp}|${walStamp}|${trStamp}|${statStamp(f.taskMdPath)}|${statStamp(f.settingsPath)}|${statStamp(f.pricingPath)}|${statStamp(f.fxPath)}`;
    if (Array.isArray(extraIds) && extraIds.length && det.settings && det.settings.subagentTelemetry !== false) {
      const parts = [];
      for (const sid of extraIds.slice(0, 12)) {
        if (!VALID_ID_RE.test(String(sid || ''))) continue;
        const sf = getConversationFiles(sid);
        parts.push(`${sid}:${statStamp(sf.dbPath)}:${statStamp(sf.walPath)}:${statStamp(sf.transcriptPath)}`);
      }
      if (parts.length) base += '|subs=' + parts.join(',');
    }
    return base;
  }

  function readSingleSubagentSummary(subId, { mods, rates, pricingMode, pricingStamp }) {
    if (!VALID_ID_RE.test(String(subId || ''))) return null;
    const f = getConversationFiles(subId);
    const dbStamp = statStamp(f.dbPath);
    const trStamp = statStamp(f.transcriptPath);
    if (dbStamp === '0' && trStamp === '0') return null;

    const cacheKey = `${subId}|${dbStamp}|${statStamp(f.walPath)}|${trStamp}|${pricingStamp}|${pricingMode}`;
    if (subagentCache.has(cacheKey)) {
      const hit = subagentCache.get(cacheKey);
      subagentCache.delete(cacheKey);
      subagentCache.set(cacheKey, hit);
      return hit;
    }

    let parsed;
    try {
      parsed = mods.parseSessionData(subId, {
        includeSessions: false,
        strict: true,
        execution: null,
        appDataDir,
      });
    } catch {
      return null;
    }
    if (!parsed || !parsed.conversationId) return null;

    let summary = null;
    if (mods.summarizeSubagentSession) {
      try {
        summary = mods.summarizeSubagentSession(parsed, rates, { pricingMode });
      } catch {
        summary = null;
      }
    }
    const cw = (summary && summary.contextWindow) || parsed.contextWindow || {};
    const tel = (summary && summary.telemetry) || parsed.telemetry || {};
    const hasActivity = (Number(tel.stepCount) || 0) > 0 || (Number(tel.requestCount) || 0) > 0 || (Number(cw.usedTokens) || 0) > 0;
    if (!hasActivity) {
      subagentCache.set(cacheKey, null);
      if (subagentCache.size > MAX_SUBAGENT_CACHE_ENTRIES) subagentCache.delete(subagentCache.keys().next().value);
      return null;
    }

    const rawModel = (summary && summary.modelName && summary.modelName !== '未知模型')
      ? summary.modelName
      : (parsed.modelName && parsed.modelName !== '未知模型' ? parsed.modelName : '');
    const shortModel = (summary && summary.shortModel) || (mods.shortSubagentModel && rawModel ? mods.shortSubagentModel(rawModel) : '');
    const entry = {
      modelName: rawModel,
      shortModel,
      usedPercent: cw.usedPercent != null ? Number(cw.usedPercent) : null,
      usedTokens: Number(cw.usedTokens) || 0,
      maxTokens: cw.maxTokens != null ? Number(cw.maxTokens) : null,
      compactedPending: Boolean(cw.compactedPending),
      compactions: Number(cw.compactions) || 0,
      tps: tel.tps != null ? Number(tel.tps) : null,
      latestTps: tel.latestTps != null ? Number(tel.latestTps) : null,
      inputTokens: Number(tel.inputTokens) || 0,
      cacheReadTokens: Number(tel.cacheReadTokens) || 0,
      totalTokens: Number(tel.totalTokens) || 0,
      cacheHitPercent: tel.cacheHitPercent != null ? Number(tel.cacheHitPercent) : null,
      requestCount: Number(tel.requestCount) || 0,
      toolCount: Number(tel.toolCount) || 0,
      costUsd: (summary && typeof summary.costUsd === 'number' && Number.isFinite(summary.costUsd)) ? summary.costUsd : null,
    };

    subagentCache.set(cacheKey, entry);
    if (subagentCache.size > MAX_SUBAGENT_CACHE_ENTRIES) {
      subagentCache.delete(subagentCache.keys().next().value);
    }
    return entry;
  }

  function collectSubagentsTelemetry(thread, { mods, rates, settings, pricingStamp }) {
    if (!settings || settings.subagentTelemetry === false) return null;
    const rawSubs = thread && Array.isArray(thread.subagents) ? thread.subagents : [];
    if (!rawSubs.length) return null;

    const ordered = [...rawSubs].sort((a, b) => {
      const ar = a && a.status === 'running' ? 1 : 0;
      const br = b && b.status === 'running' ? 1 : 0;
      if (ar !== br) return br - ar;
      return (Date.parse((b && b.updatedAt) || 0) || 0) - (Date.parse((a && a.updatedAt) || 0) || 0);
    });

    const out = {};
    let count = 0;
    const seen = new Set();
    for (const sub of ordered) {
      const sid = sub && sub.id ? String(sub.id) : '';
      if (!sid || seen.has(sid) || !VALID_ID_RE.test(sid)) continue;
      seen.add(sid);
      const item = readSingleSubagentSummary(sid, {
        mods,
        rates,
        pricingMode: settings.pricingMode,
        pricingStamp,
      });
      if (item) {
        out[sid] = item;
        count++;
        if (count >= MAX_SUBAGENTS_PER_THREAD) break;
      }
    }
    return count > 0 ? out : null;
  }

  function ensureStores(mods) {
    const storeEnv = { ...process.env, AGY_BRIDGE_DATA: pluginDataDir };
    if (mods && mods.createPricingStore && !pricingStore) {
      pricingStore = mods.createPricingStore(pluginDataDir, {
        home: homeDir,
        env: storeEnv,
        ...(pricingFetcher ? { fetcher: pricingFetcher } : {}),
      });
    }
    if (mods && mods.createExchangeRateStore && !fxStore) {
      fxStore = mods.createExchangeRateStore(pluginDataDir, {
        home: homeDir,
        env: storeEnv,
        ...(fxFetcher ? { fetcher: fxFetcher } : {}),
      });
    }
  }

  function isPricingStale(pricingData) {
    if (!pricingData || pricingData.status === 'snapshot') return true;
    const ts = pricingData.checkedAt ? Date.parse(pricingData.checkedAt) : NaN;
    if (!Number.isFinite(ts)) return true;
    return (Date.now() - ts) >= RATE_REFRESH_TTL_MS;
  }

  function maybeRefreshRates(mods, settings) {
    if (!autoRefresh) return;
    ensureStores(mods);
    const now = Date.now();
    if (pricingStore && !pricingRefreshInFlight && (now - lastPricingRefreshFailAt) >= RATE_FAIL_BACKOFF_MS) {
      let curPricing = null;
      try { curPricing = pricingStore.get(); } catch {}
      if (isPricingStale(curPricing)) {
        pricingRefreshInFlight = Promise.resolve()
          .then(() => pricingStore.refresh())
          .then(() => {
            lastPricingRefreshFailAt = 0;
            sessionCache.clear();
            subagentCache.clear();
          })
          .catch(() => {
            lastPricingRefreshFailAt = Date.now();
          })
          .finally(() => {
            pricingRefreshInFlight = null;
          });
      }
    }
    const wantFx = Boolean(settings && settings.currency === 'CNY');
    if (wantFx && fxStore && !fxRefreshInFlight && (now - lastFxRefreshFailAt) >= RATE_FAIL_BACKOFF_MS) {
      let stale = false;
      try { stale = fxStore.isStale('CNY'); } catch {}
      if (stale) {
        fxRefreshInFlight = Promise.resolve()
          .then(() => fxStore.refresh({ currency: 'CNY' }))
          .then(() => {
            lastFxRefreshFailAt = 0;
            sessionCache.clear();
            subagentCache.clear();
          })
          .catch(() => {
            lastFxRefreshFailAt = Date.now();
          })
          .finally(() => {
            fxRefreshInFlight = null;
          });
      }
    }
  }

  function loadRatesAndFx(mods, settings = null) {
    let rates = [];
    let fxRate = 6.7;
    try {
      ensureStores(mods);
      if (pricingStore) {
        rates = pricingStore.get()?.rates || [];
      }
      if (fxStore) {
        const fx = fxStore.get('CNY');
        if (fx && Number.isFinite(fx.rate) && fx.rate > 0) fxRate = fx.rate;
      }
      maybeRefreshRates(mods, settings);
    } catch {}
    return { rates, fxRate };
  }

  function getSettings() {
    return normalizeSettings(readJsonSafe(settingsPath));
  }

  function updateSettings(patch = {}) {
    const src = patch && typeof patch === 'object' ? patch : {};
    const existing = readJsonSafe(settingsPath);
    const nextRaw = (existing && typeof existing === 'object' && !Array.isArray(existing)) ? { ...existing } : {};

    const boolKeys = ['enabled', 'contextRing', 'speedStats', 'progress', 'turnMeta', 'subagentTelemetry'];
    for (const k of boolKeys) {
      if (typeof src[k] === 'boolean') nextRaw[k] = src[k];
    }
    if (src.tone === 'muted' || src.tone === 'semantic') {
      nextRaw.tone = src.tone;
      nextRaw.composerIndicatorTone = src.tone;
    } else if (src.composerIndicatorTone === 'muted' || src.composerIndicatorTone === 'semantic') {
      nextRaw.tone = src.composerIndicatorTone;
      nextRaw.composerIndicatorTone = src.composerIndicatorTone;
    }
    if (typeof src.compact === 'boolean') {
      nextRaw.compact = src.compact;
      nextRaw.composerIndicatorCompact = src.compact;
    } else if (typeof src.composerIndicatorCompact === 'boolean') {
      nextRaw.compact = src.composerIndicatorCompact;
      nextRaw.composerIndicatorCompact = src.composerIndicatorCompact;
    }
    if (src.currency === 'CNY' || src.currency === 'USD') nextRaw.currency = src.currency;
    if (src.pricingMode === 'promo' || src.pricingMode === 'standard') nextRaw.pricingMode = src.pricingMode;
    if (src.tokenUnit === 'full' || src.tokenUnit === 'compact') nextRaw.tokenUnit = src.tokenUnit;

    writeJsonAtomic(settingsPath, nextRaw);
    cachedDetect = null;
    cachedDetectAt = 0;
    sessionCache.clear();
    subagentCache.clear();

    const normalized = normalizeSettings(nextRaw);
    if (normalized.enabled && normalized.currency === 'CNY' && autoRefresh && loadedMods) {
      maybeRefreshRates(loadedMods, normalized);
    }
    return normalized;
  }

  function getRatesStatus() {
    if (pricingStore || fxStore) {
      const p = pricingStore ? pricingStore.get() : null;
      const fx = fxStore ? fxStore.get('CNY') : null;
      return {
        pricingStatus: p?.status || 'snapshot',
        pricingCheckedAt: p?.checkedAt || null,
        rateCount: Array.isArray(p?.rates) ? p.rates.length : 0,
        fxRate: (fx && Number.isFinite(fx.rate) && fx.rate > 0) ? fx.rate : 6.7,
        fxSource: fx?.source || 'fallback',
        fxUpdatedAt: fx?.updatedAt || null,
      };
    }
    const pJson = readJsonSafe(path.join(pluginDataDir, 'pricing.json'));
    const fxJson = readJsonSafe(path.join(pluginDataDir, 'fx-rate.json'));
    const fxCandidate = fxJson?.rates?.CNY ?? fxJson?.rate ?? fxJson?.usdToCny;
    return {
      pricingStatus: pJson?.status || 'snapshot',
      pricingCheckedAt: pJson?.checkedAt || null,
      rateCount: Array.isArray(pJson?.rates) ? pJson.rates.length : 0,
      fxRate: (typeof fxCandidate === 'number' && Number.isFinite(fxCandidate) && fxCandidate > 0) ? fxCandidate : 6.7,
      fxSource: fxJson?.source || 'fallback',
      fxUpdatedAt: (typeof fxJson?.updatedAt === 'number' && Number.isFinite(fxJson.updatedAt)) ? fxJson.updatedAt : null,
    };
  }

  async function refreshRates({ force = false } = {}) {
    const det = detectInstallation();
    const mods = await loadModules(det);
    if (!mods) {
      return {
        ok: false,
        pricing: { status: 'error', checkedAt: null, rateCount: 0, error: 'parser_unavailable' },
        fx: { rate: 6.7, source: 'fallback', updatedAt: null, error: 'parser_unavailable' },
      };
    }
    ensureStores(mods);

    let pricingOut = { status: 'snapshot', checkedAt: null, rateCount: 0, error: '' };
    let fxOut = { rate: 6.7, source: 'fallback', updatedAt: null, error: '' };

    const pricingTask = (async () => {
      if (!pricingStore) return;
      const cur = pricingStore.get();
      if (!force && !isPricingStale(cur)) {
        pricingOut = {
          status: cur.status || 'live',
          checkedAt: cur.checkedAt || null,
          rateCount: Array.isArray(cur.rates) ? cur.rates.length : 0,
          error: '',
        };
        return;
      }
      if (!pricingRefreshInFlight) {
        pricingRefreshInFlight = Promise.resolve()
          .then(() => pricingStore.refresh())
          .finally(() => { pricingRefreshInFlight = null; });
      }
      try {
        const res = await pricingRefreshInFlight;
        lastPricingRefreshFailAt = 0;
        pricingOut = {
          status: res?.status || 'live',
          checkedAt: res?.checkedAt || null,
          rateCount: Array.isArray(res?.rates) ? res.rates.length : 0,
          error: '',
        };
      } catch (err) {
        lastPricingRefreshFailAt = Date.now();
        const fb = pricingStore.get();
        pricingOut = {
          status: fb?.status || 'snapshot',
          checkedAt: fb?.checkedAt || null,
          rateCount: Array.isArray(fb?.rates) ? fb.rates.length : 0,
          error: err && err.message ? err.message : 'pricing_refresh_failed',
        };
      }
    })();

    const fxTask = (async () => {
      if (!fxStore) return;
      if (!fxRefreshInFlight) {
        fxRefreshInFlight = Promise.resolve()
          .then(() => fxStore.refresh({ force, currency: 'CNY' }))
          .finally(() => { fxRefreshInFlight = null; });
      }
      try {
        const res = await fxRefreshInFlight;
        const staleAfter = res?.source === 'fallback';
        if (!staleAfter) lastFxRefreshFailAt = 0;
        fxOut = {
          rate: (res && Number.isFinite(res.rate) && res.rate > 0) ? res.rate : 6.7,
          source: res?.source || 'fallback',
          updatedAt: res?.updatedAt || null,
          error: staleAfter ? 'fx_refresh_failed' : '',
        };
      } catch (err) {
        lastFxRefreshFailAt = Date.now();
        const fb = fxStore.get('CNY');
        fxOut = {
          rate: (fb && Number.isFinite(fb.rate) && fb.rate > 0) ? fb.rate : 6.7,
          source: fb?.source || 'fallback',
          updatedAt: fb?.updatedAt || null,
          error: err && err.message ? err.message : 'fx_refresh_failed',
        };
      }
    })();

    await Promise.all([pricingTask, fxTask]);
    sessionCache.clear();
    subagentCache.clear();
    return {
      ok: !pricingOut.error || !fxOut.error,
      pricing: pricingOut,
      fx: fxOut,
    };
  }

  async function readThreadPowertools(cascadeId, thread = null, opts = {}) {
    if (!VALID_ID_RE.test(String(cascadeId || ''))) return null;
    const det = detectInstallation();
    if (!det.available) return null;

    const f = getConversationFiles(cascadeId);
    const dbStamp = statStamp(f.dbPath);
    const trStamp = statStamp(f.transcriptPath);
    if (dbStamp === '0' && trStamp === '0') return null;

    const pricingStamp = `${statStamp(f.pricingPath)}|${statStamp(f.fxPath)}`;
    const fileStamp = `${dbStamp}|${statStamp(f.walPath)}|${trStamp}|${statStamp(f.taskMdPath)}|${statStamp(f.settingsPath)}|${pricingStamp}`;
    const execution = buildExecutionHint(cascadeId, thread);
    const execKey = execution
      ? `${execution.status}|${execution.turnStartStepIndex}|${execution.activeSubagents.length}|${execution.notFullyIdle ? 1 : 0}|${execution.live ? `${execution.live.waiting ? 1 : 0}:${execution.live.toolName}` : ''}`
      : 'none';
    const cacheKey = `${cascadeId}|${fileStamp}|${execKey}`;

    const mods = await loadModules(det);
    if (!mods) return null;

    const freshSettings = normalizeSettings(readJsonSafe(f.settingsPath));
    if (!freshSettings.enabled) return null;

    let basePayload = null;
    let ratesCache = null;

    if (sessionCache.has(cacheKey)) {
      basePayload = sessionCache.get(cacheKey);
      sessionCache.delete(cacheKey);
      sessionCache.set(cacheKey, basePayload);
    } else {
      let parsed;
      try {
        parsed = mods.parseSessionData(cascadeId, {
          includeSessions: false,
          strict: true,
          execution,
          appDataDir,
        });
      } catch {
        return null;
      }
      if (!parsed || !parsed.conversationId) return null;

      const rf = loadRatesAndFx(mods, freshSettings);
      ratesCache = rf.rates;
      basePayload = buildCompactPayload({
        parsed,
        det: { version: det.version, estimateRequestsCost: mods.estimateRequestsCost },
        rates: rf.rates,
        fxRate: rf.fxRate,
        settings: freshSettings,
      });

      sessionCache.set(cacheKey, basePayload);
      if (sessionCache.size > MAX_CACHE_ENTRIES) {
        sessionCache.delete(sessionCache.keys().next().value);
      }
    }

    if (opts && opts.skipSubagents) return basePayload;
    const hasSubs = thread && Array.isArray(thread.subagents) && thread.subagents.length > 0;
    if (!hasSubs || freshSettings.subagentTelemetry === false) return basePayload;

    if (!ratesCache) ratesCache = loadRatesAndFx(mods, freshSettings).rates;
    const subagents = collectSubagentsTelemetry(thread, {
      mods,
      rates: ratesCache,
      settings: freshSettings,
      pricingStamp,
    });
    return subagents ? { ...basePayload, subagents } : basePayload;
  }

  function resetCacheForTest() {
    cachedDetect = null;
    cachedDetectAt = 0;
    lastLoadFailedAt = 0;
    loadedMods = null;
    loadedSourceDir = '';
    loadingPromise = null;
    pricingStore = null;
    fxStore = null;
    pricingRefreshInFlight = null;
    fxRefreshInFlight = null;
    lastPricingRefreshFailAt = 0;
    lastFxRefreshFailAt = 0;
    sessionCache.clear();
    subagentCache.clear();
  }

  return {
    detectInstallation,
    getQuickStamp,
    readThreadPowertools,
    buildExecutionHint,
    getSettings,
    updateSettings,
    refreshRates,
    getRatesStatus,
    resetCacheForTest,
  };
}

const defaultBridge = createPowertoolsBridge();

module.exports = {
  createPowertoolsBridge,
  detectInstallation: opts => defaultBridge.detectInstallation(opts),
  getQuickStamp: (id, extraIds) => defaultBridge.getQuickStamp(id, extraIds),
  readThreadPowertools: (id, thread, opts) => defaultBridge.readThreadPowertools(id, thread, opts),
  buildExecutionHint: (id, thread) => defaultBridge.buildExecutionHint(id, thread),
  getSettings: () => defaultBridge.getSettings(),
  updateSettings: patch => defaultBridge.updateSettings(patch),
  refreshRates: opts => defaultBridge.refreshRates(opts),
  getRatesStatus: () => defaultBridge.getRatesStatus(),
  resetCacheForTest: () => defaultBridge.resetCacheForTest(),
};
