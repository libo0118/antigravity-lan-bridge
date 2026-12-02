/**
 * swarm-board.js —— Antigravity 原生 Swarm Board 同构后端引擎（纯只读、零第三方依赖）
 *
 * 与官方 builtin/plugins/swarm/sidecars/swarm_board/main.mjs 及 channels.mjs 100% 同构：
 *   - 只读解析 <appData>/brain/<conv>/.system_generated/swarm/{members.json,board.jsonl,plan.json,view.json,view.html}
 *   - 只读解析成员 transcript.jsonl 计算 working/waiting/killed、activity、failure 与 systemAttention
 *   - 增强 Windows 路径支持与防穿越校验（/api/frame & allowedFiles）
 *   - 动态只读托管官方 swarm_board 静态资源，注入 Studio 浅/深色主题与 postMessage 桥接垫片
 *   - 提供轻量 getSwarmSummary / getSwarmMembers 供 timeline-v2.js 融合展示
 */
'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { pathToFileURL } = require('url');

const MAIN = 'main';
const ALL = '*';
const ID_RE = /^[0-9a-f-]{8,}$/i;
const NARRATOR_RE = /^narrator(?:-(\d+))?$/;
const ROLE_WORKER_RE = /^(?:narrator|monitor)(?:-\d+)?$/;
const ALL_BY_ROLE = new Set(['coordinator', 'narrator', 'monitor']);
const NAME_RUNE = /[\p{L}\p{Nd}_-]/u;
const CHANNEL_NAME = /^[a-z][a-z0-9-]{0,23}$/;
const RESERVED_CHANNELS = new Set(['main', 'all', 'here']);

const VIEW_MAX_BYTES = 64 * 1024;
const STUCK_MS = 10 * 60 * 1000;
const STEP_ERROR_SETTLE_MS = 60 * 1000;
const QUOTA_RE = /RESOURCE_EXHAUSTED|quota|\b429\b|exhausted your capacity|rate.?limit/i;
const HOST_RE = /^[a-z0-9-]+(?:\.[a-z0-9-]+)+$/;
const VIEW_LISTS = ['attention', 'workstreams', 'milestones', 'risks'];
const MAX_FILE_ACTIONS = 64;
const MAX_POSTED_FRAMES = 24;
const MAX_FRAME_BYTES = 8 * 1024 * 1024;
const ROSTER_SCAN_TTL_MS = 3000;

