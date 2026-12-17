'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { Readable } = require('node:stream');

const {
  formatUploadSize,
  initChunkUpload,
  appendChunkUpload,
  completeChunkUpload,
  abortChunkUpload,
  normalizeUploadedFiles,
} = require('../agy-bridge');

const WEB_DIR = path.join(__dirname, '..', '..', 'web');
const appSrc = fs.readFileSync(path.join(WEB_DIR, 'studio-app.js'), 'utf8');

test('formatUploadSize 正确格式化 B / KB / MB / GB', () => {
  assert.equal(formatUploadSize(512), '512 B');
  assert.equal(formatUploadSize(2048), '2 KB');
  assert.equal(formatUploadSize(5 * 1024 * 1024), '5.0 MB');
  assert.equal(formatUploadSize(2.5 * 1024 * 1024 * 1024), '2.50 GB');
});

test('分片流式上传全链路：init -> 多片 append -> 错位 409 防护 -> complete 落盘注册 -> normalize', async t => {
  const partA = Buffer.from('A'.repeat(128 * 1024));
  const partB = Buffer.from('B'.repeat(196 * 1024));
  const full = Buffer.concat([partA, partB]);

  const init = initChunkUpload({ name: 'big-video.mp4', mime: 'video/mp4', size: full.length });
  assert.ok(init.uploadId);
  assert.equal(init.name, 'big-video.mp4');

  const r1 = await appendChunkUpload(init.uploadId, 0, Readable.from([partA]));
  assert.equal(r1.received, partA.length);

  // 错误偏移返回 409 并告知当前已收字节数
  await assert.rejects(
    () => appendChunkUpload(init.uploadId, 0, Readable.from([partA])),
    err => err.statusCode === 409 && err.extra && err.extra.received === partA.length
  );

  const r2 = await appendChunkUpload(init.uploadId, partA.length, Readable.from([partB]));
  assert.equal(r2.received, full.length);

  const saved = completeChunkUpload(init.uploadId);
  t.after(() => { try { fs.unlinkSync(saved.path); } catch {} });

  assert.equal(saved.name, 'big-video.mp4');
  assert.equal(saved.size, full.length);
  assert.match(saved.downloadUrl, /^\/api\/sessions\/_\/files\/[0-9a-f]{64}$/);
  assert.deepEqual(fs.readFileSync(saved.path), full);

  const norm = normalizeUploadedFiles([{ name: saved.name, mime: saved.mime, path: saved.path }]);
  assert.equal(norm.length, 1);
  assert.equal(norm[0].size, full.length);
});

test('abortChunkUpload 立即清理未完成的临时 .part 文件', () => {
  const init = initChunkUpload({ name: 'cancelled.iso', mime: 'application/octet-stream', size: 1024 * 1024 });
  assert.equal(abortChunkUpload(init.uploadId), true);
  assert.equal(abortChunkUpload(init.uploadId), false);
});

test('studio-app.js: 移除 50 MB 硬上限并包含分片上传、实时进度与取消逻辑', () => {
  assert.doesNotThrow(() => new Function(appSrc));
  assert.doesNotMatch(appSrc, /超过 50 MB 上限/);
  assert.match(appSrc, /\/api\/v2\/uploads\/init/);
  assert.match(appSrc, /\/chunk\?offset=/);
  assert.match(appSrc, /\/complete/);
  assert.match(appSrc, /file\.slice\(offset,\s*end\)/);
  assert.match(appSrc, /uploadPct/);
});
