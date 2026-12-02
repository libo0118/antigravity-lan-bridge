'use strict';
// 只读的 DSH（DeepSeek Harness）会话读取器：把 ~/.dsh/sessions 下的 v4 jsonl.zstd 摊成
// 和反重力桥同一套「线程 / 轮次 / 条目」形状，供 /dsh/* 路由与网页使用。
const fs = require('fs');
const os = require('os');
const path = require('path');
const zlib = require('zlib');

const DSH_HOME = process.env.DSH_HOME || path.join(os.homedir(), '.dsh');
const SESSIONS_DIR = path.join(DSH_HOME, 'sessions');
const MAGIC = Buffer.from([0x28, 0xb5, 0x2f, 0xfd]);
const CACHE = new Map(); // dir → {stamp, meta, turns}

function frameOffsets(buf) {
  const out = [];
  for (let i = 0; i + 4 <= buf.length; i++) {
    if (buf[i] === 0x28 && buf[i + 1] === 0xb5 && buf[i + 2] === 0x2f && buf[i + 3] === 0xfd) out.push(i);
  }
  return out;
}

// 逐帧解码、逐条回调：DSH 一个大会话能到 15MB/4000 帧，全量留在内存里会直接把进程顶爆。
function scan(dir, onRecord, stopAt) {
  const file = path.join(dir, 'session.v4.jsonl.zstd');
  const buf = fs.readFileSync(file);
  const offs = [];
  for (let i = 0; i + 4 <= buf.length; i++) {
    if (buf[i] === 0x28 && buf[i + 1] === 0xb5 && buf[i + 2] === 0x2f && buf[i + 3] === 0xfd) offs.push(i);
  }
  let seen = 0;
  for (let i = 0; i < offs.length; i++) {
    const seg = buf.subarray(offs[i], i + 1 < offs.length ? offs[i + 1] : buf.length);
    let text = '';
    try { text = zlib.zstdDecompressSync(seg).toString('utf8'); } catch { continue; }
    for (const line of text.split('\n')) {
      if (!line.trim()) continue;
      let rec = null;
      try { rec = JSON.parse(line); } catch { continue; }
      seen++;
      if (onRecord(rec) === false) return seen;
      if (stopAt && seen >= stopAt) return seen;
    }
  }
  return seen;
}

function textOfContent(content, max = 20000) {
  if (!Array.isArray(content)) return typeof content === 'string' ? content.slice(0, max) : '';
  const parts = [];
  for (const c of content) {
    if (!c || typeof c !== 'object') continue;
    if (c.type === 'text' && typeof c.text === 'string') parts.push(c.text);
  }
  const s = parts.join('\n').trim();
  return s.length > max ? `${s.slice(0, max)}…` : s;
}

function reasoningOf(content, max = 8000) {
  if (!Array.isArray(content)) return '';
  const parts = [];
  for (const c of content) {
    if (c && c.type === 'reasoning' && typeof c.text === 'string') parts.push(c.text);
  }
  const s = parts.join('\n').trim();
  return s.length > max ? `${s.slice(0, max)}…` : s;
}

function clip(v, max = 4000) {
  let s = '';
  if (typeof v === 'string') s = v;
  else if (v != null) {
    try { const j = JSON.stringify(v); s = j === undefined ? String(v) : j; } catch { s = String(v); }
  }
  return s.length > max ? `${s.slice(0, max)}…` : s;
}

// 一个会话目录 → {meta, turns}
function buildSession(dir) {
  const meta = { id: path.basename(dir), cwd: '', createdAt: null, title: '' };
  const turns = [];
  let cur = null;
  const calls = new Map();
  const push = item => {
    if (!cur || item.kind === 'userMessage') {
      cur = { id: `turn-${turns.length + 1}`, status: 'completed', startedAt: null, completedAt: null, messages: [] };
      turns.push(cur);
    }
    cur.messages.push(item);
    if (item.at) { if (cur.startedAt == null) cur.startedAt = item.at; cur.completedAt = item.at; }
  };
  scan(dir, r => {
    const d = r.data || {};
    if (r.type === 'session') {
      // 这一条没有 data 包装，字段就在顶层
      meta.id = r.id || meta.id;
      meta.cwd = r.cwd || meta.cwd;
      meta.createdAt = r.createdAt || meta.createdAt;
    } else if (r.type === 'session/title') {
      meta.title = (d.title || meta.title || '').trim();
    } else if (r.type === 'user/message') {
      const role = (d.message && d.message.role) || d.role || 'user';
      const text = role === 'user' ? textOfContent(d.content ?? (d.message && d.message.content)) : '';
      if (text) push({ id: d.id || `u${r.seq}`, role: 'user', kind: 'userMessage', text, at: r.time || null });
    } else if (r.type === 'assistant/message') {
      const msg = d.message || {};
      const think = reasoningOf(msg.content);
      if (think) push({ id: `r${r.seq}`, role: 'activity', kind: 'reasoning', text: think, at: r.time || null });
      const say = textOfContent(msg.content);
      if (say) push({ id: `a${r.seq}`, role: 'assistant', kind: 'agentMessage', text: say, at: r.time || null });
    } else if (r.type === 'tool/call') {
      calls.set(d.callId, { name: d.name, args: d.arguments, at: r.time || null, seq: r.seq });
      if (calls.size > 4000) calls.delete(calls.keys().next().value);
    } else if (r.type === 'tool/result') {
      const call = calls.get(d.toolCallId) || {};
      push({
        id: `t${call.seq || r.seq}`,
        role: 'activity',
        kind: 'mcpToolCall',
        text: '',
        at: call.at || r.time || null,
        tool: { name: call.name || 'tool', input: clip(call.args, 2500), output: clip(textOfContent(d.message && d.message.content, 3000), 3000) },
      });
    }
  });
  return {
    meta,
    turns,
    messages: turns.reduce((n, t) => n + t.messages.length, 0),
  };
}

