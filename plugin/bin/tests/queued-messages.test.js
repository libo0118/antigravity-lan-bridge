'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { createQueuedMessageStore } = require('../queued-messages');
const { sanitizeUploadFilename, sendUserMessage } = require('../agy-bridge');

// 1x1 透明 PNG
const PNG_1X1 = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=';

test('createQueuedMessageStore 支持排队持久化、图片落盘与读取、编辑与删除清理', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-queued-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const store = createQueuedMessageStore({ dataDir: dir });
  const r1 = store.enqueue('tid-1', {
    text: '邮件那个未读清掉了 还有数字',
    images: [{ name: 'mail.png', mime: 'image/png', dataUrl: PNG_1X1 }],
    model: 'gemini-4-neon',
    effort: 'high',
    permissionMode: 'full-access',
  });
  assert.equal(r1.items.length, 1);
  assert.equal(r1.item.text, '邮件那个未读清掉了 还有数字');
  assert.equal(r1.item.images.length, 1);
  assert.match(r1.item.images[0].url, /\/api\/v2\/threads\/tid-1\/queue\/qm_.*\/image\/0$/);

  // 可读取图片二进制
  const imgFile = store.getImageFile('tid-1', r1.item.id, 0);
  assert.ok(imgFile && imgFile.buf.length > 10);
  assert.equal(imgFile.mime, 'image/png');

  // 新建 store 实例可从磁盘完整恢复
  const reloaded = createQueuedMessageStore({ dataDir: dir });
  reloaded.load();
  const list = reloaded.listPublic('tid-1');
  assert.equal(list.length, 1);
  assert.equal(list[0].text, '邮件那个未读清掉了 还有数字');

  // 编辑文本保留图片
  const edited = reloaded.update('tid-1', r1.item.id, { text: '邮件未读红点还在，帮忙查一下' });
  assert.equal(edited.item.text, '邮件未读红点还在，帮忙查一下');
  assert.equal(edited.item.images.length, 1);

  // 删除后同时清理落盘图片文件
  const mediaDir = path.join(dir, 'queued-media');
  assert.equal(fs.readdirSync(mediaDir).length, 1);
  const removed = reloaded.remove('tid-1', r1.item.id);
  assert.equal(removed.items.length, 0);
  assert.equal(fs.readdirSync(mediaDir).length, 0);
});

test('立即发送与 Agent 空闲自动派发按 FIFO 执行，失败时回滚保留不丢消息', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-queued-dispatch-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  let now = 10_000;
  const store = createQueuedMessageStore({ dataDir: dir, now: () => now, graceMs: 1500 });
  const a = store.enqueue('tid-2', { text: '第一条后续', images: [{ name: 'a.png', mime: 'image/png', dataUrl: PNG_1X1 }] });
  const b = store.enqueue('tid-2', { text: '第二条后续' });

  // 1) 刚入队在宽限期内或 Agent 仍在运行 → 不自动派发
  const sent = [];
  await store.tickAutoDispatch({
    isThreadReadyForFollowup: async () => true,
    sendFn: async (tid, text, opts) => { sent.push({ tid, text, imgCount: (opts.images || []).length }); return { ok: true }; },
  });
  assert.equal(sent.length, 0);

  // 2) 超过宽限期且 Agent 仍忙 → 仍不派发
  now += 2000;
  await store.tickAutoDispatch({
    isThreadReadyForFollowup: async () => false,
    sendFn: async (tid, text) => { sent.push({ tid, text }); return { ok: true }; },
  });
  assert.equal(sent.length, 0);

  // 3) Agent 空闲 → 自动只派发队头第一条（FIFO，带完整图片）
  await store.tickAutoDispatch({
    isThreadReadyForFollowup: async () => true,
    sendFn: async (tid, text, opts) => { sent.push({ tid, text, imgCount: (opts.images || []).length }); return { ok: true }; },
  });
  assert.equal(sent.length, 1);
  assert.equal(sent[0].text, '第一条后续');
  assert.equal(sent[0].imgCount, 1);
  assert.equal(store.listPublic('tid-2').length, 1);
  assert.equal(store.listPublic('tid-2')[0].id, b.item.id);

  // 4) 对第二条点「立即发送」但发送失败 → 自动回滚回队列并记录 error，绝不丢消息
  await assert.rejects(
    store.dispatchItem('tid-2', b.item.id, async () => { throw new Error('LS busy'); }, { isAuto: false }),
    /LS busy/
  );
  const afterFail = store.listPublic('tid-2');
  assert.equal(afterFail.length, 1);
  assert.equal(afterFail[0].text, '第二条后续');
  assert.equal(afterFail[0].error, 'LS busy');

  // 5) 再次点击「立即发送」成功 → 队列清空
  const okRes = await store.dispatchItem('tid-2', b.item.id, async (tid, text) => {
    sent.push({ tid, text });
    return { ok: true };
  }, { isAuto: false });
  assert.equal(okRes.items.length, 0);
  assert.equal(sent.length, 2);
  assert.equal(sent[1].text, '第二条后续');
});

test('通用文件附件：支持 zip 等任意文件名清洗、队列透传与 sendUserMessage 路径附带', async t => {
  assert.equal(sanitizeUploadFilename('../../测试 日志<1>.zip'), '测试 日志_1_.zip');
  assert.equal(sanitizeUploadFilename('archive.tar.gz'), 'archive.tar.gz');

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-qfile-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const store = createQueuedMessageStore({ dataDir: dir });
  const fakeZip = { name: 'logs.zip', mime: 'application/zip', size: 204800, path: '/tmp/fake-logs.zip' };
  const q = store.enqueue('tid-file', { text: '', files: [fakeZip] });
  assert.equal(q.item.files.length, 1);
  assert.equal(q.item.files[0].name, 'logs.zip');

  const calls = [];
  await store.dispatchItem('tid-file', q.item.id, async (tid, text, opts) => {
    calls.push({ tid, text, files: opts.files });
    return { ok: true };
  });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].files.length, 1);
  assert.equal(calls[0].files[0].name, 'logs.zip');

  // 确认 studio.html 已移除 accept="image/*" 与 hidden，支持任意文件选择
  const html = fs.readFileSync(path.join(__dirname, '..', '..', 'web', 'studio.html'), 'utf8');
  assert.match(html, /id="file-input"[^>]*class="sr-file-input"/);
  assert.doesNotMatch(html, /id="file-input"[^>]*accept="image\/\*"/);
});