// 支持 Unix `/...` 与 Windows `C:/...` / `C:\...` 截图路径
const SHOT_RE = /^\s*(?:[-*]\s*)?screenshot:\s*`?((?:\/|[A-Za-z]:[\\/])[^\s`|]+\.(?:png|jpe?g|webp))`?\s*(?:\|\s*(.+?))?\s*$/gim;
const FRAME_EXT = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
};
const STATIC_WHITELIST = {
  'styles.css': 'text/css; charset=utf-8',
  'hive.css': 'text/css; charset=utf-8',
  'app.js': 'application/javascript; charset=utf-8',
  'hive.js': 'application/javascript; charset=utf-8',
  'gif.js': 'application/javascript; charset=utf-8',
  'narrator_bootstrap.js': 'text/plain; charset=utf-8',
};
const BOARD_ACTIVITY = {
  swarm_wait: 'Waiting for posts',
  read_board: 'Reading the board',
  post_message: 'Posting to the board',
};

function getSwarmBoardDir() {
  const override = (process.env.AGY_SWARM_BOARD_DIR || '').trim();
  if (override) return override;
  return path.join(os.homedir(), '.gemini', 'antigravity', 'builtin', 'plugins', 'swarm', 'sidecars', 'swarm_board');
}

function readUrlHosts(filePath) {
  try {
    const hosts = JSON.parse(fs.readFileSync(filePath, 'utf-8'));
    return Array.isArray(hosts) ? hosts.filter((h) => typeof h === 'string' && HOST_RE.test(h)) : [];
  } catch {
    return [];
  }
}

function getUrlHosts() {
  return ['docs.google.com', ...readUrlHosts(path.join(getSwarmBoardDir(), 'url_hosts.json'))];
}

function roleOf(name, m) {
  const r = typeof (m && m.role) === 'string' ? m.role : '';
  if (r && r !== 'worker') return r;
  const match = /^(narrator|monitor)(?:-\d+)?$/.exec(String(name ?? ''));
  return match ? match[1] : r;
}

function isRoleWorker(name, m) {
  const r = roleOf(name, m);
  return Boolean((r && r !== 'worker' && r !== 'coordinator') || ROLE_WORKER_RE.test(String(name ?? '')));
}

// ---------------------------------------------------------------------------
// Mentions & Channels (mirror of official channels.mjs)
// ---------------------------------------------------------------------------

function namedToken(lowerText, lowerName) {
  if (!lowerName) return false;
  for (let i = lowerText.indexOf('@'); i >= 0; i = lowerText.indexOf('@', i + 1)) {
    if (i > 0) {
      const before = [...lowerText.slice(Math.max(0, i - 2), i)].pop();
      if (NAME_RUNE.test(before)) continue;
    }
    if (!lowerText.startsWith(lowerName, i + 1)) continue;
    const j = i + 1 + lowerName.length;
    if (j >= lowerText.length) return true;
    if (!NAME_RUNE.test(String.fromCodePoint(lowerText.codePointAt(j)))) return true;
  }
  return false;
}

function named(lowerText, lowerName) {
  if (namedToken(lowerText, lowerName)) return true;
  const m = lowerName.match(/^(.+)-\d+$/);
  return m ? namedToken(lowerText, m[1]) : false;
}

function mentionsOf(text, names) {
  const lower = String(text || '').toLowerCase();
  return {
    mentions: names.filter((n) => named(lower, String(n).toLowerCase())),
    all: named(lower, 'all'),
  };
}

function mentions(text, name) {
  const lower = String(text || '').toLowerCase();
  return named(lower, String(name || '').toLowerCase()) || named(lower, 'all');
}

const channelOf = (m) => (typeof (m && m.channel) === 'string' && m.channel ? m.channel : MAIN);
const controlOf = (m) => (m && m.control && typeof m.control === 'object' && !Array.isArray(m.control) ? m.control : null);

function effectiveChannels(role, set, name) {
  if (Array.isArray(set)) return set;
  if (ALL_BY_ROLE.has(role)) return [ALL];
  if ((!role || role === 'worker') && ROLE_WORKER_RE.test(String(name ?? ''))) return [ALL];
  return [];
}

function touches(m, name) {
  const c = controlOf(m);
  return Boolean(c && (c.op === 'subscribe' || c.op === 'unsubscribe') && Array.isArray(c.members) && c.members.includes(name));
}

function storedSet(map, name) {
  const v = map && typeof map === 'object' ? map[name] : null;
  return Array.isArray(v) ? v : null;
}

function channelsAt(name, current, msgs) {
  let set = Array.isArray(current) ? current : null;
  const first = msgs.find((m) => touches(m, name));
  if (first) set = storedSet(controlOf(first).prev, name);
  return msgs.map((m) => {
    if (touches(m, name)) set = storedSet(controlOf(m).next, name);
    return set;
  });
}

function channelMentions(text) {
  const lower = String(text || '').toLowerCase();
  const out = [];
  for (let i = lower.indexOf('@#'); i >= 0; i = lower.indexOf('@#', i + 1)) {
    if (i > 0 && NAME_RUNE.test([...lower.slice(Math.max(0, i - 2), i)].pop())) continue;
    let j = i + 2;
    while (j < lower.length) {
      const r = String.fromCodePoint(lower.codePointAt(j));
      if (!NAME_RUNE.test(r)) break;
      j += r.length;
    }
    const name = lower.slice(i + 2, j);
    if ((name === MAIN || (CHANNEL_NAME.test(name) && !RESERVED_CHANNELS.has(name))) && !out.includes(name)) out.push(name);
  }
  return out;
}

function mentionsIn(text, name, set, active) {
  if (mentions(text, name)) return true;
  if (!active) return false;
  const all = set.includes(ALL);
  return channelMentions(text).some((c) => c !== MAIN && (all || set.includes(c)) && active(c));
}

function activeAt(registry, msgs) {
  const reg = new Map((Array.isArray(registry) ? registry : []).map((c) => [c.name, c]));
  if (!reg.size) return msgs.map(() => null);
  const created = new Map();
  const archived = new Map();
  for (const m of msgs) {
    const c = controlOf(m);
    if (c && c.op === 'create') created.set(c.channel, Number(m.seq) || 0);
    if (c && c.op === 'archive') archived.set(c.channel, Number(m.seq) || 0);
  }
  return msgs.map((m) => {
    const seq = Number(m.seq) || 0;
    return (c) => {
      const ch = reg.get(c);
      if (!ch) return false;
      if (created.has(c) && seq < created.get(c)) return false;
      if (ch.archived) return archived.has(c) && seq < archived.get(c);
      return true;
    };
  });
}

function seesIn(name, set, msg, active) {
  const ch = channelOf(msg);
  if (ch === MAIN || (msg && msg.agent === name)) return true;
  if (set.includes(ALL) || set.includes(ch)) return true;
  return mentionsIn(msg && msg.text, name, set, active);
}

const countsUnread = (msg) => !controlOf(msg);

function memberView(name, role, current, msgs, registry) {
  const sets = channelsAt(name, current, msgs);
  const active = activeAt(registry, msgs);
  const visible = msgs.map((m, i) => seesIn(name, effectiveChannels(role, sets[i], name), m, active[i]));
  return { visible, unread: msgs.map((m, i) => visible[i] && countsUnread(m)) };
}

function channelRegistry(msgs) {
  const byName = new Map();
  for (const m of msgs) {
    const c = controlOf(m);
    if (!c || typeof c.channel !== 'string' || !c.channel) continue;
    if (c.op === 'create' && !byName.has(c.channel)) {
      byName.set(c.channel, {
        name: c.channel,
        topic: typeof c.topic === 'string' ? c.topic : '',
        created_by: String(m.agent ?? ''),
        archived: false,
      });
    } else if (c.op === 'archive') {
      const e = byName.get(c.channel) || { name: c.channel, topic: '', created_by: '', archived: false };
      e.archived = true;
      byName.set(c.channel, e);
    }
  }
  return [...byName.values()];
}

function currentChannels(name, stored, msgs) {
  for (let i = msgs.length - 1; i >= 0; i--) {
    if (touches(msgs[i], name)) return storedSet(controlOf(msgs[i]).next, name);
  }
  return Array.isArray(stored) ? stored : null;
}

function visibleUnread(name, role, current, msgs, lastRead, registry) {
  const { unread } = memberView(name, role, current, msgs, registry);
  let n = 0;
  for (let i = 0; i < msgs.length; i++) {
    if (unread[i] && (Number(msgs[i].seq) || 0) > lastRead) n++;
  }
  return n;
}

function channelAddressees(roster, names, msgs, channels) {
  if (!channels.length || !msgs.some((m) => String(m.text ?? '').includes('@#'))) return null;
  const active = activeAt(channels, msgs);
  const sets = new Map(names.map((n) => {
    const m = roster.members[n];
    const role = typeof m.role === 'string' ? m.role : '';
    const current = currentChannels(n, Array.isArray(m.channels) ? m.channels : null, msgs);
    return [n, channelsAt(n, current, msgs).map((set) => effectiveChannels(role, set, n))];
  }));
  return (i, text) => {
    const chans = channelMentions(text).filter((c) => c !== MAIN && active[i] && active[i](c));
    if (!chans.length) return null;
    const members = names.filter((n) => {
      const set = sets.get(n)[i];
      return set.includes(ALL) || chans.some((c) => set.includes(c));
    });
    return { channels: chans, members };
  };
}

function unseenBy(snap, member) {
  const me = member && snap.channels ? snap.members.find((m) => m.name === member) : null;
  if (!me) return {};
  const { visible } = memberView(me.name, me.role, me.channels, snap.messages, snap.channels);
  return { unseen: snap.messages.filter((_, i) => !visible[i]).map((m) => m.seq) };
}

// ---------------------------------------------------------------------------
// AppData discovery, cached reads & resolving conversations to swarms
// ---------------------------------------------------------------------------

function safeReaddir(dirPath) {
  try {
    return fs.readdirSync(dirPath);
  } catch {
    return [];
  }
}

function statOf(filePath) {
  try {
    const s = fs.statSync(filePath);
    return { mtime: s.mtimeMs, size: s.size };
  } catch {
    return { mtime: 0, size: -1 };
  }
}

function findAppDataDirs() {
  const override = (process.env.AGY_APP_DATA_DIR || '').trim();
  if (override) {
    return fs.existsSync(path.join(override, 'brain')) ? [override] : [];
  }
  const root = path.join(os.homedir(), '.gemini');
  const dirs = safeReaddir(root).sort().map((name) => path.join(root, name));
  return dirs.filter((c) => fs.existsSync(path.join(c, 'brain')));
}

const swarmDir = (appData, conv) => path.join(appData, 'brain', conv, '.system_generated', 'swarm');

const fileCache = new Map(); // path -> { key, text }
function readCached(filePath, maxBytes = Infinity) {
  const s = statOf(filePath);
  if (s.size < 0) return { text: null, ...s };
  if (s.size > maxBytes) return { text: null, tooLarge: true, ...s };
  const key = `${s.mtime}:${s.size}`;
  const hit = fileCache.get(filePath);
  if (hit && hit.key === key) return { text: hit.text, ...s };
  let text = null;
  try {
    text = fs.readFileSync(filePath, 'utf-8');
  } catch {
    return { text: null, ...s };
  }
  if (fileCache.size > 1000) fileCache.clear();
  fileCache.set(filePath, { key, text });
  return { text, ...s };
}

function parseRoster(text) {
  try {
    const r = JSON.parse(text);
    if (!r || typeof r !== 'object') return null;
    return { title: r.title || '', members: r.members && typeof r.members === 'object' ? r.members : {} };
  } catch {
    return null;
  }
}

function parseBoard(text) {
  const out = [];
  for (const line of String(text || '').split(/\r?\n/)) {
    if (!line.trim()) continue;
    try {
      const m = JSON.parse(line);
      if (m && typeof m === 'object') out.push(m);
    } catch {
      // Torn final line picked up on next read.
    }
  }
  return out;
}

const boardHeadCache = new Map(); // boardPath -> { key, head }
function boardHeadOf(boardPath) {
  const f = readCached(boardPath);
  if (f.size < 0 || f.text == null) return 0;
  const key = `${f.mtime}:${f.size}`;
  const hit = boardHeadCache.get(boardPath);
  if (hit && hit.key === key) return hit.head;
  const msgs = parseBoard(f.text);
  const head = msgs.length ? Number(msgs[msgs.length - 1].seq) || msgs.length : 0;
  if (boardHeadCache.size > 500) boardHeadCache.clear();
  boardHeadCache.set(boardPath, { key, head });
  return head;
}

function locate(id) {
  for (const appData of findAppDataDirs()) {
    if (fs.existsSync(path.join(swarmDir(appData, id), 'members.json'))) return appData;
  }
  return null;
}

function rosterAt(appData, id) {
  const { text } = readCached(path.join(swarmDir(appData, id), 'members.json'));
  return text == null ? null : parseRoster(text);
}

const memberNamed = (roster, conv) =>
  (Object.entries((roster && roster.members) || {}).find(([, m]) => m && m.conversation_id === conv) || [])[0] || null;

let swarmDirs = { builtAt: 0, dirsKey: '', list: [] };
function scanSwarmDirs() {
  const appDirs = findAppDataDirs();
  const dirsKey = appDirs.join('\0');
  const now = Date.now();
  if (swarmDirs.dirsKey === dirsKey && now - swarmDirs.builtAt < ROSTER_SCAN_TTL_MS) return swarmDirs;
  const seen = new Set();
  const list = [];
  for (const appData of appDirs) {
    for (const id of safeReaddir(path.join(appData, 'brain'))) {
      if (seen.has(id)) continue;
      if (fs.existsSync(path.join(swarmDir(appData, id), 'members.json'))) {
        seen.add(id);
        list.push({ appData, id });
      }
    }
  }
  swarmDirs = { builtAt: now, dirsKey, list };
  return swarmDirs;
}

function resolveSwarm(convId) {
  const conv = typeof convId === 'string' ? convId.trim() : '';
  if (!conv || !ID_RE.test(conv)) return { appData: null, swarm: null, member: null };
  const own = locate(conv);
  if (own) return { appData: own, swarm: conv, member: memberNamed(rosterAt(own, conv), conv) };
  for (const { appData, id } of scanSwarmDirs().list) {
    const member = memberNamed(rosterAt(appData, id), conv);
    if (member) return { appData, swarm: id, member };
  }
  return { appData: null, swarm: null, member: null };
}

// ---------------------------------------------------------------------------
// Member activity from transcript.jsonl (mirror of official main.mjs)
// ---------------------------------------------------------------------------

const transcriptPath = (appData, conv) =>
  path.join(appData, 'brain', conv, '.system_generated', 'logs', 'transcript.jsonl');

function unquote(v) {
  if (typeof v !== 'string') return v == null ? '' : String(v);
  const s = v.trim();
  if (s.length >= 2 && s.startsWith('"') && s.endsWith('"')) {
    try {
      return String(JSON.parse(s));
    } catch {
      return s.slice(1, -1);
    }
  }
  return s;
}

function oneLine(s, maxLen = 96) {
  const out = String(s || '')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    .replace(/\s+/g, ' ')
    .trim();
  return out.length > maxLen ? `${out.slice(0, maxLen - 1).trimEnd()}…` : out;
}

function describeToolCall(tc) {
  const name = (tc && tc.name) || '';
  if (!name) return '';
  if (BOARD_ACTIVITY[name]) return BOARD_ACTIVITY[name];
  const args = tc.args && typeof tc.args === 'object' ? tc.args : {};
  const summary = unquote(args.toolSummary) || unquote(args.toolAction);
  if (summary) return oneLine(summary);
  const p = unquote(args.Path || args.AbsolutePath || args.TargetFile);
  if (p) {
    const verb = { read_file: 'Read', write_file: 'Write', edit_file: 'Edit' }[name];
    if (verb) return `${verb} ${path.basename(p)}`;
  }
  if (name === 'code_search' && args.Query) return oneLine(`Search ${unquote(args.Query)}`);
  if (name === 'swarm' && args.action) return oneLine(`swarm ${unquote(args.action)} ${unquote(args.name)}`);
  return name;
}

function thinkingHeading(thinking) {
  if (typeof thinking !== 'string') return '';
  const hs = [...thinking.matchAll(/(?:^|\n)\s*\*\*([^*\n]{3,96})\*\*\s*(?=\n|$)/g)];
  return hs.length ? oneLine(hs[hs.length - 1][1]) : '';
}

const transcriptCache = new Map(); // path -> { key, summary }
const NO_TRANSCRIPT = { key: '-', summary: null };

function summarizeTranscript(appData, conv) {
  if (!appData || !conv || !ID_RE.test(conv)) return NO_TRANSCRIPT;
  const fp = transcriptPath(appData, conv);
  const s = statOf(fp);
  if (s.size < 0) return NO_TRANSCRIPT;
  const key = `${s.mtime}:${s.size}`;
  const hit = transcriptCache.get(fp);
  if (hit && hit.key === key) return hit;
  let text;
  try {
    text = fs.readFileSync(fp, 'utf-8');
  } catch {
    return NO_TRANSCRIPT;
  }
  const lines = text.split(/\r?\n/).filter((l) => l.trim());
  let steps = lines.length;
  let activity = '';
  let activityKind = '';
  let last = null;
  for (let i = lines.length - 1; i >= 0; i--) {
    let step;
    try {
      step = JSON.parse(lines[i]);
    } catch {
      continue;
    }
    if (!step || typeof step !== 'object') continue;
    if (i === lines.length - 1 && Number.isFinite(step.step_index)) steps = Math.max(steps, step.step_index + 1);
    if (!last) {
      last = {
        type: String(step.type || ''),
        status: String(step.status || ''),
        error: typeof step.error === 'string' ? oneLine(step.error, 240) : '',
      };
    }
    if (step.type === 'USER_INPUT') break;
    if (step.type !== 'PLANNER_RESPONSE') continue;
    const calls = Array.isArray(step.tool_calls) ? step.tool_calls : [];
    if (calls.some((tc) => tc && tc.name === 'swarm_wait')) break;
    const labeled = calls.filter((tc) => describeToolCall(tc)).pop();
    const label = labeled ? describeToolCall(labeled) : '';
    const heading = thinkingHeading(step.thinking);
    if (label) {
      activity = label;
      activityKind = 'tool';
    } else if (heading) {
      activity = heading;
      activityKind = 'thinking';
    } else {
      continue;
    }
    break;
  }
  const idle = turnEnded(lines);
  const reply = finalReply(lines);
  const replied = reply !== null;
  const replyAsk = replied ? replyQuestion(reply) : '';
  const entry = { key, summary: { steps, activity, activityKind, last, idle, replied, replyAsk, mtime: s.mtime } };
  if (transcriptCache.size > 500) transcriptCache.clear();
  transcriptCache.set(fp, entry);
  return entry;
}

function turnEnded(lines) {
  const results = [];
  for (let i = lines.length - 1; i >= 0; i--) {
    let step;
    try {
      step = JSON.parse(lines[i]);
    } catch {
      return false;
    }
    if (!step || typeof step !== 'object') return false;
    if (step.type === 'GENERIC') {
      results.unshift(step);
      continue;
    }
    if (step.type !== 'PLANNER_RESPONSE') return false;
    const calls = Array.isArray(step.tool_calls) ? step.tool_calls : [];
    if (calls.length === 0) return results.length === 0;
    const wait = calls.findIndex((c) => c && c.name === 'swarm_wait');
    return wait >= 0 && results.length >= calls.length && results[wait].status === 'DONE';
  }
  return false;
}

function finalReply(lines) {
  for (let i = lines.length - 1; i >= 0; i--) {
    let step;
    try {
      step = JSON.parse(lines[i]);
    } catch {
      return null;
    }
    if (!step || typeof step !== 'object') return null;
    const calls = Array.isArray(step.tool_calls) ? step.tool_calls : [];
    return step.type === 'PLANNER_RESPONSE' && calls.length === 0 ? String(step.content || '') : null;
  }
  return null;
}

function replyQuestion(text) {
  const plain = String(text || '')
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/`([^`\n]*)`/g, (_, s) => s.replace(/\?/g, ''))
    .replace(/!?\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/https?:\/\/\S+/g, ' ')
    .replace(/"[^"\n]*"|“[^”\n]*”/g, ' ')
    .replace(/\*\*|__/g, '');
  const qs = plain.split(/\n+|(?<=[.!?])\s+/).map((x) => x.replace(/^[\s>*-]+/, '').trim()).filter((x) => /\?$/.test(x) && x.length > 3);
  return qs.length ? oneLine(qs[qs.length - 1], 200) : '';
}

