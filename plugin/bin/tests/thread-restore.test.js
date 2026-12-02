'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const APP_JS_PATH = path.resolve(__dirname, '../../web/studio-app.js');

test('studio-app.js 语法有效且包含刷新保持最后会话的完整契约', () => {
  const src = fs.readFileSync(APP_JS_PATH, 'utf8');
  new vm.Script(src, { filename: 'studio-app.js' });

  // 按 BASE 隔离 localStorage key，且 syncThreadUrl 在嵌入模式下保持只读
  assert.match(src, /function\s+lastThreadStorageKey\(\)\s*\{\s*return\s*`agy_last_thread_id:\$\{BASE\s*\|\|\s*'\/'\}`;\s*\}/);
  assert.match(src, /function\s+syncThreadUrl\(id\)\s*\{\s*if\s*\(isAiHubEmbed\(\)/);
  assert.match(src, /history\.replaceState\(null,\s*'',\s*nextUrl\)/);

  // openThread 持久化当前会话并记录恢复状态
  assert.match(src, /S\.threadId\s*=\s*id;\s*S\.restoringThreadId\s*=\s*opts\.isRestore\s*\?\s*id\s*:\s*'';\s*persistActiveThreadId\(id\);/);

  // applyThreadSnapshot 成功后清除恢复标记
  assert.match(src, /if\s*\(thread\.id\s*&&\s*thread\.id\s*===\s*S\.restoringThreadId\)\s*\{\s*S\.restoringThreadId\s*=\s*'';/);

  // enterApp 优先使用 explicitThread -> readSavedThreadId() -> autoSelectFirst
  assert.match(
    src,
    /const\s+explicitThread\s*=\s*normalizeThreadId\(deepThread\);\s*const\s+savedThread\s*=\s*explicitThread\s*\?\s*''\s*:\s*readSavedThreadId\(\);\s*const\s+targetThread\s*=\s*explicitThread\s*\|\|\s*savedThread;[\s\S]*await\s+fetchThreads\(\{\s*autoSelectFirst:\s*!targetThread,\s*silent:\s*true\s*\}\);\s*if\s*\(targetThread\)\s*openThread\(targetThread,\s*\{\s*isRestore:\s*true\s*\}\);/
  );

  // 410 / disconnected 失效会话回退与 handleLogout 清理
  assert.match(src, /if\s*\(err\.status\s*===\s*410\)\s*\{[\s\S]*if\s*\(recoverFromUnavailableThread\(id\)\)\s*return\s+null;/);
  assert.match(src, /msg\.type\s*===\s*'disconnected'[\s\S]*if\s*\(recoverFromUnavailableThread\(id\)\)\s*return;/);
  assert.match(src, /function\s+handleLogout\(\)[\s\S]*clearPersistedThreadId\(''\)/);
});

test('会话恢复与 URL 同步核心逻辑行为验证（沙箱模拟）', () => {
  const src = fs.readFileSync(APP_JS_PATH, 'utf8');
  const m = src.match(/const VALID_THREAD_ID_RE =[\s\S]*?function recoverFromUnavailableThread\(id\)\s*\{[\s\S]*?\n  \}/);
  assert.ok(m, '应能提取会话持久化辅助函数');

  const store = new Map();
  const opened = [];
  const replacedUrls = [];
  let embedMode = false;
  let currentBase = '/agy';
  const loc = {
    href: 'https://example.com/agy/?foo=1#top',
    pathname: '/agy/',
    search: '?foo=1',
    hash: '#top',
  };

  const sandbox = {
    URL,
    URLSearchParams,
    get BASE() { return currentBase; },
    isAiHubEmbed: () => embedMode,
    lsGet: (k, fb = '') => (store.has(k) ? store.get(k) : fb),
    lsSet: (k, v) => store.set(k, v),
    lsDel: k => store.delete(k),
    location: loc,
    history: {
      replaceState: (_s, _t, nextUrl) => {
        replacedUrls.push(nextUrl);
        const u = new URL(nextUrl, 'https://example.com');
        loc.href = u.href;
        loc.pathname = u.pathname;
        loc.search = u.search;
        loc.hash = u.hash;
      },
    },
    S: {
      restoringThreadId: '',
      thread: null,
      threads: [
        { id: 'thr-old', updatedAt: '2026-12-01T00:00:00Z' },
        { id: 'thr-newest', updatedAt: '2026-12-02T00:00:00Z' },
        { id: 'thr-gone', updatedAt: '2026-12-02T01:00:00Z' },
      ],
    },
    openThread: id => opened.push(id),
  };

  vm.runInNewContext(
    `${m[0]}; this.exports = { normalizeThreadId, lastThreadStorageKey, readSavedThreadId, persistActiveThreadId, clearPersistedThreadId, recoverFromUnavailableThread };`,
    sandbox
  );
  const api = sandbox.exports;

  // 非法 ID 不写入
  api.persistActiveThreadId('../bad-id');
  assert.equal(api.readSavedThreadId(), '');

  // 正常写入：同时更新 BASE 隔离 key 与 URL ?thread=（保留 foo=1 与 #top）
  api.persistActiveThreadId('thr-old');
  assert.equal(store.get('agy_last_thread_id:/agy'), 'thr-old');
  assert.equal(api.readSavedThreadId(), 'thr-old');
  assert.equal(replacedUrls.at(-1), '/agy/?foo=1&thread=thr-old#top');

  // 不同 BASE 互不串扰
  currentBase = '/ai/embed/host-a';
  assert.equal(api.readSavedThreadId(), '');
  embedMode = true;
  api.persistActiveThreadId('thr-embed');
  assert.equal(store.get('agy_last_thread_id:/ai/embed/host-a'), 'thr-embed');
  // embed 模式下不改写 URL
  assert.equal(replacedUrls.at(-1), '/agy/?foo=1&thread=thr-old#top');

  // 恢复失效会话时自动清除持久化并回退到最新有效会话
  embedMode = false;
  currentBase = '/agy';
  api.persistActiveThreadId('thr-gone');
  sandbox.S.restoringThreadId = 'thr-gone';
  sandbox.S.thread = null;
  const recovered = api.recoverFromUnavailableThread('thr-gone');
  assert.equal(recovered, true);
  assert.equal(api.readSavedThreadId(), '');
  assert.equal(loc.search, '?foo=1');
  assert.deepEqual(opened, ['thr-newest']);
});
