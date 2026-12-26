/**
 * timeline-v2.js —— Antigravity 原生 V2 轨迹引擎
 * 增量步骤缓存（仅走 GetCascadeTrajectorySteps + stepOffset）、全量步无损解析、
 * 按真实时间轴分组（workGroup / imageView / plan / assistant / error / systemNotice）与子代理集成。
 */
'use strict';

const path = require('path');

const V2_PLAN_STATUS = {
  done: 'done',
  completed: 'done',
  in_progress: 'in_progress',
  inProgress: 'in_progress',
  running: 'in_progress',
  pending: 'pending',
  todo: 'pending',
  skipped: 'skipped',
  cancelled: 'skipped',
  canceled: 'skipped',
  interrupted: 'skipped',
  failed: 'failed',
  error: 'failed',
};

const V2_MARK_STATUS = {
  x: 'done',
  X: 'done',
  '>': 'in_progress',
  '~': 'in_progress',
  '/': 'skipped',
  '-': 'skipped',
  '!': 'failed',
  ' ': 'pending',
};

function parseDurationMs(v) {
  if (v == null) return 0;
  if (typeof v === 'number' && Number.isFinite(v)) return v > 1000 ? Math.round(v) : Math.round(v * 1000);
  if (typeof v === 'string') {
    const m = /^(\d+(?:\.\d+)?)s$/i.exec(v.trim());
    if (m) return Math.round(parseFloat(m[1]) * 1000);
    const n = Number(v);
    if (Number.isFinite(n)) return Math.round(n);
  }
  if (typeof v === 'object' && (v.seconds != null || v.nanos != null)) {
    return Math.round((Number(v.seconds) || 0) * 1000 + (Number(v.nanos) || 0) / 1e6);
  }
  return 0;
}

function fmtDurCn(ms) {
  if (!Number.isFinite(ms) || ms < 500) return '';
  const sec = Math.round(ms / 1000);
  if (sec < 60) return `${sec}s`;
  const h = Math.floor(sec / 3600);
  const m = Math.floor((sec % 3600) / 60);
  const r = sec % 60;
  if (h > 0) return m ? `${h} 小时 ${m} 分` : `${h} 小时`;
  return r ? `${m} 分 ${r} 秒` : `${m} 分`;
}

function mapStepStatus(step) {
  const st = String((step && step.status) || '');
  if (/RUNNING|GENERATING|PENDING|WAITING/i.test(st)) return 'running';
  if (/CANCELED|CANCELLED/i.test(st)) return 'canceled';
  if (/CLEARED/i.test(st)) return 'cleared';
  if (/ERROR|INVALID/i.test(st) || (step && step.error)) return 'error';
  return 'done';
}

function isBackgroundTaskStep(step) {
  if (!step || typeof step !== 'object') return false;
  if (step.taskDetails && typeof step.taskDetails === 'object') return true;
  const tn = (step.metadata && step.metadata.toolCall && step.metadata.toolCall.name) || '';
  return tn === 'schedule';
}

function fmtDurBrief(sec) {
  const n = Math.round(Number(sec) || 0);
  if (!Number.isFinite(n) || n <= 0) return '';
  if (n < 60) return `${n}s`;
  const h = Math.floor(n / 3600);
  const m = Math.floor((n % 3600) / 60);
  const s = n % 60;
  if (h > 0) return m ? `${h}h ${m}m` : `${h}h`;
  return s ? `${m}m ${s}s` : `${m}m`;
}

function parseDurationSecondsFromHint(text) {
  const s = String(text || '');
  const seg = /\bTimer:\s*([^,\n]+)/i.exec(s) || /(?:^|\n)\s*([0-9.\shms]+?)\s*timer\b/i.exec(s);
  if (!seg) return 0;
  const src = seg[1];
  let total = 0;
  let matched = false;
  const re = /(\d+(?:\.\d+)?)\s*(h|hr|hrs|hour|hours|m|min|mins|minute|minutes|s|sec|secs|second|seconds)\b/gi;
  let m;
  while ((m = re.exec(src)) !== null) {
    const v = Number(m[1]);
    const u = m[2].toLowerCase()[0];
    if (!Number.isFinite(v) || v <= 0) continue;
    matched = true;
    total += u === 'h' ? v * 3600 : (u === 'm' ? v * 60 : v);
  }
  return matched ? Math.round(total) : 0;
}

function isActiveTaskStep(step) {
  if (!step || mapStepStatus(step) !== 'running') return false;
  const t = String(step.type || '');
  if (/(?:CHECKPOINT|USER_INPUT|SYSTEM_MESSAGE|ERROR_MESSAGE|PLANNER_RESPONSE)$/.test(t)) return false;
  if (t.endsWith('GENERIC')) {
    const g = step.generic || {};
    const args = (g.args && typeof g.args === 'object') ? g.args : {};
    const res = (g.result && typeof g.result === 'object') ? g.result : {};
    const sri = (res.stepRenderInfo && typeof res.stepRenderInfo === 'object') ? res.stepRenderInfo : {};
    const toolName = (step.metadata && step.metadata.toolCall && step.metadata.toolCall.name) || '';
    if (toolName === 'update_focus' || toolName === 'update_steps' || toolName === 'ask_question' || typeof args.focus === 'string' || sri.hidden === true) {
      return false;
    }
  }
  return true;
}

function parsePlanStepsV2(raw) {
  let arr = raw;
  if (typeof raw === 'string') {
    try { arr = JSON.parse(raw); } catch { return []; }
  }
  if (!Array.isArray(arr)) return [];
  return arr
    .filter(x => x && typeof (x.title || x.step) === 'string')
    .map(x => ({
      title: String(x.title || x.step).trim(),
      status: V2_PLAN_STATUS[String(x.status || 'pending')] || 'pending',
    }))
    .filter(x => x.title);
}

function parsePlanMarkdownV2(md) {
  const out = [];
  for (const line of String(md || '').split(/\r?\n/)) {
    const m = /^\s*[-*+]\s*\[([^\]]?)\]\s*(.+?)\s*$/.exec(line);
    if (!m) continue;
    const mark = m[1] === '' ? ' ' : m[1];
    out.push({ title: m[2].trim(), status: V2_MARK_STATUS[mark] || 'pending' });
  }
  return out;
}

function splitUserContext(raw) {
  const s = String(raw || '');
  if (!s) return { text: '', contextText: '' };
  const hasCtxHint = /# Files mentioned by the user:|<in-app-browser-context>|<user_context>/i.test(s);
  if (hasCtxHint) {
    const m = /\r?\n## My request:\r?\n/i.exec(s);
    if (m) {
      return {
        contextText: s.slice(0, m.index).trim(),
        text: s.slice(m.index + m[0].length).trim(),
      };
    }
  }
  return { text: s.trim(), contextText: '' };
}

const SIDE_QUESTION_LABEL_RE = /^Side question \(conversation ([^)]+)\):\s*(.*)$/i;

function escapeRegExp(s) {
  return String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function extractSideQuestionQuotes(items, previewMax = 240) {
  const out = [];
  if (!Array.isArray(items) || !items.length) return out;
  for (const it of items) {
    const tb = it && it.item && (it.item.textBlock || it.item.text_block);
    if (!tb || typeof tb !== 'object') continue;
    const label = String(tb.label == null ? '' : tb.label).trim();
    if (!label) continue;
    const m = SIDE_QUESTION_LABEL_RE.exec(label);
    if (!m) continue;
    const conversationId = String(m[1] || '').trim();
    if (!conversationId) continue;
    const title = String(m[2] || '').trim();
    const rawContent = String(tb.content == null ? '' : tb.content).trim();
    const contentPreview = rawContent.length > previewMax
      ? `${rawContent.slice(0, previewMax)}…`
      : rawContent;
    out.push({ conversationId, title, label, contentPreview });
  }
  return out;
}

function stripSideQuestionPlaceholders(text, quotes) {
  let out = String(text || '');
  if (!out || !Array.isArray(quotes) || !quotes.length) return out;
  const seen = new Set();
  for (const q of quotes) {
    const lbl = String((q && q.label) || '').trim();
    if (!lbl || seen.has(lbl)) continue;
    seen.add(lbl);
    const re = new RegExp(`([ \\t]*)@\\[${escapeRegExp(lbl)}[ \\t]*\\]([ \\t]*)`, 'g');
    out = out.replace(re, (match, lead, trail, offset, full) => {
      const beforeCh = offset > 0 ? full[offset - 1] : '';
      const afterCh = offset + match.length < full.length ? full[offset + match.length] : '';
      const hasLeft = Boolean(beforeCh && beforeCh !== '\n' && beforeCh !== '\r');
      const hasRight = Boolean(afterCh && afterCh !== '\n' && afterCh !== '\r');
      return (hasLeft && hasRight && (lead || trail)) ? ' ' : '';
    });
  }
  return out.replace(/^[ \t]+$/gm, '').replace(/^\r?\n+|\r?\n+$/g, '').trim();
}

function extractJsonObject(raw) {
  const s = String(raw || '').trim();
  if (!s) return null;
  const idx = s.indexOf('{');
  if (idx < 0) return null;
  try { return JSON.parse(s.slice(idx)); } catch { return null; }
}

function makeStepItem(patch) {
  return {
    id: '',
    stepIndex: 0,
    kind: 'tool',
    status: 'done',
    at: null,
    completedAt: null,
    durationMs: 0,
    title: '',
    subtitle: '',
    filePath: null,
    lineRange: null,
    ext: null,
    exitCode: null,
    command: null,
    cwd: null,
    input: '',
    output: '',
    diff: null,
    additions: 0,
    deletions: 0,
    subagentId: null,
    subagentRole: null,
    ...patch,
  };
}

function normalizeAttV2(att) {
  if (!att) return null;
  const mime = String(att.mime || 'application/octet-stream');
  const fullUrl = att.fullUrl || att.downloadUrl || att.url || '';
  const isDataFull = /^data:/i.test(fullUrl);
  const rawThumb = att.thumbUrl || (!isDataFull ? (att.url || fullUrl) : '');
  const thumbUrl = (rawThumb && rawThumb === fullUrl && isDataFull) ? '' : rawThumb;
  if (!fullUrl && !thumbUrl) return null;
  return {
    name: String(att.name || '图片'),
    mime,
    thumbUrl,
    fullUrl,
    isImage: typeof att.isImage === 'boolean' ? att.isImage : /^image\//i.test(mime),
    size: Number(att.size) || 0,
  };
}

function unifiedDiffV2(diff, max = 16000) {
  const lines = diff && diff.unifiedDiff && diff.unifiedDiff.lines;
  if (!Array.isArray(lines) || !lines.length) return '';
  let oLn = 1;
  let nLn = 1;
  const entries = [];
  const editIdx = [];
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i] || {};
    const t = l.type;
    const text = l.text != null ? String(l.text) : '';
    if (t === 'UNIFIED_DIFF_LINE_TYPE_INSERT') {
      entries.push({ kind: '+', text, o: null, n: nLn++ });
      editIdx.push(i);
    } else if (t === 'UNIFIED_DIFF_LINE_TYPE_DELETE') {
      entries.push({ kind: '-', text, o: oLn++, n: null });
      editIdx.push(i);
    } else {
      entries.push({ kind: ' ', text, o: oLn++, n: nLn++ });
    }
  }
  if (!editIdx.length) {
    const cap = Math.min(40, entries.length);
    const out = [`@@ -1,${cap} +1,${cap} @@`, ...entries.slice(0, cap).map(e => ` ${e.text}`)];
    const s = out.join('\n');
    return s.length > max ? `${s.slice(0, max)}…` : s;
  }
  const hunks = [];
  const CTX = 3;
  for (const idx of editIdx) {
    const s0 = Math.max(0, idx - CTX);
    const e0 = Math.min(entries.length - 1, idx + CTX);
    if (hunks.length && s0 <= hunks[hunks.length - 1][1] + 1) {
      hunks[hunks.length - 1][1] = Math.max(hunks[hunks.length - 1][1], e0);
    } else {
      hunks.push([s0, e0]);
    }
  }
  const out = [];
  for (const [s0, e0] of hunks) {
    let oldCount = 0;
    let newCount = 0;
    let oldStart = null;
    let newStart = null;
    for (let k = s0; k <= e0; k++) {
      const e = entries[k];
      if (e.kind !== '+') {
        if (oldStart == null) oldStart = e.o;
        oldCount += 1;
      }
      if (e.kind !== '-') {
        if (newStart == null) newStart = e.n;
        newCount += 1;
      }
    }
    if (oldStart == null) oldStart = s0 > 0 ? (entries[s0 - 1].o || 0) : 0;
    if (newStart == null) newStart = s0 > 0 ? (entries[s0 - 1].n || 0) : 0;
    out.push(`@@ -${oldStart},${oldCount} +${newStart},${newCount} @@`);
    for (let k = s0; k <= e0; k++) out.push(`${entries[k].kind}${entries[k].text}`);
  }
  const res = out.join('\n');
  return res.length > max ? `${res.slice(0, max)}…` : res;
}