function sessionDirs() {
  const out = [];
  let roots = [];
  try { roots = fs.readdirSync(SESSIONS_DIR, { withFileTypes: true }); } catch { return out; }
  for (const root of roots) {
    if (!root.isDirectory()) continue;
    const base = path.join(SESSIONS_DIR, root.name);
    let kids = [];
    try { kids = fs.readdirSync(base, { withFileTypes: true }); } catch { continue; }
    for (const kid of kids) {
      if (!kid.isDirectory() || !kid.name.startsWith('session-')) continue;
      const dir = path.join(base, kid.name);
      const file = path.join(dir, 'session.v4.jsonl.zstd');
      if (!fs.existsSync(file)) continue;
      out.push({ dir, file, group: root.name });
    }
  }
  return out;
}

function loaded(entry) {
  const st = fs.statSync(entry.file);
  const stamp = `${st.size}:${st.mtimeMs}`;
  const hit = CACHE.get(entry.dir);
  if (hit && hit.stamp === stamp) return hit.value;
  const value = buildSession(entry.dir);
  CACHE.set(entry.dir, { stamp, value });
  if (CACHE.size > 120) CACHE.delete(CACHE.keys().next().value);
  return value;
}

function listThreads() {
  const rows = [];
  for (const entry of sessionDirs()) {
    let value = null;
    try { value = loaded(entry); } catch { continue; }
    const st = fs.statSync(entry.file);
    rows.push({
      id: value.meta.id,
      title: value.meta.title || '（无标题）',
      cwd: value.meta.cwd || '',
      group: entry.group,
      messages: value.messages,
      updatedAt: Math.round(st.mtimeMs),
      createdAt: value.meta.createdAt || null,
      dir: entry.dir,
    });
  }
  rows.sort((a, b) => b.updatedAt - a.updatedAt);
  return rows;
}

function threadState(id, opts) {
  const o = opts || {};
  const entry = sessionDirs().find(e => path.basename(e.dir) === id || path.basename(e.dir) === `session-${id}`);
  if (!entry) return null;
  const value = loaded(entry);
  const st = fs.statSync(entry.file);
  // 大会话一次给全会有 3MB+，手机扛不住：默认最近若干轮，不够再点开
  let turns = value.turns;
  let trimmed = false;
  if (!o.full) {
    const maxTurns = Number(o.turns) > 0 ? Number(o.turns) : 6;
    const maxMsgs = Number(o.messages) > 0 ? Number(o.messages) : 400;
    let from = Math.max(0, turns.length - maxTurns);
    let budget = maxMsgs;
    let k = turns.length;
    while (k > from) {
      const n = turns[k - 1].messages.length;
      if (budget - n < 0 && k < turns.length) break;
      budget -= n;
      k -= 1;
    }
    from = Math.min(from, k);
    trimmed = from > 0;
    turns = turns.slice(from);
  }
  return {
    id: value.meta.id,
    title: value.meta.title || '（无标题）',
    cwd: value.meta.cwd || '',
    status: 'completed',
    model: null,
    effort: null,
    permissionMode: null,
    serviceTier: null,
    historyComplete: !trimmed,
    hasEarlierMessages: trimmed,
    updatedAt: Math.round(st.mtimeMs),
    turns,
  };
}

function search(q) {
  const needle = String(q || '').toLowerCase();
  if (!needle) return listThreads();
  return listThreads().filter(t => `${t.title} ${t.cwd}`.toLowerCase().includes(needle));
}

module.exports = { DSH_HOME, SESSIONS_DIR, listThreads, threadState, search, _sessionDirs: sessionDirs, _build: buildSession };