function statusOf(m, tr) {
  if (m && m.killed) return 'killed';
  if (typeof (tr && tr.idle) === 'boolean') return tr.idle ? 'waiting' : 'working';
  if (m && (m.wake_mode === 'mentions' || m.wake_mode === 'anything')) return 'waiting';
  return 'working';
}

function boardTimeMs(t) {
  const ms = t ? Date.parse(String(t).replace(' ', 'T')) : NaN;
  return Number.isFinite(ms) ? ms : null;
}

function narratorRank(name, m) {
  if (roleOf(name, m) !== 'narrator') return -1;
  const match = NARRATOR_RE.exec(name) || /-(\d+)$/.exec(name);
  return match && match[1] ? Number(match[1]) : 1;
}

function pickNarrator(roster) {
  let live = null;
  let dead = null;
  for (const [name, m] of Object.entries((roster && roster.members) || {})) {
    if (!m || typeof m !== 'object') continue;
    const rank = narratorRank(name, m);
    if (rank < 0) continue;
    if (m.killed) {
      if (!dead || rank > dead.rank) dead = { name, rank };
    } else if (!live || rank > live.rank) {
      live = { name, rank };
    }
  }
  return (live || dead) ? (live || dead).name : null;
}

function stepFailure(tr, now) {
  const last = tr && tr.last;
  if (!last) return null;
  const modelError = last.type === 'ERROR_MESSAGE';
  const settledToolError = last.status === 'ERROR' && now - (tr.mtime || 0) >= STEP_ERROR_SETTLE_MS;
  if (!modelError && !settledToolError) return null;
  const text = last.error || (modelError ? 'model error' : 'step failed');
  return { kind: QUOTA_RE.test(text) ? 'quota' : 'error', text };
}