function createTimelineV2(deps) {
  const {
    lsRpc, sessionIndex, readProjects, projectForPath, modelTable, baseById,
    nameOfEnum, modelBaseOf, effortOf, familyOfModel, ORCH_BY_FAMILY,
    PRESET_TO_MODE, readHostDefaultPermissionMode, prefsMap, photoAttachment, uriToPath, shortPath,
    readUri, prettyJson, textOf, cmdPurpose, humanErrorText, shortTitle,
    toMs, goneMark, goneHas, childMeta, resolveSideQuestionMeta, listBackgroundTasks,
    getSwarmSummary, getSwarmMembers, log,
  } = deps;

  const V2_STEP_CACHE = new Map();
  const V2_CACHE_MAX = 24;
  const CHILD_META_CACHE = new Map();
  const CHILD_META_MAX = 1000;
  const CHILD_META_TTL_RUNNING = 10 * 60 * 1000;
  const CHILD_META_TTL_DONE = 6 * 3600 * 1000;
  const SUBAGENT_DONE_LAZY_META_LIMIT = 15;

  const INFLIGHT_STEP_SLICE = new Map();
  const INFLIGHT_FETCH_STEPS = new Map();
  const INFLIGHT_THREAD = new Map();
  const INFLIGHT_STEP_DETAIL = new Map();

  const COMPACT_OUTPUT_MAX = 512;
  const COMPACT_DIFF_MAX = 2000;
  const COMPACT_CMD_INPUT_MAX = 1024;
  const COMPACT_FILE_DIFF_MAX = 4096;

  function touchCache(id, entry) {
    V2_STEP_CACHE.delete(id);
    V2_STEP_CACHE.set(id, entry);
    if (V2_STEP_CACHE.size > V2_CACHE_MAX) {
      V2_STEP_CACHE.delete(V2_STEP_CACHE.keys().next().value);
    }
  }

  function fetchStepsOffset(cfg, cascadeId, stepOffset) {
    const key = `${cascadeId}|${stepOffset}`;
    if (INFLIGHT_FETCH_STEPS.has(key)) return INFLIGHT_FETCH_STEPS.get(key);
    const p = (async () => {
      try {
        const r = await lsRpc(cfg, 'GetCascadeTrajectorySteps', { cascadeId, stepOffset });
        return Array.isArray(r.steps) ? r.steps : [];
      } catch (e) {
        if (/HTTP 404/.test(String(e && e.message || '')) || (e && e.httpStatus === 404)) {
          goneMark(cascadeId);
          const err = new Error('会话已被 Antigravity 删除或合并');
          err.code = 'GONE';
          throw err;
        }
        throw e;
      }
    })().finally(() => {
      if (INFLIGHT_FETCH_STEPS.get(key) === p) INFLIGHT_FETCH_STEPS.delete(key);
    });
    INFLIGHT_FETCH_STEPS.set(key, p);
    return p;
  }

  async function fetchSingleStep(cfg, cascadeId, stepIndex) {
    try {
      const r = await lsRpc(cfg, 'GetCascadeTrajectorySteps', { cascadeId, stepOffset: stepIndex, limit: 1 });
      const steps = Array.isArray(r && r.steps) ? r.steps : [];
      return steps[0] || null;
    } catch (e) {
      const msg = String((e && e.message) || '');
      if (/HTTP 404/.test(msg) || (e && e.httpStatus === 404)) {
        goneMark(cascadeId);
        const err = new Error('会话已被 Antigravity 删除或合并');
        err.code = 'GONE';
        throw err;
      }
      if (/HTTP 400/.test(msg) || (e && e.httpStatus === 400)) {
        const steps = await fetchStepsOffset(cfg, cascadeId, stepIndex);
        return steps[0] || null;
      }
      throw e;
    }
  }

  function findLastUserRel(steps) {
    for (let i = (steps || []).length - 1; i >= 0; i--) {
      const s = steps[i];
      if (s && String(s.type || '').endsWith('USER_INPUT') && s.userInput) return i;
    }
    return -1;
  }

  function markSettledOrphans(entry, stepsSlice, sliceFromAbs, lastUserAbs, selfRunning) {
    if (!entry.settledRunning) entry.settledRunning = new Set();
    for (let k = 0; k < stepsSlice.length; k++) {
      const absIdx = sliceFromAbs + k;
      const st = stepsSlice[k];
      if (mapStepStatus(st) !== 'running') {
        entry.settledRunning.delete(absIdx);
        continue;
      }
      if (isBackgroundTaskStep(st) && (lastUserAbs < 0 || absIdx >= lastUserAbs)) {
        entry.settledRunning.delete(absIdx);
        continue;
      }
      if ((!selfRunning && absIdx < entry.loadedTo - 1) || (lastUserAbs >= 0 && absIdx < lastUserAbs)) {
        entry.settledRunning.add(absIdx);
      }
    }
  }

  function ensureStepsSlice(cfg, cascadeId, self, opts = {}) {
    const rawTail = Number(opts && opts.tailSteps);
    const wantTail = (Number.isFinite(rawTail) && rawTail > 0)
      ? Math.max(20, Math.min(Math.floor(rawTail), 6000))
      : 600;
    const hasFrom = opts && opts.fromStep != null && opts.fromStep !== '' && Number.isFinite(Number(opts.fromStep));
    const hasBefore = opts && opts.beforeStep != null && opts.beforeStep !== '' && Number.isFinite(Number(opts.beforeStep));
    const fromNorm = hasFrom ? Math.max(0, Math.floor(Number(opts.fromStep))) : null;
    const beforeNorm = hasBefore ? Math.max(0, Math.floor(Number(opts.beforeStep))) : null;
    const rawMax = Number(opts && opts.maxSteps);
    const maxSteps = (Number.isFinite(rawMax) && rawMax > 0) ? Math.max(20, Math.min(Math.floor(rawMax), 6000)) : null;
    const sliceKey = [
      cascadeId, opts && opts.full ? 'full' : '',
      fromNorm != null ? fromNorm : '', beforeNorm != null ? beforeNorm : '',
      wantTail, maxSteps != null ? maxSteps : '', opts && opts.isSideQuestionDetail ? 1 : 0,
    ].join('|');
    if (INFLIGHT_STEP_SLICE.has(sliceKey)) return INFLIGHT_STEP_SLICE.get(sliceKey);

    const p = (async () => {
      const selfRunning = Boolean(self && self.running);
      let entry = V2_STEP_CACHE.get(cascadeId) || null;
      const knownBack = (opts && opts.full) ? 0
        : (hasFrom ? fromNorm : (hasBefore ? Math.max(0, beforeNorm - wantTail) : null));
      const updateOrphans = (e, slice, off) => {
        const lastRel = findLastUserRel(e.steps);
        markSettledOrphans(e, slice, off, lastRel >= 0 ? (e.loadedFrom + lastRel) : -1, selfRunning);
      };

      if (entry && knownBack != null && knownBack < entry.loadedFrom) {
        const got = await fetchStepsOffset(cfg, cascadeId, knownBack);
        if (knownBack > 0 && !got.length && entry.loadedTo > 0) {
          entry = null;
        } else {
          entry.loadedFrom = knownBack;
          entry.steps = got;
          entry.loadedTo = knownBack + got.length;
          entry.totalSteps = entry.loadedTo;
          entry.updatedAt = Date.now();
          updateOrphans(entry, got, knownBack);
        }
      } else if (entry) {
        if (!entry.settledRunning) entry.settledRunning = new Set();
        let tailOff = Math.max(entry.loadedFrom, entry.loadedTo - 3);
        const scanStart = Math.max(0, entry.steps.length - 400);
        for (let i = scanStart; i < entry.steps.length; i++) {
          const absIdx = entry.loadedFrom + i;
          if (mapStepStatus(entry.steps[i]) === 'running' && !entry.settledRunning.has(absIdx)) {
            tailOff = Math.max(entry.loadedFrom, Math.min(tailOff, absIdx));
            break;
          }
        }
        const tailGot = await fetchStepsOffset(cfg, cascadeId, tailOff);
        if (tailOff > 0 && !tailGot.length && entry.loadedTo > 0) {
          entry = null;
        } else {
          const idx = tailOff - entry.loadedFrom;
          entry.steps.splice(idx, entry.steps.length - idx, ...tailGot);
          entry.loadedTo = entry.loadedFrom + entry.steps.length;
          entry.totalSteps = entry.loadedTo;
          entry.updatedAt = Date.now();
          updateOrphans(entry, tailGot, tailOff);
        }
      }

      if (!entry) {
        const est = Math.max(Number(self && self.stepCount) || 0, 0);
        let off = 0;
        if (!(opts && opts.full)) {
          if (hasFrom) off = fromNorm;
          else if (hasBefore) off = Math.max(0, beforeNorm - wantTail);
          else if (est > wantTail) off = Math.max(0, est - wantTail);
        }
        let got = await fetchStepsOffset(cfg, cascadeId, off);
        if (off > 0 && !got.length) { off = 0; got = await fetchStepsOffset(cfg, cascadeId, 0); }
        entry = {
          loadedFrom: off, loadedTo: off + got.length, totalSteps: off + got.length,
          steps: got, updatedAt: Date.now(), modelMeta: null, modelMetaEmptyAt: 0, settledRunning: new Set(),
        };
        updateOrphans(entry, got, off);
      }

      const desiredFrom = (opts && opts.full) ? 0
        : hasFrom ? fromNorm
        : hasBefore ? Math.max(0, Math.min(beforeNorm, entry.totalSteps) - wantTail)
        : Math.max(0, entry.totalSteps - wantTail);
      if (desiredFrom < entry.loadedFrom) {
        const got = await fetchStepsOffset(cfg, cascadeId, desiredFrom);
        entry.loadedFrom = desiredFrom;
        entry.steps = got;
        entry.loadedTo = desiredFrom + got.length;
        entry.totalSteps = entry.loadedTo;
        entry.updatedAt = Date.now();
        updateOrphans(entry, got, desiredFrom);
      }

      touchCache(cascadeId, entry);
      const viewFrom = Math.max(entry.loadedFrom, Math.min(desiredFrom, entry.loadedTo));
      let viewTo = entry.totalSteps;
      if (hasFrom && hasBefore) viewTo = Math.max(viewFrom, Math.min(beforeNorm, entry.totalSteps));
      else if (hasFrom && maxSteps != null) viewTo = Math.max(viewFrom, Math.min(viewFrom + maxSteps, entry.totalSteps));
      const slice = entry.steps.slice(viewFrom - entry.loadedFrom, viewTo - entry.loadedFrom);
      const hasMore = (opts && opts.isSideQuestionDetail) ? false : viewFrom > 0;
      return {
        entry,
        steps: slice,
        range: { loadedFrom: viewFrom, loadedTo: viewTo, totalSteps: entry.totalSteps, hasEarlier: hasMore, hasMore },
      };
    })().finally(() => {
      if (INFLIGHT_STEP_SLICE.get(sliceKey) === p) INFLIGHT_STEP_SLICE.delete(sliceKey);
    });
    INFLIGHT_STEP_SLICE.set(sliceKey, p);
    return p;
  }

  function extractConfigFromPlannerConfig(pc, lastUserAt = 0) {
    if (!pc || typeof pc !== 'object') return null;
    const planModel = pc.planModel || null;
    const modelName = pc.modelName || null;
    const exec = ((pc.planExecuteConfig || {}).executionModel) || null;
    const tc = pc.toolConfig || {};
    const permissionPreset = (tc.permissionConfig && tc.permissionConfig.effectivePermissionPreset) || null;
    const autoPolicy = (tc.runCommand && tc.runCommand.autoCommandConfig && tc.runCommand.autoCommandConfig.autoExecutionPolicy) || null;
    if (planModel || modelName || exec || permissionPreset || autoPolicy) {
      return { planModel, modelName, exec, permissionPreset, autoPolicy, lastUserAt };
    }
    return null;
  }

  function extractUserConfigFromSteps(steps) {
    for (let i = (steps || []).length - 1; i >= 0; i--) {
      const s = steps[i];
      if (!s || s.type !== 'CORTEX_STEP_TYPE_USER_INPUT') continue;
      const pc = (((s.userInput || {}).userConfig || {}).plannerConfig) || null;
      const lastUserAt = toMs((s.metadata || {}).createdAt) || 0;
      const meta = extractConfigFromPlannerConfig(pc, lastUserAt);
      if (meta) return meta;
    }
    return null;
  }

  function extractTailModelFromSteps(steps) {
    for (let i = (steps || []).length - 1; i >= 0; i--) {
      const s = steps[i];
      if (!s || typeof s !== 'object') continue;
      const md = s.metadata || {};
      const pr = s.plannerResponse || {};
      const gm = md.generatorModel
        || (md.modelUsage && md.modelUsage.model)
        || (md.chatModel && (md.chatModel.model || md.chatModel.responseModel))
        || pr.generatorModel || pr.model || pr.modelName || null;
      if (gm) {
        const str = String(gm);
        return {
          planModel: str,
          modelName: !/^MODEL_/i.test(str) ? str : null,
          exec: null, permissionPreset: null, autoPolicy: null, lastUserAt: 0,
        };
      }
    }
    return null;
  }

  function extractConfigFromConvMeta(r) {
    if (!r || typeof r !== 'object') return null;
    const md = (r.metadata && typeof r.metadata === 'object') ? r.metadata : {};
    const sc = (r.staticConfig && typeof r.staticConfig === 'object')
      ? r.staticConfig
      : ((md.staticConfig && typeof md.staticConfig === 'object') ? md.staticConfig : {});
    const cc = sc.cascadeConfig || r.cascadeConfig || md.cascadeConfig || {};
    const pc = cc.plannerConfig || sc.plannerConfig || r.plannerConfig || md.plannerConfig || null;
    const fromPc = extractConfigFromPlannerConfig(pc, 0);
    if (fromPc) return fromPc;
    const spec = (md.subagentSpec && typeof md.subagentSpec === 'object') ? md.subagentSpec : {};
    const fb = spec.model || spec.modelName || md.model || md.modelName || r.model || null;
    if (fb) {
      const str = String(fb);
      return {
        planModel: str, modelName: !/^MODEL_/i.test(str) ? str : null,
        exec: null, permissionPreset: null, autoPolicy: null, lastUserAt: 0,
      };
    }
    return null;
  }

  function cleanModelDisplay(baseId, fallback) {
    const b = baseId ? baseById(baseId) : null;
    if (b && b.label) return String(b.label).replace(/\s*·\s*(New|Leaving Soon|Notice)$/i, '').trim();
    return fallback || baseId || null;
  }

  async function resolveModelAndConfig(cfg, cascadeId, entry, self, opts = {}) {
    let meta = extractUserConfigFromSteps(entry.steps);
    if (meta) {
      entry.modelMeta = meta;
      entry.modelMetaEmptyAt = 0;
    } else if (entry.modelMeta) {
      meta = entry.modelMeta;
    } else {
      const tailMeta = extractTailModelFromSteps(entry.steps);
      const isSubDetail = Boolean(opts && opts.isSubagentDetail);
      if (isSubDetail && tailMeta) {
        meta = tailMeta;
      } else {
        const now = Date.now();
        const skipProbe = Boolean(entry.modelMetaEmptyAt && (now - entry.modelMetaEmptyAt) < 30000);
        let convMeta = null;
        if (!skipProbe) {
          try {
            const r = await lsRpc(cfg, 'GetConversationMetadata', { conversationId: cascadeId });
            convMeta = extractConfigFromConvMeta(r);
          } catch { /* 忽略元数据探测失败 */ }
          if (!convMeta) entry.modelMetaEmptyAt = now;
        }
        if (convMeta && tailMeta) {
          meta = {
            planModel: convMeta.planModel || tailMeta.planModel || null,
            modelName: convMeta.modelName || tailMeta.modelName || null,
            exec: convMeta.exec || null,
            permissionPreset: convMeta.permissionPreset || null,
            autoPolicy: convMeta.autoPolicy || null,
            lastUserAt: 0,
          };
        } else {
          meta = convMeta || tailMeta || null;
        }
      }
      if (meta) {
        entry.modelMeta = meta;
        entry.modelMetaEmptyAt = 0;
      }
    }

    let shownModel = null;
    let shownEffort = null;
    if (meta) {
      const planFull = nameOfEnum(meta.planModel) || meta.modelName || null;
      if (planFull) {
        if (meta.exec) {
          shownModel = ORCH_BY_FAMILY[familyOfModel(planFull)] || planFull;
          shownEffort = effortOf(planFull) || effortOf(nameOfEnum(meta.exec));
        } else {
          shownModel = planFull;
          shownEffort = effortOf(planFull);
        }
      }
    }
    const allPrefs = (prefsMap && prefsMap()) || {};
    const defaultPrefs = allPrefs._default || {};
    const rawPrefs = allPrefs[cascadeId] || {};
    const lastUserAt = (meta && meta.lastUserAt) || 0;
    const prefsStale = !rawPrefs.at || (lastUserAt && rawPrefs.at + 180000 < lastUserAt);
    const ownPrefs = prefsStale ? {} : rawPrefs;
    const model = modelBaseOf(ownPrefs.model) || modelBaseOf(shownModel) || null;
    const effort = ownPrefs.effort || shownEffort || effortOf(shownModel) || null;
    const serverPresetMode = PRESET_TO_MODE[(self && self.permissionPreset) || '']
      || PRESET_TO_MODE[(meta && meta.permissionPreset) || '']
      || null;
    const autoPolicy = meta && meta.autoPolicy;
    const explicitPolicyMode = autoPolicy === 'CASCADE_COMMANDS_AUTO_EXECUTION_EAGER' ? 'full-access'
      : autoPolicy === 'CASCADE_COMMANDS_AUTO_EXECUTION_OFF' ? 'read-only'
      : autoPolicy === 'CASCADE_COMMANDS_AUTO_EXECUTION_AUTO' ? 'auto-decide'
      : null;
    const hostDefaultMode = (typeof readHostDefaultPermissionMode === 'function' ? readHostDefaultPermissionMode() : null) || null;
    const permissionMode = serverPresetMode
      || ownPrefs.permissionMode
      || explicitPolicyMode
      || hostDefaultMode
      || defaultPrefs.permissionMode
      || 'full-access';
    return { model, modelDisplay: cleanModelDisplay(model, shownModel), effort, permissionMode };
  }

  function readCachedChildMetaOnly(subId, isRunning = false) {
    const ttl = isRunning ? CHILD_META_TTL_RUNNING : CHILD_META_TTL_DONE;
    const hit = CHILD_META_CACHE.get(subId);
    if (!hit || Date.now() - hit.at >= ttl) return null;
    CHILD_META_CACHE.delete(subId);
    CHILD_META_CACHE.set(subId, hit);
    return hit.val;
  }

  async function getCachedChildMeta(cfg, subId, isRunning = false) {
    const cached = readCachedChildMetaOnly(subId, isRunning);
    if (cached) return cached;
    const val = await childMeta(cfg, subId).catch(() => ({ role: '', typeName: '', createdAt: null }));
    CHILD_META_CACHE.delete(subId);
    CHILD_META_CACHE.set(subId, { at: Date.now(), val });
    if (CHILD_META_CACHE.size > CHILD_META_MAX) {
      CHILD_META_CACHE.delete(CHILD_META_CACHE.keys().next().value);
    }
    return val;
  }

  function parseUserInputV2(step, stepIndex, threadId, at) {
    const ui = step.userInput || {};
    const sideQuestionQuotes = extractSideQuestionQuotes(ui.items, 240);
    const joined = Array.isArray(ui.items)
      ? ui.items.reduce((acc, it) => {
        if (!it) return acc;
        const scName = it.item && it.item.slashCommand && it.item.slashCommand.info && it.item.slashCommand.info.name;
        const part = it.text || (it.chunk && it.chunk.value) || (scName ? `/${scName}` : '');
        if (!part) return acc;
        if (!acc) return part;
        return (/^\s/.test(part) || /\s$/.test(acc)) ? `${acc}${part}` : `${acc}\n${part}`;
      }, '')
      : '';
    const rawText = ui.userResponse || ui.text || joined || '';
    const { text: rawSplitText, contextText } = splitUserContext(rawText);
    const text = sideQuestionQuotes.length
      ? stripSideQuestionPlaceholders(rawSplitText, sideQuestionQuotes)
      : rawSplitText;
    const mediaArr = Array.isArray(ui.media) ? ui.media : (ui.media ? [ui.media] : []);
    const attachments = [];
    for (let i = 0; i < mediaArr.length; i++) {
      const md = mediaArr[i];
      if (!md) continue;
      const att = normalizeAttV2(photoAttachment(md.inlineData, md.mimeType, md.description || `图片${i + 1}`, md.uri, md.thumbnail, threadId));
      if (att) attachments.push(att);
    }
    const fileComments = [];
    const nameOf = u => { const p = uriToPath(u) || String(u || ''); return path.basename(p) || p || '文件'; };
    const pushComment = (file, comment, crop, idx) => {
      let g = fileComments.find(x => x.file === file);
      if (!g) { g = { file, comments: [] }; fileComments.push(g); }
      if (comment) g.comments.push(comment);
      if (crop && attachments.length < 16) {
        const att = normalizeAttV2(photoAttachment(crop.inlineData, crop.mimeType, `${file} #${idx}`, crop.uri, crop.thumbnail, threadId));
        if (att) attachments.push(att);
      }
    };
    for (const fc of Array.isArray(ui.fileComments) ? ui.fileComments : []) {
      const file = nameOf(fc && fc.fileUri);
      const infos = Array.isArray(fc && fc.fileCommentInfos) ? fc.fileCommentInfos : [];
      infos.forEach((info, i) => pushComment(file, String((info && info.comment) || '').trim(), info && info.imageSelection && info.imageSelection.croppedMedia, i + 1));
    }
    for (const ac of Array.isArray(ui.artifactComments) ? ui.artifactComments : []) {
      const file = nameOf(ac && ac.artifactUri);
      const sels = (ac && ac.selections && Array.isArray(ac.selections.selections)) ? ac.selections.selections : [];
      if (sels.length) {
        sels.forEach((el, i) => pushComment(file, i === 0 ? String((ac && ac.comment) || '').trim() : '', el && el.imageSelection && el.imageSelection.croppedMedia, i + 1));
      } else {
        pushComment(file, String((ac && ac.comment) || '').trim(), ac && ac.fullFile, 1);
      }
    }
    if (!text && !contextText && !fileComments.length && !attachments.length && !sideQuestionQuotes.length) return null;
    return {
      stepIndex, at,
      text: textOf(text, 24000),
      contextText: textOf(contextText, 24000),
      fileComments,
      attachments,
      sideQuestionQuotes,
    };
  }

  function formatStepBytes(n) {
    const v = Number(n);
    if (!Number.isFinite(v) || v <= 0) return '';
    if (v >= 1024 * 1024) return `${(v / (1024 * 1024)).toFixed(1)} MB`;
    if (v >= 1024) return `${Math.round(v / 1024)} KB`;
    return `${v} B`;
  }

  function formatMediaWindowSubtitle(md) {
    if (!md || typeof md !== 'object') return '';
    const sp = md.startPage != null && Number.isFinite(Number(md.startPage)) ? Number(md.startPage) : null;
    const ep = md.endPage != null && Number.isFinite(Number(md.endPage)) ? Number(md.endPage) : null;
    if (sp != null && ep != null) {
      return sp === ep ? `第 ${sp} 页` : `第 ${sp}–${ep} 页`;
    }
    if (sp != null) return `第 ${sp} 页起`;
    if (ep != null) return `至第 ${ep} 页`;
    const fmtMs = ms => {
      const sec = Math.max(0, Math.round(Number(ms) / 1000));
      const m = Math.floor(sec / 60), s = sec % 60;
      return `${m}:${String(s).padStart(2, '0')}`;
    };
    const st = md.startTime != null && Number.isFinite(Number(md.startTime)) ? Number(md.startTime) : null;
    const et = md.endTime != null && Number.isFinite(Number(md.endTime)) ? Number(md.endTime) : null;
    if (st != null && et != null) return `${fmtMs(st)}–${fmtMs(et)}`;
    return '';
  }

  function parseViewFileV2(step, stepIndex, threadId, at, completedAt, dur) {
    const v = step.viewFile || {};
    const absPath = uriToPath(v.absolutePathUri) || String(v.absolutePathUri || '');
    const label = path.basename(absPath) || shortPath(v.absolutePathUri) || '文件';
    const ext = path.extname(label).replace(/^\./, '').toLowerCase() || '';
    const md = v.mediaData && typeof v.mediaData === 'object' ? v.mediaData : null;
    const mediaMime = String((md && md.mimeType) || '').trim().toLowerCase();
    const isImageMedia = Boolean(
      md && (
        mediaMime.startsWith('image/')
        || (!mediaMime && (Boolean(md.inlineData) || /^(png|jpe?g|webp|gif|bmp|svg|avif|ico)$/i.test(ext)))
      )
    );
    if (isImageMedia) {
      const att = normalizeAttV2(photoAttachment(md.inlineData, md.mimeType, label, v.absolutePathUri, null, threadId));
      if (att) {
        return [{
          kind: 'block',
          block: {
            id: `s${stepIndex}:img`, type: 'imageView', stepIndex, at: completedAt || at,
            filePath: absPath, label, attachment: att,
          },
        }];
      }
    }
    const start0 = v.startLine != null && Number.isFinite(Number(v.startLine)) ? Number(v.startLine) : 0;
    const endRaw = v.endLine != null && Number.isFinite(Number(v.endLine)) ? Number(v.endLine) : null;
    let lineRange = '';
    if (endRaw != null) {
      lineRange = start0 === 0 && endRaw > 0
        ? `#L1-${endRaw}`
        : `#L${start0 + 1}-${Math.max(start0 + 1, endRaw + 1)}`;
    } else if (Number(v.numLines) > 0) {
      lineRange = `#L1-${Number(v.numLines)}`;
    }
    const mediaWin = formatMediaWindowSubtitle(md);
    const bytesVal = v.numBytes || (md && md.intrinsicMetadata && md.intrinsicMetadata.sizeBytes) || 0;
    const subtitle = [
      mediaWin,
      v.numLines ? `${v.numLines} 行` : '',
      formatStepBytes(bytesVal),
    ].filter(Boolean).join(' · ');
    return [{
      kind: 'step',
      item: makeStepItem({
        id: `s${stepIndex}:view`, stepIndex, kind: 'explore', status: mapStepStatus(step),
        at, completedAt: completedAt || at, durationMs: dur,
        title: label, subtitle, filePath: absPath, lineRange, ext,
        output: textOf(v.content, 4000),
      }),
    }];
  }

  function parsePlannerResponseV2(step, stepIndex, at, completedAt, dur) {
    const p = step.plannerResponse || {};
    const out = [];
    const st = mapStepStatus(step);
    if (p.thinking && String(p.thinking).trim()) {
      const thinkDur = parseDurationMs(p.thinkingDuration) || dur;
      out.push({
        kind: 'step',
        item: makeStepItem({
          id: `s${stepIndex}:think`, stepIndex, kind: 'thinking', status: st,
          at, completedAt: completedAt || at, durationMs: thinkDur,
          title: thinkDur > 0 ? `Thinking ${fmtDurCn(thinkDur)}` : 'Thinking',
          output: textOf(p.thinking, 16000),
        }),
      });
    }
    const md = String(p.modifiedResponse || p.response || '').trim();
    if (md) {
      out.push({
        kind: 'block',
        block: {
          id: `s${stepIndex}:asst`, type: 'assistant', stepIndex,
          at: completedAt || at, completedAt: completedAt || at,
          markdown: textOf(md, 60000),
        },
      });
    }
    return out;
  }

  function parseMcpToolV2(step, stepIndex, at, completedAt, dur) {
    const m = step.mcpTool || {};
    const call = m.toolCall || {};
    const name = [m.serverName, call.name].filter(Boolean).join('/') || 'mcp';
    const rawErr = step.error && (step.error.shortError || step.error.fullError || step.error.message);
    const output = m.resultString || readUri(m.resultUri) || rawErr || '';
    return [{
      kind: 'step',
      item: makeStepItem({
        id: `s${stepIndex}:mcp`, stepIndex, kind: 'mcp', status: mapStepStatus(step),
        at, completedAt: completedAt || at, durationMs: dur,
        title: name, subtitle: '',
        input: prettyJson(call.argumentsJson, 3000),
        output: textOf(output, 6000),
      }),
    }];
  }

  function parseRunCommandV2(step, stepIndex, at, completedAt, dur) {
    const rc = step.runCommand || {};
    const cmd = String(rc.commandLine || rc.proposedCommandLine || '');
    let toolSummary = rc.toolSummary || '';
    if (!toolSummary && step.metadata && step.metadata.toolCall && step.metadata.toolCall.argumentsJson) {
      try { toolSummary = JSON.parse(step.metadata.toolCall.argumentsJson).toolSummary || ''; } catch {}
    }
    const firstLine = (cmd.split(/\r?\n/).find(l => l.trim()) || '').trim().slice(0, 90);
    const title = toolSummary || cmdPurpose(cmd) || firstLine || '运行命令';
    const rawOut = rc.combinedOutput;
    const output = typeof rawOut === 'string'
      ? rawOut
      : ((rawOut && (rawOut.full || rawOut.output || rawOut.text)) || '');
    const codeNum = rc.exitCode != null && rc.exitCode !== '' ? Number(rc.exitCode) : NaN;
    const exitCode = Number.isInteger(codeNum) ? codeNum : null;
    const isRunning = mapStepStatus(step) === 'running';
    const failed = !isRunning && (step.status === 'CORTEX_STEP_STATUS_ERROR' || Boolean(step.error) || (exitCode !== null && exitCode !== 0));
    const humanErr = step.error ? humanErrorText(step.error, cmd) : '';
    const out = [{
      kind: 'step',
      item: makeStepItem({
        id: `s${stepIndex}:cmd`, stepIndex, kind: 'command',
        status: isRunning ? 'running' : (failed ? 'error' : mapStepStatus(step)),
        at, completedAt: completedAt || at, durationMs: dur,
        title, subtitle: rc.cwd || '',
        command: cmd.slice(0, 8000), cwd: rc.cwd || '', exitCode,
        output: textOf(output || humanErr, 8000),
      }),
    }];
    if (step.error && humanErr) {
      const em = step.error.error || step.error;
      out.push({
        kind: 'block',
        block: {
          id: `s${stepIndex}:cmderr`, type: 'error', stepIndex, at: completedAt || at,
          title: `命令失败：${title}`, message: humanErr,
          detail: String(em.fullError || em.shortError || '').slice(0, 4000),
          errorId: String(em.errorId || ''),
        },
      });
    }
    return out;
  }

  function parseCodeActionV2(step, stepIndex, at, completedAt, dur) {
    const c = step.codeAction || {};
    const r = c.actionResult || {};
    const edit = r.edit || {};
    const spec = c.actionSpec || {};
    const isArtifact = Boolean(c.isArtifactFile);
    const created = Boolean(r.createFile || edit.createFile || spec.createFile);
    const rawUri = edit.absoluteUri
      || (r.createFile && r.createFile.absoluteUri)
      || (spec.createFile && spec.createFile.path && spec.createFile.path.absoluteUri)
      || (spec.command && spec.command.file && spec.command.file.absoluteUri)
      || '';
    const absPath = uriToPath(rawUri) || String(rawUri || '');
    const label = path.basename(absPath) || shortPath(rawUri) || '文件';
    const ext = path.extname(label).replace(/^\./, '').toLowerCase() || '';
    const diff = unifiedDiffV2(edit.diff || r.diff);
    const ds = c.diffStats || {};
    const additions = Number(ds.additions) || (diff ? (diff.match(/^\+/gm) || []).length : 0);
    const deletions = Number(ds.deletions) || (diff ? (diff.match(/^-(?!-)/gm) || []).length : 0);
    const item = makeStepItem({
      id: `s${stepIndex}:edit`, stepIndex, kind: isArtifact ? 'artifact' : 'edit',
      status: mapStepStatus(step), at, completedAt: completedAt || at, durationMs: dur,
      title: label, subtitle: created ? '新建' : '修改',
      filePath: absPath, ext, diff: diff || null, additions, deletions,
    });
    return [{ kind: 'step', item, _isCreate: created }];
  }

  function parseGenericAskResultTextV2(raw) {
    const text = String(raw || '');
    const out = new Map();
    if (!text.trim()) return out;
    const lines = text.split(/\r?\n/);
    let curIdx = null;
    let buf = [];
    const flush = () => {
      if (curIdx != null) out.set(curIdx, buf.join('\n').trim());
      curIdx = null;
      buf = [];
    };
    for (const line of lines) {
      const m = /^A(\d+):\s*(.*)$/.exec(line);
      if (m) {
        flush();
        curIdx = Number(m[1]) - 1;
        buf = [m[2]];
      } else if (curIdx != null) {
        if (/^(?:Created At|Completed At):/i.test(line)) { flush(); continue; }
        buf.push(line);
      }
    }
    flush();
    return out;
  }

  function extractGenericAskDataV2(step) {
    const g = (step && step.generic && typeof step.generic === 'object') ? step.generic : null;
    if (!g) return null;
    const args = (g.args && typeof g.args === 'object') ? g.args : {};
    const res = (g.result && typeof g.result === 'object') ? g.result : {};
    const toolName = String(
      (step.metadata && step.metadata.toolCall && step.metadata.toolCall.name)
      || g.toolName || g.name || ''
    ).trim();

    let rawQs = args.questions;
    if (typeof rawQs === 'string') {
      try { rawQs = JSON.parse(rawQs); } catch { rawQs = null; }
    }
    if (!Array.isArray(rawQs) && toolName === 'ask_question') {
      const argJson = step.metadata && step.metadata.toolCall && step.metadata.toolCall.argumentsJson;
      if (typeof argJson === 'string' && argJson.trim()) {
        try {
          const parsedArgs = JSON.parse(argJson);
          if (Array.isArray(parsedArgs && parsedArgs.questions)) rawQs = parsedArgs.questions;
          else if (typeof (parsedArgs && parsedArgs.questions) === 'string') rawQs = JSON.parse(parsedArgs.questions);
        } catch { /* ignore */ }
      }
    }
    if (!Array.isArray(rawQs) || !rawQs.length) return null;
    const looksLikeQuestions = toolName === 'ask_question'
      || rawQs.every(q => q && typeof q === 'object' && typeof q.question === 'string' && Array.isArray(q.options));
    if (!looksLikeQuestions) return null;

    let rawResultText = typeof res.result === 'string'
      ? res.result
      : (typeof g.result === 'string' ? g.result : '');
    if (!rawResultText && res.stepRenderInfo && Array.isArray(res.stepRenderInfo.contentBlocks)) {
      rawResultText = res.stepRenderInfo.contentBlocks
        .map(cb => (cb && (cb.markdown || cb.text || (cb.terminal && cb.terminal.output))) || '')
        .filter(Boolean)
        .join('\n');
    }
    const resultAnswers = parseGenericAskResultTextV2(rawResultText);
    const cancelled = /CANCEL/i.test(String(step.status || ''))
      || Boolean(res.cancelled)
      || /(?:user\s+cancelled|cancelled\s+by\s+user|用户已取消)/i.test(rawResultText);

    return {
      source: 'generic',
      questions: rawQs,
      responses: Array.isArray(res.responses) ? res.responses : [],
      resultAnswers,
      cancelled,
    };
  }

  function parseGenericV2(step, stepIndex, cascadeId, at, completedAt, dur, ctx) {
    const g = step.generic || {};
    const args = (g.args && typeof g.args === 'object') ? g.args : {};
    const res = (g.result && typeof g.result === 'object') ? g.result : {};
    const sri = (res.stepRenderInfo && typeof res.stepRenderInfo === 'object') ? res.stepRenderInfo : {};
    const toolName = (step.metadata && step.metadata.toolCall && step.metadata.toolCall.name) || '';

    const genericAsk = extractGenericAskDataV2(step);
    if (genericAsk) {
      return parseAskQuestionV2(step, stepIndex, cascadeId, at, completedAt, ctx, genericAsk);
    }

    if (toolName === 'update_steps' || (typeof args.steps === 'string' && !sri.titlePrefix)) {
      let list = parsePlanStepsV2(args.steps);
      if (!list.length && typeof sri.markdown === 'string') list = parsePlanMarkdownV2(sri.markdown);
      if (!list.length) return [];
      const done = list.filter(x => x.status === 'done').length;
      const inProg = list.find(x => x.status === 'in_progress');
      const title = (typeof sri.title === 'string' && sri.title.trim()) || (inProg && inProg.title) || '工作计划';
      const block = {
        id: `s${stepIndex}:plan`, type: 'plan', stepIndex, at: completedAt || at,
        title, done, total: list.length, steps: list,
      };
      ctx.latestPlan = block;
      return [{ kind: 'block', block }];
    }

    if (toolName === 'update_focus' || typeof args.focus === 'string') {
      const f = String(args.focus || sri.title || '').trim();
      if (f) ctx.currentFocus = f;
      return [];
    }
    if (sri.hidden === true) return [];

    let filePath = null, lineRange = null, ext = null;
    const partTexts = [];
    for (const part of Array.isArray(sri.titleParts) ? sri.titleParts : []) {
      if (!part || typeof part !== 'object') continue;
      if (part.text) partTexts.push(String(part.text));
      else if (part.code) partTexts.push(String(part.code));
      else if (part.file && part.file.uri) {
        const fp = uriToPath(part.file.uri) || String(part.file.uri);
        const bn = path.basename(fp) || fp;
        if (!filePath) {
          filePath = fp;
          ext = path.extname(bn).replace(/^\./, '').toLowerCase() || '';
          const s0 = part.file.startLine != null ? Number(part.file.startLine) : null;
          const e0 = part.file.endLine != null ? Number(part.file.endLine) : null;
          if (s0 != null && e0 != null && e0 > 0) lineRange = `#L${Math.max(1, s0)}-${e0}`;
        }
        partTexts.push(bn);
      } else if (part.link) {
        partTexts.push(String(part.link.label || part.link.url || ''));
      }
    }

    let subagentId = null, subagentRole = null;
    const outBlocks = [];
    for (const cb of Array.isArray(sri.contentBlocks) ? sri.contentBlocks : []) {
      if (!cb || typeof cb !== 'object') continue;
      if (cb.agent) {
        if (cb.agent.conversationId && !subagentId) subagentId = String(cb.agent.conversationId);
        if (cb.agent.title && !subagentRole) subagentRole = String(cb.agent.title);
        if (cb.agent.conversationId) {
          ctx.spawnBySubId.set(String(cb.agent.conversationId), {
            stepIndex, role: String(cb.agent.title || args.name || 'worker'), typeName: 'swarm',
          });
        }
        outBlocks.push(`${cb.agent.title || 'agent'}${cb.agent.subtitle ? ` (${cb.agent.subtitle})` : ''}`);
      } else if (cb.markdown) outBlocks.push(String(cb.markdown));
      else if (cb.text) outBlocks.push(String(cb.text));
      else if (cb.code && cb.code.content) outBlocks.push(String(cb.code.content));
      else if (cb.terminal && cb.terminal.output) outBlocks.push(String(cb.terminal.output));
    }

    const parsedRes = extractJsonObject(res.result);
    if (parsedRes && typeof parsedRes === 'object') {
      const cid = parsedRes.conversation_id || parsedRes.conversationId || null;
      const nm = parsedRes.name || args.name || null;
      if (cid) {
        if (!subagentId) subagentId = String(cid);
        if (!subagentRole && nm) subagentRole = String(nm);
        ctx.spawnBySubId.set(String(cid), { stepIndex, role: String(nm || subagentRole || 'worker'), typeName: 'swarm' });
      }
      if (Array.isArray(parsedRes.workers)) {
        for (const w of parsedRes.workers) {
          const wcid = w && (w.conversation_id || w.conversationId);
          if (wcid) ctx.spawnBySubId.set(String(wcid), { stepIndex, role: String(w.name || 'worker'), typeName: 'swarm' });
        }
      }
    }

    const tdTitle = (step.taskDetails && typeof step.taskDetails.title === 'string' && step.taskDetails.title.trim()) || '';
    const scheduleLabel = (toolName === 'schedule' || step.taskDetails)
      ? (tdTitle || (Number(args.DurationSeconds) > 0 ? `${fmtDurBrief(args.DurationSeconds)} timer` : (args.CronExpression ? `cron (${args.CronExpression})` : '定时任务')))
      : '';
    const title = [sri.titlePrefix, partTexts.join(' ')].filter(Boolean).join(' ').trim()
      || (typeof sri.title === 'string' && sri.title.trim())
      || scheduleLabel
      || toolName || String(args.name || args.Name || '') || '工具';
    const isSwarm = /^(swarm|read_board|post_message|swarm_wait)$/.test(toolName) || Boolean(subagentId);
    const isExplore = !isSwarm && (sri.aggregationKey === 'files'
      || /^(read_file|search_web|find_by_name|grep_search|list_dir)$/.test(toolName)
      || /^(Analyzed|Read|Searched|Viewed|Listed)\b/i.test(sri.titlePrefix || ''));
    const isEdit = !isSwarm && !isExplore && (/^(edit_file|write_file)$/.test(toolName) || /^(Edited|Created|Wrote)\b/i.test(sri.titlePrefix || ''));
    const kind = isSwarm ? 'swarm' : isExplore ? 'explore' : isEdit ? 'edit' : 'tool';
    const rawOut = outBlocks.join('\n\n').trim() || res.result || (step.error && humanErrorText(step.error)) || '';

    return [{
      kind: 'step',
      item: makeStepItem({
        id: `s${stepIndex}:gen`, stepIndex, kind, status: mapStepStatus(step),
        at, completedAt: completedAt || at, durationMs: dur,
        title, subtitle: toolName && toolName !== title ? toolName : '',
        filePath, lineRange, ext,
        input: Object.keys(args).length ? prettyJson(args, 2500) : '',
        output: textOf(rawOut, 6000),
        subagentId, subagentRole,
      }),
    }];
  }

  function parseSearchWebV2(step, stepIndex, at, completedAt, dur) {
    const sw = step.searchWeb || {};
    const query = String(sw.query || '').trim();
    const docs = Array.isArray(sw.webDocuments) ? sw.webDocuments : [];
    const docLines = docs.slice(0, 8).map(d => `- ${d.title || d.url || ''}${d.url ? ` (${d.url})` : ''}`).join('\n');
    const output = [sw.summary || '', docLines].filter(Boolean).join('\n\n');
    return [{
      kind: 'step',
      item: makeStepItem({
        id: `s${stepIndex}:web`, stepIndex, kind: 'explore', status: mapStepStatus(step),
        at, completedAt: completedAt || at, durationMs: dur,
        title: query ? `联网搜索: ${query.slice(0, 80)}` : '联网搜索',
        subtitle: [sw.domain || '', docs.length ? `${docs.length} 条结果` : ''].filter(Boolean).join(' · '),
        input: query, output: textOf(output, 6000),
      }),
    }];
  }

  function parseListResourcesV2(step, stepIndex, at, completedAt, dur) {
    const lr = step.listResources || {};
    return [{
      kind: 'step',
      item: makeStepItem({
        id: `s${stepIndex}:res`, stepIndex, kind: 'explore', status: mapStepStatus(step),
        at, completedAt: completedAt || at, durationMs: dur,
        title: lr.serverName ? `列出资源 · ${lr.serverName}` : '列出资源',
        subtitle: lr.serverName || '',
        output: prettyJson(lr.resources || lr, 3000),
      }),
    }];
  }

  function parseInvokeSubagentV2(step, stepIndex, at, completedAt, dur, ctx) {
    const inv = step.invokeSubagent || {};
    const subs = Array.isArray(inv.subagents) ? inv.subagents : [inv];
    const results = Array.isArray(inv.results) ? inv.results : [];
    return subs.map((s2, k) => {
      const subId = (results[k] && results[k].conversationId) ? String(results[k].conversationId) : null;
      const role = String(s2.role || s2.typeName || 'subagent');
      if (subId) ctx.spawnBySubId.set(subId, { stepIndex, role, typeName: String(s2.typeName || 'subagent') });
      return {
        kind: 'step',
        item: makeStepItem({
          id: `s${stepIndex}:sub${k}`, stepIndex, kind: 'swarm', status: mapStepStatus(step),
          at, completedAt: completedAt || at, durationMs: dur,
          title: `子代理 · ${role}`, subtitle: String(s2.typeName || ''),
          input: textOf(s2.initialPrompt || s2.prompt || '', 2000),
          output: subId ? `conversationId: ${subId}` : '',
          subagentId: subId, subagentRole: role,
        }),
      };
    });
  }

  function normalizeAskOptionV2(o, oi) {
    if (typeof o === 'string') return { id: String(oi), label: o.trim(), description: '' };
    if (!o || typeof o !== 'object') return { id: String(oi), label: '', description: '' };
    const label = String(o.text || o.label || o.value || '').trim();
    const description = String(o.description || o.subtitle || '').trim();
    const id = o.id != null ? String(o.id) : String(oi);
    return { id, label, description };
  }

  function getAskQuestionAnswerStateV2(q, resp, textAnswer, optsNormalized) {
    const selA = Array.isArray(q && q.selectedOptionIds) ? q.selectedOptionIds
      : (Array.isArray(q && q.selected_option_ids) ? q.selected_option_ids : []);
    const selB = Array.isArray(resp && resp.selectedOptionIds) ? resp.selectedOptionIds
      : (Array.isArray(resp && resp.selected_option_ids) ? resp.selected_option_ids : []);
    const selectedIds = [...new Set([...selA, ...selB].map(x => String(x)).filter(Boolean))];
    let writeIn = String(
      (q && (q.writeInResponse || q.write_in_response || q.customAnswer))
      || (resp && (resp.writeInResponse || resp.write_in_response || resp.customAnswer))
      || ''
    ).trim();

    const rawTextAns = String(textAnswer || '').trim();
    if (rawTextAns && !selectedIds.length && !writeIn) {
      const opts = Array.isArray(optsNormalized) ? optsNormalized : [];
      const exactHit = opts.find(o => o.label === rawTextAns);
      if (exactHit) {
        selectedIds.push(exactHit.id);
      } else {
        // 多选结果可能用逗号/分号/换行拼接，先按完整标签匹配，剩余文本落到 writeIn
        const matched = [];
        let remain = rawTextAns;
        for (const o of opts) {
          if (o.label && remain.includes(o.label)) {
            matched.push(o.id);
            remain = remain.split(o.label).join(' ');
          }
        }
        if (matched.length) {
          for (const id of matched) if (!selectedIds.includes(id)) selectedIds.push(id);
          const leftover = remain.replace(/^[\s,，;；、]+|[\s,，;；、]+$/g, '').trim();
          if (leftover) writeIn = leftover;
        } else {
          writeIn = rawTextAns;
        }
      }
    }

    const hasAnswer = selectedIds.length > 0 || writeIn.length > 0;
    return { selectedIds, writeIn, hasAnswer };
  }

  function clearReplyAskInteractions(ctx) {
    if (!ctx) return;
    if (Array.isArray(ctx.pendingInteractions) && ctx.pendingInteractions.length) {
      ctx.pendingInteractions = ctx.pendingInteractions.filter(it => it && it.mode !== 'reply');
    }
    if (ctx.activeAutoSkippedAskBlock && ctx.activeAutoSkippedAskBlock.block) {
      ctx.activeAutoSkippedAskBlock.block.markdown = `**已跳过的选项**\n\n${ctx.activeAutoSkippedAskBlock.body}`;
      ctx.activeAutoSkippedAskBlock = null;
    }
  }

  function parseAskQuestionV2(step, stepIndex, cascadeId, at, completedAt, ctx, overrideData = null) {
    const aq = overrideData || step.askQuestion || {};
    const qs = Array.isArray(aq.questions) ? aq.questions : [];
    const resps = Array.isArray(aq.responses) ? aq.responses : [];
    const resultAnswers = aq.resultAnswers instanceof Map ? aq.resultAnswers : new Map();
    const answered = step.status === 'CORTEX_STEP_STATUS_DONE';
    const canceled = /CANCEL/i.test(String(step.status || '')) || Boolean(aq.cancelled);
    if (!qs.length) return [];

    const normalizedOptsList = qs.map(q => (Array.isArray(q && q.options) ? q.options : [])
      .map((o, oi) => normalizeAskOptionV2(o, oi))
      .filter(o => o.label));
    const answerStates = qs.map((q, qi) => getAskQuestionAnswerStateV2(
      q, resps[qi], resultAnswers.get(qi), normalizedOptsList[qi]
    ));
    const hasAnyAnswer = answerStates.some(st => st.hasAnswer);
    const isAutoSkipped = answered && !canceled && !hasAnyAnswer;

    // 新的 ask_question 出现时，清理之前尚未回复的自动跳过选项卡片
    clearReplyAskInteractions(ctx);

    const questionsPayload = qs.map((q, qi) => ({
      id: `q${qi}`,
      question: String((q && q.question) || ''),
      multiSelect: Boolean(q && (q.isMultiSelect || q.is_multi_select || q.multiSelect || q.multi_select || q.allowMultiple)),
      options: normalizedOptsList[qi],
    }));

    if (!answered && !canceled) {
      ctx.pendingInteractions.push({
        id: `${cascadeId}|${stepIndex}`,
        type: 'ask_question',
        mode: 'native',
        autoSkipped: false,
        supported: true,
        questions: questionsPayload,
      });
    } else if (isAutoSkipped) {
      ctx.pendingInteractions.push({
        id: `${cascadeId}|${stepIndex}`,
        type: 'ask_question',
        mode: 'reply',
        autoSkipped: true,
        supported: true,
        questions: questionsPayload,
      });
    }

    const lines = [];
    qs.forEach((q, qi) => {
      const st = answerStates[qi];
      const selIds = new Set(st.selectedIds);
      lines.push(`**${qi + 1}. ${String((q && q.question) || '').trim()}**`);
      normalizedOptsList[qi].forEach((opt) => {
        const checked = selIds.has(opt.id);
        const prefix = (answered && hasAnyAnswer) ? (checked ? '- [x] ' : '- [ ] ') : (checked ? '- [x] ' : '- ');
        lines.push(`${prefix}${opt.label}`);
      });
      if (st.writeIn) lines.push(`- [x] 自定义回答：${st.writeIn}`);
    });

    const body = lines.join('\n');
    let heading = '等待确认';
    if (canceled) heading = '已取消的问题';
    else if (answered && hasAnyAnswer) heading = '已确认的选项';
    else if (isAutoSkipped) heading = '待你选择（当前权限模式已自动跳过阻塞等待，请在下方选项卡片中点选回复）';

    const block = {
      id: `s${stepIndex}:ask`, type: 'assistant', stepIndex,
      at: completedAt || at, completedAt: completedAt || at,
      markdown: `**${heading}**\n\n${body}`,
    };
    if (isAutoSkipped) {
      ctx.activeAutoSkippedAskBlock = { block, body };
    }
    return [{ kind: 'block', block }];
  }

  function parseErrorMessageV2(step, stepIndex, at, completedAt) {
    const wrap = step.errorMessage || step.error || {};
    const em = wrap.error || wrap;
    const rawHead = String(em.userErrorMessage || em.shortError || em.message || '').split('\n')[0].trim();
    const title = rawHead.slice(0, 120) || '执行出错';
    const message = humanErrorText(wrap);
    const detail = String(em.fullError || em.details || em.modelErrorMessage || '').slice(0, 4000);
    const errorId = String(em.errorId || '');
    return [{
      kind: 'block',
      block: {
        id: `s${stepIndex}:err`, type: 'error', stepIndex,
        at: completedAt || at, title, message, detail, errorId,
      },
    }];
  }

  function parseSystemMessageV2(step, stepIndex, cascadeId, at, completedAt, ctx) {
    const sm = step.systemMessage || {};
    const ri = (sm.renderInfo && typeof sm.renderInfo === 'object') ? sm.renderInfo : {};
    const am = (sm.agentMessage && typeof sm.agentMessage === 'object') ? sm.agentMessage : {};
    if (ri.hidden === true || am.hideFromUser === true) return [];
    const partTexts = Array.isArray(ri.titleParts)
      ? ri.titleParts.map(p => (p && (p.text || p.code)) || '').filter(Boolean)
      : [];
    const title = [ri.titlePrefix, partTexts.join(' ')].filter(Boolean).join(' ').trim()
      || String(ri.title || '').trim()
      || String((am.renderDetails && am.renderDetails.messageTitle) || '').trim()
      || String(sm.eventType || '').trim()
      || '系统通知';
    const detailParts = [];
    for (const cb of Array.isArray(ri.contentBlocks) ? ri.contentBlocks : []) {
      if (!cb || typeof cb !== 'object') continue;
      if (cb.markdown) detailParts.push(String(cb.markdown));
      else if (cb.text) detailParts.push(String(cb.text));
      else if (cb.terminal && cb.terminal.output) detailParts.push(String(cb.terminal.output));
    }
    const rawDetail = detailParts.join('\n\n').trim() || am.content || sm.message || '';
    if (ctx && ctx.isSideQuestionDetail && /^\s*Above is the conversation history from the parent conversation\b/i.test(String(rawDetail))) {
      return [];
    }
    const detail = textOf(rawDetail, 4000);
    const tone = /error|fail|timeout|exception|拒绝|失败/i.test(`${title}\n${detail.slice(0, 300)}`) ? 'error' : 'info';
    const uuidRe = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
    const candSub = (am.sender && uuidRe.test(am.sender) && am.sender !== cascadeId) ? am.sender
      : (am.sourceMetadata && am.sourceMetadata.tool && am.sourceMetadata.tool.conversationId && am.sourceMetadata.tool.conversationId !== cascadeId)
        ? am.sourceMetadata.tool.conversationId : null;
    const block = {
      id: `s${stepIndex}:sys`, type: 'systemNotice', stepIndex,
      at: completedAt || at, tone, title, detail,
    };
    if (candSub) block.subagentId = String(candSub);
    return [{ kind: 'block', block }];
  }

  function parseStepV2(step, stepIndex, cascadeId, ctx) {
    if (!step || typeof step !== 'object') return [];
    const t = String(step.type || '');
    const md = step.metadata || {};
    const at = toMs(md.createdAt || md.startedAt || md.viewableAt || md.finishedGeneratingAt);
    const completedAt = toMs(md.completedAt || md.finishedGeneratingAt || md.viewableAt || md.createdAt);
    const dur = (at && completedAt && completedAt > at) ? (completedAt - at) : 0;

    if (t.endsWith('CHECKPOINT')) return [];
    if (t.endsWith('PLANNER_RESPONSE') && step.plannerResponse) return parsePlannerResponseV2(step, stepIndex, at, completedAt, dur);
    if (t.endsWith('VIEW_FILE') && step.viewFile) return parseViewFileV2(step, stepIndex, cascadeId, at, completedAt, dur);
    if (t.endsWith('MCP_TOOL') && step.mcpTool) return parseMcpToolV2(step, stepIndex, at, completedAt, dur);
    if (t.endsWith('RUN_COMMAND') && step.runCommand) return parseRunCommandV2(step, stepIndex, at, completedAt, dur);
    if (t.endsWith('CODE_ACTION') && step.codeAction) return parseCodeActionV2(step, stepIndex, at, completedAt, dur);
    if (t.endsWith('GENERIC') && step.generic) return parseGenericV2(step, stepIndex, cascadeId, at, completedAt, dur, ctx);
    if (t.endsWith('SEARCH_WEB') && step.searchWeb) return parseSearchWebV2(step, stepIndex, at, completedAt, dur);
    if (t.endsWith('LIST_RESOURCES') && step.listResources) return parseListResourcesV2(step, stepIndex, at, completedAt, dur);
    if (t.endsWith('INVOKE_SUBAGENT') && step.invokeSubagent) return parseInvokeSubagentV2(step, stepIndex, at, completedAt, dur, ctx);
    if (t.endsWith('ASK_QUESTION') && step.askQuestion) return parseAskQuestionV2(step, stepIndex, cascadeId, at, completedAt, ctx);
    if (t.endsWith('ERROR_MESSAGE') || step.errorMessage) return parseErrorMessageV2(step, stepIndex, at, completedAt);
    if (t.endsWith('SYSTEM_MESSAGE') && step.systemMessage) return parseSystemMessageV2(step, stepIndex, cascadeId, at, completedAt, ctx);

    const payloadKey = Object.keys(step).find(k => !['type', 'status', 'metadata', 'stepId', 'id'].includes(k));
    const pv = payloadKey ? step[payloadKey] : null;
    if (pv && typeof pv === 'object' && (pv.shortError || pv.fullError || pv.userErrorMessage || pv.error)) {
      return parseErrorMessageV2({ errorMessage: pv }, stepIndex, at, completedAt);
    }
    if (!pv) return [];
    return [{
      kind: 'step',
      item: makeStepItem({
        id: `s${stepIndex}:raw`, stepIndex, kind: 'tool', status: mapStepStatus(step),
        at, completedAt: completedAt || at, durationMs: dur,
        title: t.replace(/^CORTEX_STEP_TYPE_/, '') || '活动',
        output: textOf(pv, 3000),
      }),
    }];
  }

  function buildWorkGroupSummary(durationMs, thinkingMs, counts) {
    const parts = [];
    const dStr = fmtDurCn(durationMs);
    const tStr = fmtDurCn(thinkingMs);
    if (dStr) parts.push(`用时 ${dStr}`);
    if (tStr) parts.push(`思考 ${tStr}`);
    if (counts.explore) parts.push(`探索 ${counts.explore}`);
    if (counts.command) parts.push(`命令 ${counts.command}`);
    if (counts.edit) parts.push(`编辑 ${counts.edit}`);
    if (counts.mcp) parts.push(`MCP ${counts.mcp}`);
    if (counts.swarm) parts.push(`协同 ${counts.swarm}`);
    if (counts.other) parts.push(`工具 ${counts.other}`);
    return parts.join(' · ') || '执行过程';
  }

  function compactStepItem(s) {
    if (!s || typeof s !== 'object') return s;
    if (typeof s.output === 'string' && s.output.length > COMPACT_OUTPUT_MAX) {
      s.outputTotalChars = s.output.length;
      s.output = s.output.slice(0, COMPACT_OUTPUT_MAX);
      s.outputTruncated = true;
    }
    if (typeof s.diff === 'string' && s.diff.length > COMPACT_DIFF_MAX) {
      s.diffTotalChars = s.diff.length;
      s.diff = '';
      s.diffTruncated = true;
    }
    if (typeof s.command === 'string' && s.command.length > COMPACT_CMD_INPUT_MAX) {
      s.commandTotalChars = s.command.length;
      s.command = s.command.slice(0, COMPACT_CMD_INPUT_MAX);
      s.detailTruncated = true;
    }
    if (typeof s.input === 'string' && s.input.length > COMPACT_CMD_INPUT_MAX) {
      s.inputTotalChars = s.input.length;
      s.input = s.input.slice(0, COMPACT_CMD_INPUT_MAX);
      s.detailTruncated = true;
    }
    return s;
  }

  function compactFileChange(f) {
    if (!f || typeof f !== 'object') return f;
    if (typeof f.diff === 'string' && f.diff.length > COMPACT_FILE_DIFF_MAX && f.stepIndex != null) {
      return {
        ...f,
        diff: '',
        diffTruncated: true,
        diffTotalChars: f.diff.length,
      };
    }
    return f;
  }

  function groupTurnBlocksV2(rawEntries, isRunningTurn, activeBgStepSet = null, opts = {}) {
    const compact = Boolean(opts && opts.compact);
    const rawEditCollector = Array.isArray(opts && opts.rawEditCollector) ? opts.rawEditCollector : null;
    const blocks = [];
    let pending = [];
    const editEntries = [];

    const flush = () => {
      if (!pending.length) return;
      const counts = { thinking: 0, explore: 0, command: 0, edit: 0, mcp: 0, swarm: 0, other: 0 };
      let startedAt = null, completedAt = null, thinkingMs = 0, anyRunning = false;
      for (const s of pending) {
        if (!isRunningTurn && s.status === 'running' && !(activeBgStepSet && activeBgStepSet.has(s.stepIndex))) {
          s.status = (s.output || s.diff || s.diffTruncated || s.outputTruncated || s.exitCode != null) ? 'done' : 'canceled';
        }
        if (compact) compactStepItem(s);
        if (s.kind === 'thinking') { counts.thinking += 1; thinkingMs += (Number(s.durationMs) || 0); }
        else if (s.kind === 'explore') counts.explore += 1;
        else if (s.kind === 'command') counts.command += 1;
        else if (s.kind === 'edit') counts.edit += 1;
        else if (s.kind === 'mcp') counts.mcp += 1;
        else if (s.kind === 'swarm') counts.swarm += 1;
        else counts.other += 1;
        if (s.at && (startedAt == null || s.at < startedAt)) startedAt = s.at;
        const cAt = s.completedAt || s.at;
        if (cAt && (completedAt == null || cAt > completedAt)) completedAt = cAt;
        if (s.status === 'running') anyRunning = true;
      }
      const span = (startedAt && completedAt && completedAt > startedAt) ? (completedAt - startedAt) : 0;
      const durationMs = Math.max(span, thinkingMs);
      blocks.push({
        id: `wg-${pending[0].stepIndex}`,
        type: 'workGroup',
        startStep: pending[0].stepIndex,
        endStep: pending[pending.length - 1].stepIndex,
        startedAt,
        completedAt,
        durationMs,
        thinkingMs,
        running: anyRunning,
        summary: buildWorkGroupSummary(durationMs, thinkingMs, counts),
        counts,
        steps: pending,
      });
      pending = [];
    };

    const errNormKey = b => `${b.title || ''}|${b.message || ''}`.replace(/attempt\s+\d+/gi, 'attempt #').trim();

    for (const entry of rawEntries) {
      if (entry.kind === 'step') {
        pending.push(entry.item);
        if (entry.item.kind === 'edit' && entry.item.filePath) {
          editEntries.push({
            path: entry.item.filePath,
            kind: entry._isCreate ? 'add' : 'edit',
            additions: Number(entry.item.additions) || 0,
            deletions: Number(entry.item.deletions) || 0,
            diff: entry.item.diff || '',
            stepIndex: entry.item.stepIndex,
          });
        }
      } else if (entry.kind === 'block' && entry.block) {
        flush();
        const prev = blocks[blocks.length - 1];
        if (entry.block.type === 'error' && prev && prev.type === 'error' && errNormKey(prev) === errNormKey(entry.block)) {
          prev._repeat = (prev._repeat || 1) + 1;
          prev.at = entry.block.at || prev.at;
          if (entry.block.errorId) prev.errorId = entry.block.errorId;
          prev.message = String(prev.message || '').replace(/\n\n（连续重复 \d+ 次）$/, '') + `\n\n（连续重复 ${prev._repeat} 次）`;
          continue;
        }
        blocks.push(entry.block);
      }
    }
    flush();

    // 防止 workGroup 内转入后台异步运行的步骤（如 detached run_command）晚于后续块完成时，
    // 将本组 workGroup 的完成时钟与摘要耗时拉晚导致时间倒序；单步自身的 completedAt / durationMs 仍保留原值。
    let nextClock = null;
    for (let i = blocks.length - 1; i >= 0; i--) {
      const b = blocks[i];
      if (b.type === 'workGroup') {
        if (nextClock != null && b.completedAt != null && b.completedAt > nextClock) {
          const clampedEnd = (b.startedAt != null && nextClock < b.startedAt) ? b.startedAt : nextClock;
          b.completedAt = clampedEnd;
          const span = (b.startedAt && clampedEnd > b.startedAt) ? (clampedEnd - b.startedAt) : 0;
          b.durationMs = Math.max(span, b.thinkingMs || 0);
          b.summary = buildWorkGroupSummary(b.durationMs, b.thinkingMs || 0, b.counts);
        }
        const wgAnchor = b.startedAt || b.completedAt || null;
        if (wgAnchor != null && (nextClock == null || wgAnchor < nextClock)) nextClock = wgAnchor;
      } else {
        const blkAnchor = b.at || b.startedAt || b.completedAt || null;
        if (blkAnchor != null && (nextClock == null || blkAnchor < nextClock)) nextClock = blkAnchor;
      }
    }

    for (const b of blocks) if (b._repeat) delete b._repeat;
    if (isRunningTurn && blocks.length && blocks[blocks.length - 1].type === 'workGroup') {
      blocks[blocks.length - 1].running = true;
    }

    const rawFiles = aggregateFileChanges(editEntries);
    if (rawEditCollector && rawFiles.length) rawEditCollector.push(...rawFiles);
    const files = compact ? rawFiles.map(compactFileChange) : rawFiles;
    const fileChanges = files.length ? {
      fileCount: files.length,
      additions: files.reduce((a, f) => a + f.additions, 0),
      deletions: files.reduce((a, f) => a + f.deletions, 0),
      files,
    } : null;
    return { blocks, fileChanges };
  }

  function aggregateFileChanges(entries) {
    const map = new Map();
    for (const e of entries) {
      const key = String(e.path || '').replace(/\\/g, '/').toLowerCase();
      if (!key) continue;
      const prev = map.get(key);
      if (!prev) {
        map.set(key, { ...e });
      } else {
        prev.additions += Number(e.additions) || 0;
        prev.deletions += Number(e.deletions) || 0;
        if (e.diff) {
          prev.diff = e.diff;
          delete prev.diffTruncated;
          delete prev.diffTotalChars;
        } else if (e.diffTruncated) {
          prev.diff = '';
          prev.diffTruncated = true;
          if (e.diffTotalChars != null) prev.diffTotalChars = e.diffTotalChars;
        }
        prev.stepIndex = e.stepIndex;
      }
    }
    return [...map.values()];
  }

  function resolveProjectMeta(projects, projectId, cwd) {
    let proj = null;
    if (projectId && projectId !== 'outside-of-project') {
      proj = projects.find(p => p.id === projectId) || null;
    }
    if (!proj && cwd) {
      const p0 = String(cwd).replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
      const hits = projects.filter(p => p.folder && (p0 === p.folder.toLowerCase() || p0.startsWith(`${p.folder.toLowerCase()}/`)));
      hits.sort((a, b) => b.folder.length - a.folder.length);
      proj = hits[0] || null;
    }
    return {
      projectId: proj ? proj.id : (projectId || ''),
      projectName: proj ? proj.name : '',
    };
  }

  function hasMeaningfulSubTitle(title) {
    const s = String(title || '').trim();
    return Boolean(s) && s !== '未命名会话';
  }

  async function buildSubagentsV2(cfg, cascadeId, idx, spawnBySubId, opts = {}) {
    const skipSwarmSiblings = Boolean(opts && opts.skipSwarmSiblings);
    const swarmMembers = (!skipSwarmSiblings && typeof getSwarmMembers === 'function')
      ? getSwarmMembers(cascadeId)
      : null;
    const byId = new Map();
    for (const t of idx) {
      if (t.id === cascadeId) continue;
      if (t.parentId === cascadeId || t.rootId === cascadeId) {
        byId.set(t.id, t);
      }
    }
    for (const subId of spawnBySubId.keys()) {
      if (subId === cascadeId) continue;
      if (!byId.has(subId)) {
        const hit = idx.find(t => t.id === subId);
        byId.set(subId, hit || { id: subId, title: '', running: false, stepCount: 0, createdAt: null, updatedAt: null, statusRaw: '', agentName: '' });
      }
    }
    if (swarmMembers && swarmMembers.size) {
      for (const [subId, sm] of swarmMembers.entries()) {
        if (!subId || subId === cascadeId) continue;
        if (!byId.has(subId)) {
          const hit = idx.find(t => t.id === subId);
          byId.set(subId, hit || {
            id: subId,
            title: (sm && sm.name) || '',
            running: Boolean(sm && !sm.killed && sm.status === 'working'),
            stepCount: 0,
            createdAt: null,
            updatedAt: null,
            statusRaw: '',
            agentName: (sm && sm.name) || '',
          });
        }
      }
    }
    const list = [...byId.values()];
    // 对既无 role 又无有效 title 的已完成历史子代理，最多仅对最近 15 个按需补拉元数据，防止唤醒大量旧轨迹
    const doneLazyCandidates = [];
    for (const kid of list) {
      if (kid.running) continue;
      const sp = spawnBySubId.get(kid.id) || null;
      const sm = swarmMembers ? (swarmMembers.get(kid.id) || null) : null;
      const hasRole = Boolean((sm && sm.name) || (sp && sp.role) || kid.agentName);
      if (hasRole || hasMeaningfulSubTitle(kid.title)) continue;
      const ts = Math.max(toMs(kid.updatedAt) || 0, toMs(kid.createdAt) || 0);
      const stepRank = (sp && Number.isFinite(sp.stepIndex)) ? sp.stepIndex : -1;
      doneLazyCandidates.push({ id: kid.id, ts, stepRank, rawTs: String(kid.updatedAt || kid.createdAt || '') });
    }
    doneLazyCandidates.sort((a, b) => (b.ts - a.ts) || (b.stepRank - a.stepRank) || b.rawTs.localeCompare(a.rawTs));
    const allowedDoneMetaIds = new Set(doneLazyCandidates.slice(0, SUBAGENT_DONE_LAZY_META_LIMIT).map(x => x.id));

    const out = await Promise.all(list.map(async kid => {
      const sp = spawnBySubId.get(kid.id) || null;
      const sm = swarmMembers ? (swarmMembers.get(kid.id) || null) : null;
      let role = (sm && sm.name) || (sp && sp.role) || kid.agentName || '';
      let typeName = (sp && sp.typeName) || (sm ? 'swarm' : '');
      if (!role) {
        const isRunning = Boolean(kid.running);
        let cm = null;
        if (isRunning) {
          cm = await getCachedChildMeta(cfg, kid.id, true);
        } else if (allowedDoneMetaIds.has(kid.id)) {
          cm = await getCachedChildMeta(cfg, kid.id, false);
        } else {
          cm = readCachedChildMetaOnly(kid.id, false);
        }
        if (cm) {
          if (!role && cm.role) role = cm.role;
          if (!typeName && cm.typeName) typeName = cm.typeName;
        }
      }
      const status = (sm && sm.killed && !kid.running)
        ? 'done'
        : (kid.running ? 'running' : (/ERROR|FAIL/i.test(String(kid.statusRaw || '')) ? 'error' : 'done'));
      const item = {
        id: kid.id,
        role: role || (hasMeaningfulSubTitle(kid.title) ? shortTitle(kid.title) : '') || 'subagent',
        typeName: typeName || (sm ? 'swarm' : 'subagent'),
        status,
        stepCount: Number(kid.stepCount) || 0,
        startedAt: kid.createdAt || null,
        updatedAt: kid.updatedAt || null,
        spawnStepIndex: sp ? sp.stepIndex : null,
      };
      if (sm) {
        item.model = sm.model || '';
        item.killed = Boolean(sm.killed);
        item.swarmStatus = sm.status || '';
        item.activity = sm.activity || '';
      }
      return item;
    }));
    out.sort((a, b) => {
      if (a.spawnStepIndex != null && b.spawnStepIndex != null) return a.spawnStepIndex - b.spawnStepIndex;
      return String(a.startedAt || a.updatedAt || '').localeCompare(String(b.startedAt || b.updatedAt || ''));
    });
    return out;
  }

  async function buildSideQuestionsV2(cfg, cascadeId, idx) {
    if (typeof resolveSideQuestionMeta !== 'function') return [];
    const cands = (idx || []).filter(t => t && t.isSideQuestion && t.id !== cascadeId && !goneHas(t.id));
    if (!cands.length) return [];
    const resolved = await Promise.all(cands.map(async t => {
      const meta = await resolveSideQuestionMeta(cfg, t.id).catch(() => null);
      if (!meta || meta.parentId !== cascadeId) return null;
      const total = Number(t.stepCount) || 0;
      const forkStepIndex = meta.forkStepIndex != null ? Number(meta.forkStepIndex) : null;
      const sideStepCount = (forkStepIndex != null && total > forkStepIndex) ? (total - forkStepIndex - 1) : total;
      const status = t.running ? 'running' : (/ERROR|FAIL/i.test(String(t.statusRaw || '')) ? 'error' : 'done');
      const title = meta.title || (hasMeaningfulSubTitle(t.title) ? shortTitle(t.title) : '侧问 (/btw)');
      return {
        id: t.id,
        parentId: cascadeId,
        title,
        status,
        running: Boolean(t.running),
        forkStepIndex,
        sideStepCount,
        stepCount: total,
        createdAt: t.createdAt || null,
        updatedAt: t.updatedAt || null,
      };
    }));
    const list = resolved.filter(Boolean);
    list.sort((a, b) => {
      if (a.running !== b.running) return a.running ? -1 : 1;
      const tb = String(b.updatedAt || b.createdAt || '');
      const ta = String(a.updatedAt || a.createdAt || '');
      return tb.localeCompare(ta);
    });
    return list;
  }

  function parseToolArgsOfStep(step) {
    const gArgs = (step && step.generic && step.generic.args && typeof step.generic.args === 'object') ? step.generic.args : {};
    if (Object.keys(gArgs).length) return gArgs;
    const raw = step && step.metadata && step.metadata.toolCall && step.metadata.toolCall.argumentsJson;
    if (typeof raw === 'string' && raw.trim()) {
      try { const p = JSON.parse(raw); if (p && typeof p === 'object') return p; } catch {}
    }
    return {};
  }

  function buildBgTaskEntry({ id, stepIndex, toolName, toolSummary, descRaw, titleRaw, startRaw, isDaemon, args, step }) {
    const cronMatch = /^Cron:\s*([^,\n]+)/i.exec(String(descRaw || ''));
    const cronExpr = String(args.CronExpression || args.cronExpression || (cronMatch ? cronMatch[1] : '') || '').trim();
    const tn = String(toolName || 'schedule');
    const isCron = (tn === 'schedule' && (Boolean(cronExpr) || Boolean(isDaemon) || /\bcron\b/i.test(`${toolSummary} ${descRaw}`)));
    const durationSec = isCron
      ? 0
      : (Math.round(Number(args.DurationSeconds || args.durationSeconds || 0))
        || parseDurationSecondsFromHint(titleRaw)
        || parseDurationSecondsFromHint(toolSummary)
        || parseDurationSecondsFromHint(descRaw));
    const kind = isCron ? 'cron' : ((tn === 'schedule' || durationSec > 0 || /\btimer\b/i.test(`${titleRaw} ${toolSummary}`)) ? 'timer' : 'command');
    const md = (step && step.metadata) || {};
    const startedAt = toMs(startRaw || (step && step.taskDetails && step.taskDetails.movedToBackgroundAt) || md.startedAt || md.createdAt) || null;
    const expiresAt = (kind === 'timer' && startedAt && durationSec > 0) ? (startedAt + durationSec * 1000) : null;
    const title = String(titleRaw || toolSummary || (kind === 'timer' && durationSec > 0 ? `${fmtDurBrief(durationSec)} timer` : '') || (cronExpr ? `cron (${cronExpr})` : '') || tn).trim();
    const cmdLine = step && step.runCommand && (step.runCommand.commandLine || step.runCommand.proposedCommandLine);
    const description = String(args.Prompt || args.prompt || cmdLine || descRaw || '').trim().slice(0, 600);
    return {
      id: String(id || `task-${stepIndex != null ? stepIndex : 'bg'}`),
      stepIndex: Number.isInteger(stepIndex) ? stepIndex : null,
      toolName: tn,
      kind,
      title: title || '后台任务',
      description,
      startedAt,
      durationSeconds: durationSec > 0 ? durationSec : null,
      expiresAt,
      cronExpression: cronExpr || null,
      isDaemon: Boolean(isDaemon),
    };
  }

  function buildBackgroundTasksV2(cascadeId, steps, loadedFrom, lastTurnStartIdx, bgRes) {
    const stepByAbs = new Map();
    for (let i = 0; i < (steps || []).length; i++) {
      if (steps[i]) stepByAbs.set(loadedFrom + i, steps[i]);
    }
    const items = [];
    if (bgRes && bgRes.ok) {
      for (const row of Array.isArray(bgRes.tasks) ? bgRes.tasks : []) {
        if (!row || row.conversationId !== cascadeId || !row.task) continue;
        const tk = row.task;
        const stepIdx = (tk.stepIndex != null && Number.isFinite(Number(tk.stepIndex))) ? Number(tk.stepIndex) : null;
        const step = stepIdx != null ? (stepByAbs.get(stepIdx) || null) : null;
        const td = (step && step.taskDetails && typeof step.taskDetails === 'object') ? step.taskDetails : null;
        items.push(buildBgTaskEntry({
          id: tk.taskId,
          stepIndex: stepIdx,
          toolName: tk.toolName || (step && step.metadata && step.metadata.toolCall && step.metadata.toolCall.name),
          toolSummary: tk.toolSummary || '',
          descRaw: tk.description || (td && td.description) || '',
          titleRaw: (td && td.title) || tk.toolSummary || '',
          startRaw: tk.startTime,
          isDaemon: Boolean(tk.isDaemon),
          args: parseToolArgsOfStep(step),
          step,
        }));
      }
    } else {
      const nowMs = Date.now();
      for (let i = Math.max(0, lastTurnStartIdx); i < (steps || []).length; i++) {
        const step = steps[i];
        if (!step || mapStepStatus(step) !== 'running' || !isBackgroundTaskStep(step)) continue;
        const stepIdx = loadedFrom + i;
        const td = (step.taskDetails && typeof step.taskDetails === 'object') ? step.taskDetails : null;
        const tn = (step.metadata && step.metadata.toolCall && step.metadata.toolCall.name) || 'schedule';
        const entry = buildBgTaskEntry({
          id: (td && td.id) || `${cascadeId}/task-${stepIdx}`,
          stepIndex: stepIdx,
          toolName: tn,
          toolSummary: (td && td.title) || '',
          descRaw: (td && td.description) || '',
          titleRaw: (td && td.title) || '',
          startRaw: td && td.movedToBackgroundAt,
          isDaemon: false,
          args: parseToolArgsOfStep(step),
          step,
        });
        if (entry.kind === 'timer' && entry.expiresAt && entry.expiresAt + 15000 < nowMs) continue;
        items.push(entry);
      }
    }
    const rankOf = b => (!b.isDaemon && b.kind === 'timer' ? 0 : (!b.isDaemon && b.kind === 'command' ? 1 : 2));
    items.sort((a, b) => {
      const dr = rankOf(a) - rankOf(b);
      if (dr !== 0) return dr;
      return (a.expiresAt || a.startedAt || 0) - (b.expiresAt || b.startedAt || 0);
    });
    return items;
  }

  function getThreadV2(cfg, cascadeId, opts = {}) {
    const isSubDetail = Boolean(opts && opts.isSubagentDetail);
    const isSideDetail = Boolean(opts && opts.isSideQuestionDetail);
    const skipSideQuestions = Boolean(isSideDetail || isSubDetail || (opts && opts.skipSideQuestions));
    const skipSwarmSiblings = Boolean(isSubDetail || isSideDetail || (opts && opts.skipSwarmSiblings));
    const compact = !opts || opts.compact !== false;
    const hasFrom = opts && opts.fromStep != null && opts.fromStep !== '' && Number.isFinite(Number(opts.fromStep));
    const hasBefore = opts && opts.beforeStep != null && opts.beforeStep !== '' && Number.isFinite(Number(opts.beforeStep));
    const fromNorm = hasFrom ? Math.max(0, Math.floor(Number(opts.fromStep))) : '';
    const beforeNorm = hasBefore ? Math.max(0, Math.floor(Number(opts.beforeStep))) : '';
    const rawTail = Number(opts && opts.tailSteps);
    const tailNorm = (Number.isFinite(rawTail) && rawTail > 0)
      ? Math.max(20, Math.min(Math.floor(rawTail), 6000))
      : 600;
    const rawMax = Number(opts && opts.maxSteps);
    const maxNorm = (Number.isFinite(rawMax) && rawMax > 0) ? Math.max(20, Math.min(Math.floor(rawMax), 6000)) : '';
    const threadKey = [
      cascadeId, opts && opts.full ? 'full' : '', fromNorm, beforeNorm, tailNorm, maxNorm,
      compact ? 1 : 0, isSubDetail ? 1 : 0, isSideDetail ? 1 : 0,
      skipSideQuestions ? 1 : 0, skipSwarmSiblings ? 1 : 0,
    ].join('|');
    if (INFLIGHT_THREAD.has(threadKey)) return INFLIGHT_THREAD.get(threadKey);

    const p = getThreadV2Impl(cfg, cascadeId, opts, {
      isSubDetail, isSideDetail, skipSideQuestions, skipSwarmSiblings, compact,
    }).finally(() => {
      if (INFLIGHT_THREAD.get(threadKey) === p) INFLIGHT_THREAD.delete(threadKey);
    });
    INFLIGHT_THREAD.set(threadKey, p);
    return p;
  }

  async function getThreadV2Impl(cfg, cascadeId, opts, flags) {
    const { isSubDetail, isSideDetail, skipSideQuestions, skipSwarmSiblings, compact } = flags;
    try { await modelTable(cfg); } catch { /* 退回静态表 */ }
    const idx = Array.isArray(opts && opts.preloadedIdx)
      ? opts.preloadedIdx
      : await sessionIndex(cfg).catch(() => []);
    const self = idx.find(t => t.id === cascadeId) || null;
    const { entry, steps, range } = await ensureStepsSlice(cfg, cascadeId, self, opts);
    const modelInfo = await resolveModelAndConfig(cfg, cascadeId, entry, self, { isSubagentDetail: isSubDetail });

    const ctx = {
      currentFocus: '',
      latestPlan: null,
      pendingInteractions: [],
      activeAutoSkippedAskBlock: null,
      spawnBySubId: new Map(),
      isSideQuestionDetail: isSideDetail,
    };

    const rawTurns = [];
    let cur = null;
    const ensureTurn = stepIndex => {
      if (!cur) {
        cur = { firstStepIndex: stepIndex, lastStepIndex: stepIndex, user: null, entries: [] };
        rawTurns.push(cur);
      }
      cur.lastStepIndex = stepIndex;
      return cur;
    };

    let lastTurnStartIdx = 0;
    for (let i = 0; i < steps.length; i++) {
      const step = steps[i];
      const stepIndex = range.loadedFrom + i;
      if (!step) continue;
      const t = String(step.type || '');
      if (t.endsWith('USER_INPUT') && step.userInput) {
        const at = toMs((step.metadata || {}).createdAt);
        const userObj = parseUserInputV2(step, stepIndex, cascadeId, at);
        if (userObj) {
          ctx.currentFocus = '';
          clearReplyAskInteractions(ctx);
          lastTurnStartIdx = i;
          cur = { firstStepIndex: stepIndex, lastStepIndex: stepIndex, user: userObj, entries: [] };
          rawTurns.push(cur);
        }
        continue;
      }
      const parsed = parseStepV2(step, stepIndex, cascadeId, ctx);
      if (!parsed.length) continue;
      const turn = ensureTurn(stepIndex);
      for (const p of parsed) turn.entries.push(p);
    }

    const subagents = await buildSubagentsV2(cfg, cascadeId, idx, ctx.spawnBySubId, { skipSwarmSiblings });
    const runningSubs = subagents.filter(s => s.status === 'running').length;
    const bgRes = isSideDetail
      ? { ok: true, tasks: [] }
      : ((opts && opts.preloadedBgTasks)
        || (typeof listBackgroundTasks === 'function'
          ? await listBackgroundTasks(cfg).catch(() => ({ ok: false, tasks: [] }))
          : { ok: false, tasks: [] }));
    const backgroundTasks = isSideDetail
      ? []
      : buildBackgroundTasksV2(cascadeId, steps, range.loadedFrom, lastTurnStartIdx, bgRes);
    const activeBgStepSet = new Set(backgroundTasks.map(b => b.stepIndex).filter(Number.isInteger));
    let lastStep = null;
    for (let i = steps.length - 1; i >= 0; i--) {
      const s = steps[i];
      if (s && !String(s.type || '').endsWith('CHECKPOINT')) { lastStep = s; break; }
    }
    const tailActuallyRunning = Boolean(lastStep && mapStepStatus(lastStep) === 'running')
      || (!self && steps.slice(-3).some(s => mapStepStatus(s) === 'running'));
    const mainRunning = Boolean((self && self.running) || tailActuallyRunning);
    const runningNow = mainRunning || runningSubs > 0;
    let runningStepCount = 0;
    if (mainRunning) {
      for (let i = lastTurnStartIdx; i < steps.length; i++) {
        if (isActiveTaskStep(steps[i])) runningStepCount += 1;
      }
    }
    const allEditCollector = [];
    const turns = rawTurns.map((rt, ti) => {
      const isLast = ti === rawTurns.length - 1;
      const isRunningTurn = mainRunning && isLast;
      const { blocks, fileChanges } = groupTurnBlocksV2(rt.entries, isRunningTurn, activeBgStepSet, {
        compact,
        rawEditCollector: allEditCollector,
      });
      let startedAt = (rt.user && rt.user.at) || null;
      let completedAt = (rt.user && rt.user.at) || null;
      for (const b of blocks) {
        const bStart = b.startedAt || b.at;
        const bEnd = b.completedAt || b.at;
        if (bStart && (startedAt == null || bStart < startedAt)) startedAt = bStart;
        if (bEnd && (completedAt == null || bEnd > completedAt)) completedAt = bEnd;
      }
      const lastBlk = blocks[blocks.length - 1];
      const turnStatus = isRunningTurn ? 'running' : (lastBlk && lastBlk.type === 'error' ? 'error' : 'completed');
      const finalCompleted = turnStatus === 'running' ? null : completedAt;
      const durationMs = (startedAt && finalCompleted && finalCompleted > startedAt)
        ? (finalCompleted - startedAt)
        : (turnStatus === 'running' && startedAt ? Math.max(0, Date.now() - startedAt) : 0);
      return {
        id: `turn-${rt.firstStepIndex}`,
        index: ti,
        firstStepIndex: rt.firstStepIndex,
        lastStepIndex: rt.lastStepIndex,
        status: turnStatus,
        startedAt,
        completedAt: finalCompleted,
        durationMs,
        user: rt.user,
        blocks,
        fileChanges,
      };
    });

    // 多回合场景：若上一已完成回合末尾的后台命令晚于下一回合起点结束，钳制其 completedAt 与末尾 workGroup，防止跨回合时钟倒序。
    let nextTurnStart = null;
    for (let i = turns.length - 1; i >= 0; i--) {
      const t = turns[i];
      if (t.status !== 'running' && nextTurnStart != null && t.completedAt != null && t.completedAt > nextTurnStart) {
        const clampedTurnEnd = (t.startedAt != null && nextTurnStart < t.startedAt) ? t.startedAt : nextTurnStart;
        t.completedAt = clampedTurnEnd;
        const blks = Array.isArray(t.blocks) ? t.blocks : [];
        for (let j = blks.length - 1; j >= 0; j--) {
          const b = blks[j];
          if (b.type === 'workGroup' && b.completedAt != null && b.completedAt > clampedTurnEnd) {
            const clampedWgEnd = (b.startedAt != null && clampedTurnEnd < b.startedAt) ? b.startedAt : clampedTurnEnd;
            b.completedAt = clampedWgEnd;
            const span = (b.startedAt && clampedWgEnd > b.startedAt) ? (clampedWgEnd - b.startedAt) : 0;
            b.durationMs = Math.max(span, b.thinkingMs || 0);
            b.summary = buildWorkGroupSummary(b.durationMs, b.thinkingMs || 0, b.counts);
          }
        }
        t.durationMs = (t.startedAt && clampedTurnEnd > t.startedAt) ? (clampedTurnEnd - t.startedAt) : 0;
      }
      if (t.startedAt != null && (nextTurnStart == null || t.startedAt < nextTurnStart)) {
        nextTurnStart = t.startedAt;
      }
    }

    const projects = readProjects().filter(p => p.id !== 'default-cli-project' && !p.isSidecar);
    const cwd = (self && self.cwd) || '';
    const pm = resolveProjectMeta(projects, (self && self.projectId) || '', cwd);
    const firstUser = turns.find(t => t.user && t.user.text);
    const title = isSideDetail
      ? ((opts && opts.sideQuestionTitle) || (firstUser ? shortTitle(firstUser.user.text) : '') || (self && hasMeaningfulSubTitle(self.title) ? self.title : '侧问 (/btw)'))
      : ((self && self.title) || (firstUser ? shortTitle(firstUser.user.text) : '未命名会话'));
    const activeTaskCount = runningStepCount + runningSubs;
    const currentFocus = runningNow
      ? (ctx.currentFocus || (runningSubs > 0 && !mainRunning ? `正在等待 ${runningSubs} 个子代理完成…` : ''))
      : '';
    const sideQuestions = skipSideQuestions ? [] : await buildSideQuestionsV2(cfg, cascadeId, idx);
    const swarmSummary = (!skipSideQuestions && typeof getSwarmSummary === 'function')
      ? (getSwarmSummary(cascadeId) || null)
      : null;
    const rawAllFiles = aggregateFileChanges(allEditCollector);
    const allFileChanges = compact ? rawAllFiles.map(compactFileChange) : rawAllFiles;

    const outThread = {
      id: cascadeId,
      title,
      pinned: Boolean(self && self.pinned),
      cwd,
      projectId: pm.projectId,
      projectName: pm.projectName,
      status: runningNow ? 'running' : 'idle',
      running: runningNow,
      model: modelInfo.model,
      modelDisplay: modelInfo.modelDisplay,
      effort: modelInfo.effort,
      permissionMode: modelInfo.permissionMode,
      currentFocus,
      activeTaskCount,
      runningSubagentCount: runningSubs,
      backgroundTasks,
      latestPlan: ctx.latestPlan,
      swarm: swarmSummary,
      range,
      subagents,
      sideQuestions,
      pendingInteractions: ctx.pendingInteractions,
      turns,
      allFileChanges,
    };
    if (isSubDetail) {
      outThread.isSubagentDetail = true;
    }
    if (isSideDetail) {
      outThread.isSideQuestion = true;
      outThread.parentId = (opts && opts.parentId) || '';
      outThread.forkStepIndex = (opts && opts.forkStepIndex != null) ? opts.forkStepIndex : null;
    }
    return outThread;
  }

  async function getSubagentThreadV2(cfg, subId, opts = {}) {
    const rawTail = Number(opts && opts.tailSteps);
    const tailSteps = Math.max(20, Math.min((Number.isFinite(rawTail) && rawTail > 0 ? Math.floor(rawTail) : 200), 1200));
    const beforeStep = (opts && opts.beforeStep != null && opts.beforeStep !== '' && Number.isFinite(Number(opts.beforeStep)))
      ? Number(opts.beforeStep)
      : null;
    const fromStep = (opts && opts.fromStep != null && opts.fromStep !== '' && Number.isFinite(Number(opts.fromStep)))
      ? Number(opts.fromStep)
      : null;
    return getThreadV2(cfg, subId, {
      ...opts,
      full: false,
      tailSteps,
      beforeStep,
      fromStep,
      isSubagentDetail: true,
      skipSideQuestions: true,
      skipSwarmSiblings: true,
      compact: !opts || opts.compact !== false,
    });
  }

  async function getSideQuestionThreadV2(cfg, sideId, opts = {}) {
    const meta = (typeof resolveSideQuestionMeta === 'function')
      ? await resolveSideQuestionMeta(cfg, sideId).catch(() => null)
      : null;
    const compact = !opts || opts.compact !== false;
    if (meta && meta.forkStepIndex != null) {
      return getThreadV2(cfg, sideId, {
        fromStep: meta.forkStepIndex + 1,
        tailSteps: 600,
        isSideQuestionDetail: true,
        skipSideQuestions: true,
        skipSwarmSiblings: true,
        compact,
        parentId: meta.parentId || '',
        forkStepIndex: meta.forkStepIndex,
        sideQuestionTitle: meta.title || '',
      });
    }
    return getThreadV2(cfg, sideId, {
      tailSteps: 200,
      isSideQuestionDetail: true,
      skipSideQuestions: true,
      skipSwarmSiblings: true,
      compact,
      parentId: (meta && meta.parentId) || '',
      sideQuestionTitle: (meta && meta.title) || '',
    });
  }

  function readRawStepFromCache(cascadeId, stepIndex) {
    const cached = V2_STEP_CACHE.get(cascadeId);
    if (!cached || !Array.isArray(cached.steps)) return null;
    if (stepIndex < cached.loadedFrom || stepIndex >= cached.loadedFrom + cached.steps.length) return null;
    return cached.steps[stepIndex - cached.loadedFrom] || null;
  }

  function formatStepDetailV2(rawStep, stepIndex, cascadeId) {
    const t = String((rawStep && rawStep.type) || '');
    if (t.endsWith('USER_INPUT') && rawStep.userInput) {
      const at = toMs((rawStep.metadata || {}).createdAt);
      const u = parseUserInputV2(rawStep, stepIndex, cascadeId, at);
      return {
        stepIndex, kind: 'user', title: '用户输入', subtitle: '', filePath: null,
        added: 0, removed: 0, additions: 0, deletions: 0,
        output: (u && u.text) || '', diff: '', command: '', input: (u && u.contextText) || '', thinking: '',
      };
    }
    const tmpCtx = {
      currentFocus: '', latestPlan: null, pendingInteractions: [],
      spawnBySubId: new Map(), isSideQuestionDetail: false,
    };
    const parsed = parseStepV2(rawStep, stepIndex, cascadeId, tmpCtx);
    const stepEntry = parsed.find(p => p && p.kind === 'step' && p.item);
    if (stepEntry) {
      const it = stepEntry.item;
      const isThinking = it.kind === 'thinking';
      const added = Number(it.additions) || 0;
      const removed = Number(it.deletions) || 0;
      const thinking = isThinking
        ? (it.output || '')
        : ((rawStep.plannerResponse && rawStep.plannerResponse.thinking) ? textOf(rawStep.plannerResponse.thinking, 16000) : '');
      return {
        stepIndex, kind: it.kind || 'tool', title: it.title || '', subtitle: it.subtitle || '',
        filePath: it.filePath || null, lineRange: it.lineRange || null, ext: it.ext || null,
        added, removed, additions: added, deletions: removed,
        output: it.output || '', diff: it.diff || '', command: it.command || '',
        cwd: it.cwd || '', exitCode: it.exitCode != null ? it.exitCode : null,
        input: it.input || '', thinking,
      };
    }
    const blockEntry = parsed.find(p => p && p.kind === 'block' && p.block);
    if (blockEntry) {
      const b = blockEntry.block;
      return {
        stepIndex, kind: b.type || 'block', title: b.title || b.label || '', subtitle: '',
        filePath: b.filePath || null, added: 0, removed: 0, additions: 0, deletions: 0,
        output: b.markdown || b.detail || b.message || '', diff: '', command: '', input: '', thinking: '',
      };
    }
    return null;
  }

  async function getStepDetailV2(cfg, cascadeId, stepIndex) {
    if (!cascadeId || typeof cascadeId !== 'string') {
      const err = new Error('缺少有效的 cascadeId');
      err.code = 'INVALID_ARG'; err.httpStatus = 400; throw err;
    }
    const numIdx = (typeof stepIndex === 'string' && stepIndex.trim() !== '') ? Number(stepIndex) : stepIndex;
    if (typeof numIdx !== 'number' || !Number.isInteger(numIdx) || numIdx < 0) {
      const err = new Error('stepIndex 必须为非负整数');
      err.code = 'INVALID_ARG'; err.httpStatus = 400; throw err;
    }
    const key = `${cascadeId}|${numIdx}`;
    if (INFLIGHT_STEP_DETAIL.has(key)) return INFLIGHT_STEP_DETAIL.get(key);
    const p = (async () => {
      let rawStep = readRawStepFromCache(cascadeId, numIdx);
      if (!rawStep) rawStep = await fetchSingleStep(cfg, cascadeId, numIdx);
      if (!rawStep) {
        const err = new Error(`未找到步骤 #${numIdx}`);
        err.code = 'NOT_FOUND'; err.httpStatus = 404; throw err;
      }
      const detail = formatStepDetailV2(rawStep, numIdx, cascadeId);
      if (!detail) {
        const err = new Error(`步骤 #${numIdx} 无可展开详情`);
        err.code = 'NOT_FOUND'; err.httpStatus = 404; throw err;
      }
      return detail;
    })().finally(() => {
      if (INFLIGHT_STEP_DETAIL.get(key) === p) INFLIGHT_STEP_DETAIL.delete(key);
    });
    INFLIGHT_STEP_DETAIL.set(key, p);
    return p;
  }

  async function listThreadsV2(cfg, opts = {}) {
    const q = String((opts && opts.q) || '').trim().toLowerCase();
    const limit = Number(opts && opts.limit) || 100;
    const includeArchived = Boolean(opts && opts.includeArchived);
    const [all, bgRes] = await Promise.all([
      sessionIndex(cfg),
      typeof listBackgroundTasks === 'function'
        ? listBackgroundTasks(cfg).catch(() => ({ ok: false, tasks: [] }))
        : Promise.resolve({ ok: false, tasks: [] }),
    ]);
    const projectsRaw = readProjects().filter(p => p.id !== 'default-cli-project' && !p.isSidecar);
    const subCounts = new Map();
    const runningSubCounts = new Map();
    const bgMap = new Map();
    for (const row of Array.isArray(bgRes && bgRes.tasks) ? bgRes.tasks : []) {
      const cid = row && row.conversationId;
      const tk = row && row.task;
      if (!cid || !tk || tk.isDaemon) continue;
      const entry = buildBgTaskEntry({
        id: tk.taskId,
        stepIndex: tk.stepIndex,
        toolName: tk.toolName,
        toolSummary: tk.toolSummary || '',
        descRaw: tk.description || '',
        titleRaw: tk.toolSummary || '',
        startRaw: tk.startTime,
        isDaemon: Boolean(tk.isDaemon),
        args: {},
        step: null,
      });
      let agg = bgMap.get(cid);
      if (!agg) {
        agg = { count: 0, commandCount: 0, timerCount: 0, kind: '', title: '' };
        bgMap.set(cid, agg);
      }
      agg.count += 1;
      if (entry.kind === 'command') {
        agg.commandCount += 1;
        if (agg.kind !== 'command') {
          agg.kind = 'command';
          agg.title = entry.title || '';
        }
      } else {
        agg.timerCount += 1;
        if (!agg.kind) {
          agg.kind = entry.kind || 'timer';
          agg.title = entry.title || '';
        }
      }
    }
    for (const t of all) {
      if (!t.isSub) continue;
      const p = t.parentId || t.rootId;
      if (p && p !== t.id) {
        subCounts.set(p, (subCounts.get(p) || 0) + 1);
        if (t.running) runningSubCounts.set(p, (runningSubCounts.get(p) || 0) + 1);
      }
    }
    let threads = all.filter(t => !t.isSub && !t.isSideQuestion && !goneHas(t.id) && (includeArchived || !t.archived)).map(t => {
      const pm = resolveProjectMeta(projectsRaw, t.projectId, t.cwd);
      const runningSubCount = runningSubCounts.get(t.id) || 0;
      const sw = typeof getSwarmSummary === 'function' ? getSwarmSummary(t.id) : null;
      const bgInfo = bgMap.get(t.id) || null;
      return {
        id: t.id,
        title: t.title,
        pinned: Boolean(t.pinned),
        archived: Boolean(t.archived),
        cwd: t.cwd || '',
        projectId: pm.projectId,
        projectName: pm.projectName,
        updatedAt: t.updatedAt || null,
        createdAt: t.createdAt || null,
        running: Boolean(t.running || runningSubCount > 0),
        stepCount: Number(t.stepCount) || 0,
        subagentCount: subCounts.get(t.id) || 0,
        runningSubagentCount: runningSubCount,
        backgroundTaskCount: bgInfo ? bgInfo.count : 0,
        backgroundCommandCount: bgInfo ? bgInfo.commandCount : 0,
        backgroundTimerCount: bgInfo ? bgInfo.timerCount : 0,
        backgroundTaskKind: bgInfo ? bgInfo.kind : '',
        backgroundTaskTitle: bgInfo ? bgInfo.title : '',
        hasSwarm: Boolean(sw && sw.exists),
        swarmActiveCount: (sw && sw.activeCount) || 0,
      };
    });
    if (q) {
      threads = threads.filter(t =>
        String(t.title || '').toLowerCase().includes(q)
        || String(t.cwd || '').toLowerCase().includes(q)
        || String(t.projectName || '').toLowerCase().includes(q)
        || String(t.id || '').toLowerCase().includes(q));
    }
    threads.sort((a, b) => String(b.updatedAt || '').localeCompare(String(a.updatedAt || '')));
    if (limit > 0) threads = threads.slice(0, limit);
    const projects = projectsRaw.map(p => ({
      id: p.id, name: p.name, cwd: p.folder || '', rootPaths: p.rootPaths || [],
    }));
    return { status: 'ok', projects, threads };
  }

  function v2Fingerprint(t) {
    if (!t) return '';
    const lastTurn = t.turns && t.turns[t.turns.length - 1];
    const lastBlk = lastTurn && lastTurn.blocks && lastTurn.blocks[lastTurn.blocks.length - 1];
    const lastStep = lastBlk && Array.isArray(lastBlk.steps) && lastBlk.steps.length
      ? lastBlk.steps[lastBlk.steps.length - 1]
      : null;
    const stepTail = lastStep
      ? `:${lastStep.id}:${lastStep.status}:${lastStep.outputTotalChars || (lastStep.output || '').length}:${lastStep.diffTotalChars || (lastStep.diff || '').length}`
      : '';
    const blkTail = lastBlk
      ? `${lastBlk.id}:${lastBlk.type}:${lastBlk.running ? 1 : 0}:${(lastBlk.markdown || lastBlk.message || lastBlk.detail || '').length}:${(lastBlk.steps || []).length}:${lastBlk.done || 0}/${lastBlk.total || 0}${stepTail}`
      : '';
    const subs = (t.subagents || []).map(s => `${s.id}:${s.status}:${s.stepCount}`).join(',');
    const sqs = (t.sideQuestions || []).map(x => `${x.id}:${x.status}:${x.stepCount}:${x.title || ''}`).join(',');
    const bgs = (t.backgroundTasks || []).map(b => `${b.id}:${b.expiresAt || b.startedAt || ''}`).join(',');
    const pi = (t.pendingInteractions || []).map(x => `${x.id}:${x.mode || 'native'}`).join(',');
    const plan = t.latestPlan ? `${t.latestPlan.stepIndex}:${t.latestPlan.done}/${t.latestPlan.total}` : '';
    const sw = t.swarm ? `${t.swarm.id}:${t.swarm.head}:${t.swarm.activeCount}:${t.swarm.memberCount}` : '';
    return [
      t.status, t.running ? 1 : 0, t.model || '', t.effort || '', t.permissionMode || '',
      t.currentFocus || '', t.activeTaskCount || 0,
      t.range ? `${t.range.loadedFrom}-${t.range.loadedTo}/${t.range.totalSteps}` : '',
      (t.turns || []).length, lastTurn ? lastTurn.blocks.length : 0, blkTail,
      (t.allFileChanges || []).length, subs, sqs, bgs, pi, plan, sw,
    ].join('|');
  }

  return {
    listThreadsV2, getThreadV2, getSubagentThreadV2, getSideQuestionThreadV2,
    getStepDetailV2,
    v2Fingerprint, groupTurnBlocksV2, buildSubagentsV2, buildSideQuestionsV2,
    buildBackgroundTasksV2, parseUserInputV2,
    V2_STEP_CACHE, CHILD_META_CACHE, INFLIGHT_STEP_SLICE, INFLIGHT_THREAD,
  };
}

module.exports = {
  createTimelineV2,
  parseDurationMs,
  parsePlanStepsV2,
  parsePlanMarkdownV2,
  splitUserContext,
  extractSideQuestionQuotes,
  stripSideQuestionPlaceholders,
};
