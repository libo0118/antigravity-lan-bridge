'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { Readable } = require('node:stream');
const http = require('node:http');

const {
  formatUploadSize,
  initChunkUpload,
  appendChunkUpload,
  completeChunkUpload,
  abortChunkUpload,
  normalizeUploadedFiles,
  UPLOAD_TICKETS,
  UPLOAD_TICKET_TTL_MS,
  UPLOAD_TICKET_MAX_LIFE_MS,
  issueUploadTicket,
  verifyUploadTicket,
  isUploadTicketRoute,
  handleV2Route,
  handle,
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

test('uploadTicket: issueUploadTicket / verifyUploadTicket 滑动续期、最大生命周期与清理', () => {
  UPLOAD_TICKETS.clear();
  const issued = issueUploadTicket();
  assert.match(issued.ticket, /^[a-f0-9]{64}$/);
  assert.equal(issued.chunkSize, 4 * 1024 * 1024);
  assert.equal(typeof issued.maxBytes, 'number');
  assert.ok(UPLOAD_TICKETS.has(issued.ticket));

  const rec = UPLOAD_TICKETS.get(issued.ticket);
  assert.equal(rec.maxExpiresAt - rec.createdAt, UPLOAD_TICKET_MAX_LIFE_MS);

  // touch=false 不延长 expiresAt
  const prevExp = rec.expiresAt - 5000;
  rec.expiresAt = prevExp;
  const rNoTouch = verifyUploadTicket(issued.ticket, { touch: false });
  assert.ok(rNoTouch);
  assert.equal(rNoTouch.expiresAt, prevExp);

  // touch=true 滑动延长，但不超过 maxExpiresAt
  const rTouch = verifyUploadTicket(issued.ticket, { touch: true });
  assert.ok(rTouch);
  assert.ok(rTouch.expiresAt > prevExp);
  assert.ok(rTouch.expiresAt <= rTouch.maxExpiresAt);

  // maxExpiresAt 截断保护
  rec.maxExpiresAt = Date.now() + 1000;
  const rCapped = verifyUploadTicket(issued.ticket, { touch: true });
  assert.ok(rCapped);
  assert.equal(rCapped.expiresAt, rec.maxExpiresAt);

  // 过期后 verify 返回 null 并删除
  rec.expiresAt = Date.now() - 1;
  assert.equal(verifyUploadTicket(issued.ticket), null);
  assert.equal(UPLOAD_TICKETS.has(issued.ticket), false);

  // issueUploadTicket 会清理已过期票据
  UPLOAD_TICKETS.set('stale-ticket', {
    ticket: 'stale-ticket',
    createdAt: Date.now() - UPLOAD_TICKET_TTL_MS,
    expiresAt: Date.now() - 10,
    maxExpiresAt: Date.now() + 10000,
  });
  const issued2 = issueUploadTicket();
  assert.equal(UPLOAD_TICKETS.has('stale-ticket'), false);
  UPLOAD_TICKETS.delete(issued2.ticket);
});

test('isUploadTicketRoute 仅允许 6 个上传端点，严格拒绝其他路由', () => {
  assert.equal(isUploadTicketRoute('GET', '/api/v2/uploads/ping'), true);
  assert.equal(isUploadTicketRoute('POST', '/api/v2/uploads'), true);
  assert.equal(isUploadTicketRoute('POST', '/api/v2/uploads/init'), true);
  assert.equal(isUploadTicketRoute('POST', '/api/v2/uploads/abcd1234ef56/chunk'), true);
  assert.equal(isUploadTicketRoute('POST', '/api/v2/uploads/abcd_1234-ef/complete'), true);
  assert.equal(isUploadTicketRoute('DELETE', '/api/v2/uploads/abcd1234ef56'), true);

  // 禁止签发套娃及非上传端点
  assert.equal(isUploadTicketRoute('POST', '/api/v2/uploads/ticket'), false);
  assert.equal(isUploadTicketRoute('GET', '/api/v2/uploads/init'), false);
  assert.equal(isUploadTicketRoute('DELETE', '/api/v2/uploads/ticket'), false);
  assert.equal(isUploadTicketRoute('POST', '/api/v2/uploads/short/chunk'), false);
  assert.equal(isUploadTicketRoute('GET', '/api/v2/quota'), false);
  assert.equal(isUploadTicketRoute('POST', '/remote/action'), false);
  assert.equal(isUploadTicketRoute('GET', '/remote/session'), false);
});

test('handle 与 handleV2Route: X-Upload-Ticket 绕过 originSecret 完成 ping->init->chunk->complete 且严守 CIDR/路由隔离', async t => {
  UPLOAD_TICKETS.clear();
  const cfg = {
    allowCidrs: ['127.0.0.1/32', '192.168.0.0/16'],
    denyCidrs: [],
    security: {
      trustedProxies: ['127.0.0.1'],
      requireOriginSecret: true,
      originSecret: 'test-origin-secret-123',
    },
  };

  // 1) POST /api/v2/uploads/ticket 权限与防套娃校验
  const mockJsonCall = async (method, route, session, headers = {}) => {
    let status = 0;
    let bodyText = '';
    const req = { method, url: route, headers, socket: { remoteAddress: '127.0.0.1' } };
    const res = {
      req,
      writeHead(code) { status = code; },
      end(buf) { bodyText = String(buf || ''); },
    };
    await handleV2Route(req, res, cfg, route, new URL(`http://localhost${route}`), session);
    return { status, body: bodyText ? JSON.parse(bodyText) : null };
  };

  const roRes = await mockJsonCall('POST', '/api/v2/uploads/ticket', { role: 'readonly', csrf: 'c1' }, { 'x-csrf-token': 'c1' });
  assert.equal(roRes.status, 403);

  const nestedRes = await mockJsonCall('POST', '/api/v2/uploads/ticket', { role: 'upload_ticket', ticketOnly: true, csrf: '' });
  assert.equal(nestedRes.status, 403);

  const badCsrf = await mockJsonCall('POST', '/api/v2/uploads/ticket', { role: 'full', csrf: 'c1' }, { 'x-csrf-token': 'wrong' });
  assert.equal(badCsrf.status, 403);

  const quotaTicketRes = await mockJsonCall('GET', '/api/v2/quota', { role: 'upload_ticket', ticketOnly: true, csrf: '' });
  assert.equal(quotaTicketRes.status, 403);

  const issuedRes = await mockJsonCall('POST', '/api/v2/uploads/ticket', { role: 'full', csrf: 'c1' }, { 'x-csrf-token': 'c1' });
  assert.equal(issuedRes.status, 200);
  assert.equal(issuedRes.body.status, 'ok');
  const ticket = issuedRes.body.ticket;
  assert.match(ticket, /^[a-f0-9]{64}$/);
  t.after(() => UPLOAD_TICKETS.delete(ticket));

  // 2) 公网 IP 即使带有效票据也必须被 cidrAllowed 拦截
  {
    let status = 0;
    const req = {
      method: 'GET',
      url: '/api/v2/uploads/ping',
      headers: { 'x-upload-ticket': ticket },
      socket: { remoteAddress: '8.8.8.8' },
    };
    const res = { req, writeHead(c) { status = c; }, end() {} };
    await handle(req, res, { ...cfg, security: { ...cfg.security, trustedProxies: [] } });
    assert.equal(status, 403);
  }

  // 3) 真实 HTTP 服务全链路测试（带 x-forwarded-for 触发 requireOriginSecret）
  const srv = http.createServer((req, res) => handle(req, res, cfg));
  await new Promise(resolve => srv.listen(0, '127.0.0.1', resolve));
  t.after(() => srv.close());
  const { port } = srv.address();
  const baseUrl = `http://127.0.0.1:${port}`;

  // 无效票据 ping -> 401
  const badPing = await fetch(`${baseUrl}/api/v2/uploads/ping`, {
    headers: { 'x-forwarded-for': '192.168.10.50', 'x-upload-ticket': 'invalid-ticket' },
  });
  assert.equal(badPing.status, 401);

  // 未带票据且无 originSecret -> 403
  const noTicketPing = await fetch(`${baseUrl}/api/v2/uploads/ping`, {
    headers: { 'x-forwarded-for': '192.168.10.50' },
  });
  assert.equal(noTicketPing.status, 403);

  // 有效票据 ping -> 200 (绕过 originSecret & sid)
  const okPing = await fetch(`${baseUrl}/api/v2/uploads/ping`, {
    headers: { 'x-forwarded-for': '192.168.10.50', 'x-upload-ticket': ticket },
  });
  assert.equal(okPing.status, 200);
  const pingJson = await okPing.json();
  assert.deepEqual(pingJson, { status: 'ok', uploadTicket: true, chunkSize: 4 * 1024 * 1024 });

  // 有效票据禁止访问非上传路由（即使带 x-upload-ticket 仍被 originSecret/session 拦截）
  const denyOther = await fetch(`${baseUrl}/api/v2/quota`, {
    headers: { 'x-forwarded-for': '192.168.10.50', 'x-upload-ticket': ticket },
  });
  assert.equal(denyOther.status, 403);

  const denyNested = await fetch(`${baseUrl}/api/v2/uploads/ticket`, {
    method: 'POST',
    headers: { 'x-forwarded-for': '192.168.10.50', 'x-upload-ticket': ticket },
  });
  assert.equal(denyNested.status, 403);

  // 完整直传链路：init -> chunk -> complete（免 originSecret、免 sid、免 CSRF）
  const payload = Buffer.from('LAN-DIRECT-UPLOAD-PAYLOAD-0123456789');
  const initResp = await fetch(`${baseUrl}/api/v2/uploads/init`, {
    method: 'POST',
    headers: {
      'x-forwarded-for': '192.168.10.50',
      'x-upload-ticket': ticket,
      'content-type': 'application/json',
    },
    body: JSON.stringify({ name: 'lan-direct.bin', mime: 'application/octet-stream', size: payload.length }),
  });
  assert.equal(initResp.status, 200);
  const initJson = await initResp.json();
  assert.ok(initJson.uploadId);

  const chunkResp = await fetch(`${baseUrl}/api/v2/uploads/${initJson.uploadId}/chunk?offset=0`, {
    method: 'POST',
    headers: {
      'x-forwarded-for': '192.168.10.50',
      'x-upload-ticket': ticket,
      'content-type': 'application/octet-stream',
    },
    body: payload,
  });
  assert.equal(chunkResp.status, 200);
  const chunkJson = await chunkResp.json();
  assert.equal(chunkJson.received, payload.length);

  const compResp = await fetch(`${baseUrl}/api/v2/uploads/${initJson.uploadId}/complete`, {
    method: 'POST',
    headers: {
      'x-forwarded-for': '192.168.10.50',
      'x-upload-ticket': ticket,
      'content-type': 'application/json',
    },
    body: '{}',
  });
  assert.equal(compResp.status, 200);
  const compJson = await compResp.json();
  assert.equal(compJson.status, 'ok');
  assert.ok(compJson.file && compJson.file.path);
  t.after(() => { try { fs.unlinkSync(compJson.file.path); } catch {} });
  assert.deepEqual(fs.readFileSync(compJson.file.path), payload);

  // DELETE /api/v2/uploads/:id 通过票据清理未完成分片
  const init2 = await (await fetch(`${baseUrl}/api/v2/uploads/init`, {
    method: 'POST',
    headers: { 'x-upload-ticket': ticket, 'content-type': 'application/json' },
    body: JSON.stringify({ name: 'abort-lan.bin', mime: 'application/octet-stream', size: 1024 }),
  })).json();
  const delResp = await fetch(`${baseUrl}/api/v2/uploads/${init2.uploadId}`, {
    method: 'DELETE',
    headers: { 'x-upload-ticket': ticket },
  });
  assert.equal(delResp.status, 200);
});

test('studio-app.js: __aiHubNativeUpload 契约、票据请求、局域网直传 UI 与回落逻辑完整', () => {
  assert.doesNotThrow(() => new Function(appSrc));
  assert.match(appSrc, /function getNativeUploadBridge\(\)/);
  assert.match(appSrc, /window\.__aiHubNativeUpload/);
  assert.match(appSrc, /window\.top\.__aiHubNativeUpload/);
  assert.match(appSrc, /function getEmbedHostId\(\)/);
  assert.match(appSrc, /function getAiHubApiPrefix\(\)/);
  assert.match(appSrc, /function requestLanUploadTicket\(\)/);
  assert.match(appSrc, /\/antigravity\/upload-ticket/);
  assert.match(appSrc, /ai_hub_jwt/);
  assert.match(appSrc, /async function tryNativeLanUpload\(/);
  assert.match(appSrc, /ev\.data[\s\S]{0,80}aihub:native-upload/);
  assert.match(appSrc, /bridge\.startLanUpload\(/);
  assert.match(appSrc, /bridge\.cancelLanUpload\(/);
  assert.match(appSrc, /probe_failed/);
  assert.match(appSrc, /detail\.fallback === true/);
  assert.match(appSrc, /局域网直传/);
});