function systemAttention(members, now) {
  const out = [];
  for (const m of members) {
    if (m.killed || m.narrator || m.roleWorker) continue;
    if (m.failure) {
      out.push({
        id: `sys-${m.name}-${m.failure.kind}`,
        kind: m.failure.kind,
        member: m.name,
        conversation_id: m.conversation_id,
        text: `${m.name}: last step failed (${m.failure.kind === 'quota' ? 'quota' : 'error'})`,
        detail: m.failure.text,
      });
    } else if (m.status === 'working' && m.transcriptMtime && now - m.transcriptMtime > STUCK_MS) {
      out.push({
        id: `sys-${m.name}-stuck`,
        kind: 'stuck',
        member: m.name,
        conversation_id: m.conversation_id,
        text: `${m.name}: no progress, and not waiting on the board`,
        detail: '',
        since: m.transcriptMtime,
      });
    }
  }
  return out;
}

function narratorStateOf(m) {
  if (!m) return 'absent';
  if (m.killed) return 'killed';
  if (m.failure) return 'paused';
  return m.status === 'waiting' ? 'waiting' : 'working';
}

// ---------------------------------------------------------------------------
// Narrator view files, Windows-aware canonical path check & posted frames
// ---------------------------------------------------------------------------

const viewJsonCache = new Map(); // swarm id -> { key, error, good: { json, mtime } | null }
function parseViewJson(id, f) {
  if (f.size < 0) {
    viewJsonCache.delete(id);
    return { json: null, mtime: 0, error: '' };
  }
  const key = `${f.mtime}:${f.size}`;
  let c = viewJsonCache.get(id);
  if (!c || c.key !== key) {
    let parsed = null;
    let error = '';
    if (f.tooLarge) {
      error = 'too_large';
    } else {
      try {
        const v = JSON.parse(f.text ?? '');
        if (v && typeof v === 'object' && !Array.isArray(v)) parsed = v;
        else error = 'invalid';
      } catch {
        error = 'invalid';
      }
    }
    c = { key, error, good: parsed ? { json: parsed, mtime: f.mtime } : (c && c.good) || null };
    viewJsonCache.set(id, c);
  }
  return { json: (c.good && c.good.json) || null, mtime: (c.good && c.good.mtime) || 0, error: c.error };
}

function readView(appData, id, dir, narrator) {
  let vdir = dir;
  let source = 'swarm';
  let jf = readCached(path.join(dir, 'view.json'), VIEW_MAX_BYTES);
  const conv = narrator && narrator.conversation_id;
  if (jf.size < 0 && typeof conv === 'string' && ID_RE.test(conv)) {
    const alt = path.join(appData, 'brain', conv, 'swarm_view');
    const altJson = readCached(path.join(alt, 'view.json'), VIEW_MAX_BYTES);
    if (altJson.size >= 0) {
      vdir = alt;
      source = 'narrator';
      jf = altJson;
    }
  }
  const hf = readCached(path.join(vdir, 'view.html'), VIEW_MAX_BYTES);
  const { json, mtime, error } = parseViewJson(id, jf);
  let htmlError = '';
  if (hf.tooLarge) htmlError = 'too_large';
  else if (hf.size >= 0 && !(hf.text && hf.text.trim())) htmlError = 'empty';
  return {
    etag: `${vdir}|${jf.mtime}:${jf.size}|${hf.mtime}:${hf.size}`,
    view: {
      exists: jf.size >= 0 || hf.size >= 0,
      dir: vdir,
      source,
      json,
      jsonMtime: mtime,
      jsonError: error,
      html: htmlError ? null : hf.text,
      htmlKey: hf.size < 0 ? '' : `${vdir}|${hf.mtime}:${hf.size}`,
      htmlMtime: hf.size < 0 ? 0 : hf.mtime,
      htmlError,
    },
    rawJson: jf.text || '',
  };
}

function normPathForCompare(p) {
  return process.platform === 'win32' ? String(p).replace(/\//g, '\\').toLowerCase() : String(p);
}

function canonicalFile(target, brainRootReal) {
  if (typeof target !== 'string' || !target || target.length > 4096) return null;
  if (/[%\0]/.test(target)) return null;
  if (target.includes('..')) return null;
  if (/^(?:\\\\|\/\/)/.test(target)) return null;
  const isWinAbs = /^[A-Za-z]:[\\/]/.test(target);
  const isPosixAbs = target.startsWith('/');
  if (!isWinAbs && !isPosixAbs) return null;
  if (process.platform !== 'win32' && target.includes('\\')) return null;
  const segs = target.split(/[\\/]/);
  if (segs.some((seg) => seg === '.' || seg === '..')) return null;
  try {
    const real = fs.realpathSync(target);
    const rootWithSep = brainRootReal.endsWith(path.sep) ? brainRootReal : brainRootReal + path.sep;
    if (!normPathForCompare(real).startsWith(normPathForCompare(rootWithSep))) return null;
    return fs.statSync(real).isFile() ? real : null;
  } catch {
    return null;
  }
}

function allowedFilesOf(appData, json) {
  const out = {};
  if (!json) return out;
  let brainReal;
  try {
    brainReal = fs.realpathSync(path.join(appData, 'brain'));
  } catch {
    return out;
  }
  let seen = 0;
  for (const list of VIEW_LISTS) {
    if (!Array.isArray(json[list])) continue;
    for (const item of json[list]) {
      if (!Array.isArray(item && item.actions)) continue;
      for (const a of item.actions) {
        if (!a || a.type !== 'file' || typeof a.target !== 'string' || Object.prototype.hasOwnProperty.call(out, a.target)) continue;
        if (++seen > MAX_FILE_ACTIONS) return out;
        const real = canonicalFile(a.target, brainReal);
        if (real) out[a.target] = pathToFileURL(real).href;
      }
    }
  }
  return out;
}

function postedFrames(roster, msgs) {
  const out = new Map();
  for (const m of msgs) {
    const who = roster && roster.members && roster.members[m.agent];
    if (!who || who.role === 'coordinator' || isRoleWorker(m.agent, who)) continue;
    for (const g of String(m.text ?? '').matchAll(SHOT_RE)) {
      const normPath = g[1].replace(/\\/g, '/');
      out.delete(normPath);
      out.set(normPath, { path: normPath, seq: Number(m.seq) || 0, caption: String(g[2] || '').slice(0, 80) });
    }
  }
  return [...out.values()].slice(-MAX_POSTED_FRAMES);
}

// ---------------------------------------------------------------------------
// Snapshot builder & API handlers (100% isomorphic to official main.mjs)
// ---------------------------------------------------------------------------

function buildMessagesAndEdges(roster, names, msgs, channels) {
  const posts = new Map();
  const edges = new Map();
  const byChannel = channelAddressees(roster, names, msgs, channels);
  const messages = msgs.map((m, i) => {
    const seq = Number(m.seq) || 0;
    const agent = String(m.agent ?? '');
    const text = String(m.text ?? '');
    const time = m.time || '';
    const ts = boardTimeMs(time);
    const channel = channelOf(m);
    const control = controlOf(m);
    const chanFields = { ...(channel !== MAIN ? { channel } : {}), ...(control ? { control } : {}) };
    if (control) return { seq, agent, text, time, ts, mentions: [], all: false, ...chanFields };
    const { mentions: msgMentions, all } = mentionsOf(text, names);
    const ch = byChannel ? byChannel(i, text) : null;
    const viaChannel = ch ? ch.members.filter((n) => n !== agent && !msgMentions.includes(n)) : [];
    const chanMentionFields = ch && ch.channels.length ? { channel_mentions: ch.channels, via_channel: viaChannel } : {};
    const p = posts.get(agent) || { posts: 0, lastPostSeq: 0, lastPostTime: '', lastPostTs: null };
    posts.set(agent, { posts: p.posts + 1, lastPostSeq: seq, lastPostTime: time, lastPostTs: ts });
    if (!isRoleWorker(agent, roster.members[agent])) {
      const direct = new Set([...msgMentions, ...viaChannel]);
      const targets = new Set(all ? names : msgMentions);
      for (const n of direct) targets.add(n);
      targets.delete(agent);
      for (const to of targets) {
        if (isRoleWorker(to, roster.members[to])) continue;
        const key = `${agent}\0${to}`;
        const e = edges.get(key) || { from: agent, to, count: 0, direct: 0, viaAll: 0 };
        e.count++;
        if (direct.has(to)) e.direct++;
        else e.viaAll++;
        edges.set(key, e);
      }
    }
    return { seq, agent, text, time, ts, mentions: msgMentions, all, ...chanFields, ...chanMentionFields };
  });
  return { messages, posts, edges: [...edges.values()] };
}

function buildMembersList(roster, names, msgs, head, channels, transcripts, failures, posts) {
  const members = names.map((name) => {
    const m = roster.members[name];
    const last = Number(m.last_read_seq) || 0;
    const tr = transcripts.get(name).summary;
    const role = roleOf(name, m);
    let unread = Math.max(0, head - last);
    let chanFields = {};
    if (channels.length) {
      const storedRole = typeof m.role === 'string' ? m.role : '';
      const current = currentChannels(name, Array.isArray(m.channels) ? m.channels : null, msgs);
      unread = visibleUnread(name, storedRole, current, msgs, last, channels);
      chanFields = { channels: effectiveChannels(storedRole, current, name).filter((c) => typeof c === 'string') };
    }
    return {
      name,
      conversation_id: m.conversation_id || '',
      model: m.model || '',
      role,
      wake_mode: m.wake_mode || '',
      status: statusOf(m, tr),
      wait_since: Number(m.wait_since) || 0,
      last_read_seq: last,
      unread,
      last_nudged_seq: Number(m.last_nudged_seq) || 0,
      last_park_blocked_seq: Number(m.last_park_blocked_seq) || 0,
      killed: Boolean(m.killed),
      steps: (tr && tr.steps) || 0,
      activity: (tr && tr.activity) || '',
      activityKind: (tr && tr.activityKind) || '',
      replied: Boolean(tr && tr.replied),
      replyAsk: (tr && tr.replyAsk) || '',
      narrator: narratorRank(name, m) >= 0,
      roleWorker: isRoleWorker(name, m),
      failure: failures.get(name),
      transcriptMtime: (tr && tr.mtime) || 0,
      ...(typeof m.workspace_mode === 'string' && m.workspace_mode ? { workspace_mode: m.workspace_mode } : {}),
      ...(typeof m.workspace === 'string' && m.workspace ? { workspace: m.workspace } : {}),
      ...(posts.get(name) || { posts: 0, lastPostSeq: 0, lastPostTime: '', lastPostTs: null }),
      ...chanFields,
    };
  });
  members.sort((a, b) =>
    (a.role === 'coordinator' ? 0 : 1) - (b.role === 'coordinator' ? 0 : 1) || a.name.localeCompare(b.name));
  return members;
}

function buildSnapshot(appData, id, dir, { roster, msgs, sourceKey, raw }) {
  const title = roster.title || '';
  const head = msgs.length ? Number(msgs[msgs.length - 1].seq) || msgs.length : 0;
  const names = Object.keys(roster.members).filter((n) => roster.members[n] && typeof roster.members[n] === 'object');
  const transcripts = new Map(names.map((n) => [n, summarizeTranscript(appData, roster.members[n].conversation_id)]));
  const trKeys = names.map((n) => `${n}:${transcripts.get(n).key}`).join(',');
  const narratorName = pickNarrator(roster);
  const vf = readView(appData, id, dir, narratorName ? roster.members[narratorName] : null);
  const posted = postedFrames(roster, msgs);
  const pf = readCached(path.join(dir, 'plan.json'), VIEW_MAX_BYTES);
  let plan = null;
  if (pf.size >= 0 && !pf.tooLarge) {
    try {
      const v = JSON.parse(pf.text ?? '');
      if (v && typeof v === 'object' && !Array.isArray(v)) plan = v;
    } catch {}
  }
  const allowedFiles = allowedFilesOf(appData, vf.view.json);
  const now = Date.now();
  const failures = new Map(names.map((n) => [n, stepFailure(transcripts.get(n).summary, now)]));
  const stuckKeys = names.map((n) => {
    const f = failures.get(n);
    const mt = (transcripts.get(n).summary && transcripts.get(n).summary.mtime) || 0;
    return `${f ? f.kind : ''}${mt && now - mt > STUCK_MS ? 's' : ''}`;
  }).join(',');
  const etag = `${sourceKey}|${title}|${trKeys}|${vf.etag}|${pf.mtime}:${pf.size}|${Object.keys(allowedFiles).join('\0')}|${stuckKeys}`;

  const channels = channelRegistry(msgs);
  const { messages, posts, edges } = buildMessagesAndEdges(roster, names, msgs, channels);
  const members = buildMembersList(roster, names, msgs, head, channels, transcripts, failures, posts);
  const nm = narratorName ? members.find((m) => m.name === narratorName) : null;
  const narratorState = narratorStateOf(nm);

  return {
    id,
    title,
    appData,
    dir,
    etag,
    head,
    members,
    messages,
    ...(channels.length ? { channels } : {}),
    edges,
    narrator: nm ? {
      name: nm.name,
      conversation_id: nm.conversation_id,
      state: narratorState,
      reason: (nm.failure && nm.failure.kind) || '',
      detail: (nm.failure && nm.failure.text) || '',
      last_read_seq: nm.last_read_seq,
      transcriptMtime: nm.transcriptMtime,
    } : null,
    narratorState,
    view: vf.view,
    ...(plan ? { plan } : {}),
    ...(posted.length ? { frames: posted } : {}),
    builtinOverview: true,
    graphTab: true,
    rawTab: true,
    allowedFiles,
    urlHosts: getUrlHosts(),
    systemAttention: systemAttention(members, now),
    raw: { ...raw, view: vf.rawJson },
  };
}

function snapshot(appData, id) {
  const dir = swarmDir(appData, id);
  const membersFile = readCached(path.join(dir, 'members.json'));
  const boardFile = readCached(path.join(dir, 'board.jsonl'));
  return buildSnapshot(appData, id, dir, {
    roster: parseRoster(membersFile.text || '') || { title: '', members: {} },
    msgs: parseBoard(boardFile.text),
    sourceKey: `${membersFile.mtime}:${membersFile.size}|${boardFile.mtime}:${boardFile.size}`,
    raw: { members: membersFile.text || '', board: boardFile.text || '' },
  });
}

function readQueryParam(params, key) {
  if (!params) return '';
  if (typeof params.get === 'function') return String(params.get(key) || '');
  return params[key] == null ? '' : String(params[key]);
}

function handleApiSwarm(params) {
  const conv = readQueryParam(params, 'conversationId').trim();
  if (!conv || !ID_RE.test(conv)) return { conversationId: conv || null, swarm: null, member: null };
  const { appData, swarm, member } = resolveSwarm(conv);
  if (!swarm) return { conversationId: conv, swarm: null, member: null };
  const snap = snapshot(appData, swarm);
  const etag = `${swarm}|${member || ''}|${snap.etag}`;
  const reqEtag = readQueryParam(params, 'etag');
  if (reqEtag && reqEtag === etag) return { conversationId: conv, swarm, member, unchanged: true, etag };
  return { conversationId: conv, swarm, member, ...snap, ...unseenBy(snap, member), etag };
}

function handleApiFrame(params) {
  const conv = readQueryParam(params, 'conversationId').trim();
  const target = readQueryParam(params, 'path');
  if (!conv || !ID_RE.test(conv) || !target) return { ok: false, status: 404 };
  const extMatch = target.match(/\.[a-z]+$/i);
  const contentType = extMatch ? FRAME_EXT[extMatch[0].toLowerCase()] : '';
  if (!contentType) return { ok: false, status: 404 };
  const { appData, swarm } = resolveSwarm(conv);
  if (!swarm) return { ok: false, status: 404 };
  let brainReal;
  try {
    brainReal = fs.realpathSync(path.join(appData, 'brain'));
  } catch {
    return { ok: false, status: 404 };
  }
  const real = canonicalFile(target, brainReal);
  if (!real) return { ok: false, status: 404 };
  const dir = swarmDir(appData, swarm);
  const roster = rosterAt(appData, swarm);
  const narratorName = roster ? pickNarrator(roster) : null;
  const viewJson = readView(appData, swarm, dir, narratorName ? roster.members[narratorName] : null).view.json;
  const frames = Array.isArray(viewJson && viewJson.reel && viewJson.reel.frames) ? viewJson.reel.frames : [];
  const targetNorm = target.replace(/\\/g, '/');
  const matchFrame = (f) => f && typeof f.path === 'string' && (f.path === target || f.path.replace(/\\/g, '/') === targetNorm);
  let listed = frames.some(matchFrame);
  if (!listed) {
    const msgs = parseBoard(readCached(path.join(dir, 'board.jsonl')).text);
    listed = postedFrames(roster || { members: {} }, msgs).some(matchFrame);
  }
  if (!listed) return { ok: false, status: 404 };
  try {
    const st = fs.statSync(real);
    if (!st.isFile() || st.size > MAX_FRAME_BYTES) return { ok: false, status: 404 };
    return { ok: true, status: 200, contentType, buffer: fs.readFileSync(real), size: st.size };
  } catch {
    return { ok: false, status: 404 };
  }
}

function getSwarmSummary(convId) {
  const { appData, swarm } = resolveSwarm(convId);
  if (!swarm) return null;
  const dir = swarmDir(appData, swarm);
  const roster = rosterAt(appData, swarm);
  if (!roster) return null;
  let activeCount = 0;
  let waitingCount = 0;
  let memberCount = 0;
  let totalMemberCount = 0;
  for (const [name, m] of Object.entries(roster.members)) {
    if (!m || typeof m !== 'object') continue;
    totalMemberCount += 1;
    const cid = typeof m.conversation_id === 'string' ? m.conversation_id.trim() : '';
    const role = roleOf(name, m);
    if (m.killed || isRoleWorker(name, m) || role === 'coordinator' || name === 'coordinator' || cid === swarm || cid === convId) continue;
    memberCount += 1;
    const tr = summarizeTranscript(appData, m.conversation_id).summary;
    const st = statusOf(m, tr);
    if (st === 'working') activeCount += 1;
    else if (st === 'waiting') waitingCount += 1;
  }
  return {
    exists: true,
    id: swarm,
    title: roster.title || '',
    activeCount,
    waitingCount,
    memberCount,
    totalMemberCount,
    head: boardHeadOf(path.join(dir, 'board.jsonl')),
    hasPlan: fs.existsSync(path.join(dir, 'plan.json')),
  };
}

function getSwarmMembers(convId) {
  const { appData, swarm } = resolveSwarm(convId);
  if (!swarm) return null;
  const roster = rosterAt(appData, swarm);
  if (!roster) return null;
  const out = new Map();
  for (const [name, m] of Object.entries(roster.members)) {
    if (!m || typeof m !== 'object') continue;
    const cid = typeof m.conversation_id === 'string' ? m.conversation_id.trim() : '';
    const role = roleOf(name, m);
    if (!cid || role === 'coordinator' || name === 'coordinator' || cid === swarm || cid === convId) continue;
    const killed = Boolean(m.killed);
    const tr = killed ? null : summarizeTranscript(appData, cid).summary;
    out.set(cid, {
      name,
      role: role || 'worker',
      model: m.model || '',
      killed,
      status: killed ? 'killed' : statusOf(m, tr),
      activity: (tr && tr.activity) || '',
      lastReadSeq: Number(m.last_read_seq) || 0,
      wakeMode: m.wake_mode || '',
    });
  }
  return out;
}

// ---------------------------------------------------------------------------
// Dynamic read-only hosting of official swarm_board static files
// ---------------------------------------------------------------------------

const staticCache = new Map(); // filePath -> { key, body }

function serveIndexHtml() {
  const filePath = path.join(getSwarmBoardDir(), 'index.html');
  const f = readCached(filePath);
  if (f.size < 0 || f.text == null) {
    const body = [
      '<!DOCTYPE html>',
      '<html lang="zh-CN">',
      '<head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Swarm UI 不可用</title>',
      '<style>body{margin:0;padding:32px;font-family:system-ui,-apple-system,sans-serif;background:#0f1117;color:#e4e4e7;line-height:1.6}main{max-width:520px;margin:10vh auto;padding:24px;border-radius:12px;background:#171a23;border:1px solid rgba(255,255,255,.1)}h1{margin:0 0 8px;font-size:18px}p{margin:0;color:#a1a1aa;font-size:14px}</style>',
      '</head><body><main><h1>Swarm 看板资源未就绪</h1><p>未找到 Antigravity 内置 Swarm Board 目录，请确认 Antigravity 已安装或检查 AGY_SWARM_BOARD_DIR 配置。</p></main></body></html>',
    ].join('');
    return { status: 503, contentType: 'text/html; charset=utf-8', body };
  }
  const key = `index|${f.mtime}:${f.size}`;
  const hit = staticCache.get(filePath);
  if (hit && hit.key === key) {
    return { status: 200, contentType: 'text/html; charset=utf-8', body: hit.body };
  }
  const html = f.text
    .replace(/<link\b[^>]*https?:\/\/fonts\.(?:googleapis|gstatic)\.com[^>]*>\s*/gi, '')
    .replace(/\b(src|href)=(["'])\/(preload\.js|styles\.css|hive\.css|gif\.js|hive\.js|app\.js)\2/g, '$1=$2./$3$2');
  staticCache.set(filePath, { key, body: html });
  return { status: 200, contentType: 'text/html; charset=utf-8', body: html };
}

function serveStatic(fileName) {
  if (typeof fileName !== 'string' || !Object.prototype.hasOwnProperty.call(STATIC_WHITELIST, fileName)) {
    return null;
  }
  const filePath = path.join(getSwarmBoardDir(), fileName);
  const f = readCached(filePath);
  if (f.size < 0 || f.text == null) return null;
  const key = `${fileName}|${f.mtime}:${f.size}`;
  const hit = staticCache.get(filePath);
  if (hit && hit.key === key) {
    return { status: 200, contentType: STATIC_WHITELIST[fileName], body: hit.body };
  }
  let body = f.text;
  if (fileName === 'hive.js') {
    body = body
      .replace(/`\/api\/frame\?/g, '`${window.__SWARM_UI_BASE__||\'\'}/api/frame?')
      .replace(/f\.path\.startsWith\('\/'\)/g, '/^(\\/|[A-Za-z]:[\\\\/])/.test(f.path)');
  } else if (fileName === 'app.js') {
    body = body.replace(/'\/narrator_bootstrap\.js'/g, "'./narrator_bootstrap.js'");
  }
  staticCache.set(filePath, { key, body });
  return { status: 200, contentType: STATIC_WHITELIST[fileName], body };
}

const PRELOAD_JS = `(() => {
  const UI_BASE = location.pathname.replace(/\\/(?:index\\.html)?$/, '');
  window.__SWARM_UI_BASE__ = UI_BASE;

  const sp = new URLSearchParams(location.search);
  const urlToken = sp.get('token') || sp.get('t') || '';
  const readStore = (store, key) => { try { return store.getItem(key) || ''; } catch { return ''; } };
  const writeStore = (store, key, val) => { try { if (val) store.setItem(key, val); } catch {} };

  const rawConv = sp.get('conversationId') || '';
  if (rawConv) writeStore(sessionStorage, 'swarm:conversationId', rawConv);
  const conversationId = rawConv || readStore(sessionStorage, 'swarm:conversationId') || '';

  const FONT_SANS = '-apple-system, BlinkMacSystemFont, "SF Pro Text", "Segoe UI", "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", "Noto Sans CJK SC", sans-serif';
  const FONT_MONO = '"JetBrains Mono", "Cascadia Code", "SF Mono", ui-monospace, SFMono-Regular, Menlo, Consolas, monospace';
  const THEMES = {
    light: {
      '--background': '#FAF9F7', '--card': '#FFFFFF', '--secondary': '#F3F1EC', '--muted': '#F4F3EF',
      '--foreground': '#18181B', '--secondary-foreground': '#52525B', '--muted-foreground': '#71717A',
      '--placeholder': '#9CA3AF', '--border': 'rgba(15, 23, 42, 0.08)', '--card-border': 'rgba(15, 23, 42, 0.12)',
      '--primary': '#4F46E5', '--primary-foreground': '#FFFFFF', '--error': '#DC2626',
      '--font-family': FONT_SANS, '--editor-font-family': FONT_MONO,
    },
    dark: {
      '--background': '#0F1117', '--card': '#171A23', '--secondary': '#1D212D', '--muted': '#131620',
      '--foreground': '#E4E4E7', '--secondary-foreground': '#A1A1AA', '--muted-foreground': '#7F8491',
      '--placeholder': '#585D6A', '--border': 'rgba(255, 255, 255, 0.09)', '--card-border': 'rgba(255, 255, 255, 0.14)',
      '--primary': '#6366F1', '--primary-foreground': '#FFFFFF', '--error': '#F87171',
      '--font-family': FONT_SANS, '--editor-font-family': FONT_MONO,
    },
  };

  function applyTheme(theme) {
    const mode = theme === 'dark' ? 'dark' : 'light';
    const root = document.documentElement;
    const tokens = THEMES[mode];
    for (const k of Object.keys(tokens)) root.style.setProperty(k, tokens[k]);
    root.style.colorScheme = mode;
    root.dataset.theme = mode;
    writeStore(sessionStorage, 'swarm:theme', mode);
  }

  const initTheme = sp.get('theme')
    || readStore(sessionStorage, 'swarm:theme')
    || (window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light');
  applyTheme(initTheme);

  window.addEventListener('message', (ev) => {
    if (ev.origin !== location.origin) return;
    if (window.parent && ev.source !== window.parent) return;
    const msg = ev.data;
    if (msg && typeof msg === 'object' && msg.type === 'swarm:set-theme' && (msg.theme === 'dark' || msg.theme === 'light')) {
      applyTheme(msg.theme);
    }
  });

  function rewriteUrl(input) {
    const s = String(input || '');
    if (/^https?:\\/\\//i.test(s)) return s;
    if (s.startsWith('/')) return UI_BASE + s;
    if (s.startsWith('./')) return UI_BASE + '/' + s.slice(2);
    return UI_BASE + '/' + s;
  }

  window.sidecar = {
    conversationId,
    fetch(input, init) {
      const url = rewriteUrl(input);
      const opts = Object.assign({ credentials: 'same-origin' }, init || {});
      opts.credentials = 'same-origin';
      if (urlToken) {
        const hdrs = new Headers(opts.headers || undefined);
        if (!hdrs.has('x-agy-token') && !hdrs.has('authorization')) hdrs.set('x-agy-token', urlToken);
        opts.headers = hdrs;
      }
      return window.fetch(url, opts);
    },
    ui: {
      toggleConversation(convId) {
        try {
          if (window.parent && window.parent !== window) {
            window.parent.postMessage({ type: 'swarm:open-conversation', conversationId: String(convId || '') }, location.origin);
          }
        } catch {}
      },
      toggleAuxPane(opts) {
        try {
          if (window.parent && window.parent !== window) {
            window.parent.postMessage({ type: 'swarm:open-file', uri: String((opts && opts.uri) || '') }, location.origin);
          }
        } catch {}
      },
    },
  };
})();
`;

function servePreloadJs() {
  return PRELOAD_JS;
}

function clearCaches() {
  fileCache.clear();
  boardHeadCache.clear();
  transcriptCache.clear();
  viewJsonCache.clear();
  staticCache.clear();
  swarmDirs = { builtAt: 0, dirsKey: '', list: [] };
}

module.exports = {
  findAppDataDirs,
  getSwarmBoardDir,
  resolveSwarm,
  handleApiSwarm,
  handleApiFrame,
  getSwarmSummary,
  getSwarmMembers,
  serveIndexHtml,
  serveStatic,
  servePreloadJs,
  summarizeTranscript,
  mentionsOf,
  channelRegistry,
  channelAddressees,
  visibleUnread,
  readView,
  systemAttention,
  postedFrames,
  canonicalFile,
  clearCaches,
};
