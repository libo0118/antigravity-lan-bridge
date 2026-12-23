'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const agyBridge = require('../agy-bridge');
const { createThread, remoteCreate, normalizeUploadedFiles } = agyBridge;

test('createThread 与 remoteCreate 支持仅文件或图文混排创建首条消息', async t => {
  const dataUploads = agyBridge.uploadsDir();
  fs.mkdirSync(dataUploads, { recursive: true });
  const tempFile = path.join(dataUploads, `test-upload-${Date.now()}.txt`);
  fs.writeFileSync(tempFile, 'hello new chat upload\n', 'utf8');
  t.after(() => { try { fs.unlinkSync(tempFile); } catch {} });

  const normalized = normalizeUploadedFiles([
    { name: 'report.txt', mime: 'text/plain', size: 22, path: tempFile },
    { name: 'escape.txt', mime: 'text/plain', size: 10, path: '/etc/passwd' },
  ]);
  assert.equal(normalized.length, 1);
  assert.equal(normalized[0].name, 'report.txt');
  assert.equal(normalized[0].path, path.resolve(tempFile));

  const calls = [];
  const cfg = {
    languageServer: { httpsPort: 1, csrfToken: 'test' },
    _lsRpc: async (method, body) => {
      calls.push({ method, body });
      if (method === 'GetAvailableModels') return { models: {} };
      return {};
    },
  };

  // 1) 仅上传文件、不填文字时，不应跳过首条消息
  const rOnlyFile = await createThread(cfg, {
    model: 'gemini-4-hydrogen-high',
    files: [{ name: 'report.txt', mime: 'text/plain', size: 22, path: tempFile }],
  });
  assert.ok(rOnlyFile.id);
  assert.ok(calls.some(c => c.method === 'StartCascade'));
  const send1 = calls.find(c => c.method === 'SendUserCascadeMessage');
  assert.ok(send1, '仅文件新建对话也应触发 SendUserCascadeMessage');
  assert.match(send1.body.items[0].text, /请查看附带的文件/);
  assert.ok(send1.body.items[0].text.includes(path.resolve(tempFile)));

  // 2) remoteCreate 仅图片无文字时，firstTurn 应为 accepted 且发送 media
  calls.length = 0;
  let respStatus = 0;
  let respJson = null;
  const fakeRes = {
    writeHead(st) { respStatus = st; },
    end(buf) { respJson = JSON.parse(String(buf)); },
  };
  const tinyPngB64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';
  await remoteCreate(fakeRes, cfg, {
    model: 'gemini-4-hydrogen-high',
    images: [{ name: 'dot.png', mime: 'image/png', dataUrl: `data:image/png;base64,${tinyPngB64}` }],
    files: [{ name: 'report.txt', mime: 'text/plain', size: 22, path: tempFile }],
  });
  assert.equal(respStatus, 200);
  assert.equal(respJson.firstTurn, 'accepted');
  const send2 = calls.find(c => c.method === 'SendUserCascadeMessage');
  assert.ok(send2, '图片+文件新建对话应触发 SendUserCascadeMessage');
  assert.equal(Array.isArray(send2.body.media), true);
  assert.equal(send2.body.media.length, 1);
  assert.ok(send2.body.items[0].text.includes('report.txt'));

  // 清理生成的上传图片副本
  for (const m of send2.body.media) {
    if (m && m.uri) {
      try { fs.unlinkSync(m.uri); } catch {}
    }
  }
});

test('studio-app.js 与 agy-bridge.js 新建对话上传链路接线完整', () => {
  const bridgeSrc = fs.readFileSync(path.join(__dirname, '..', 'agy-bridge.js'), 'utf8');
  const appSrc = fs.readFileSync(path.join(__dirname, '..', '..', 'web', 'studio-app.js'), 'utf8');

  // 后端 /remote/create 放宽至 16MB 以承载首条消息图片/附件
  assert.match(bridgeSrc, /route === '\/remote\/create'[\s\S]{0,400}readBody\(req,\s*16\s*<<\s*20\)/);

  // 前端新建会话弹窗支持选择、拖拽、粘贴附件及发送 images/files
  assert.match(appSrc, /id="nc-attachments"/);
  assert.match(appSrc, /id="nc-btn-attach"/);
  assert.match(appSrc, /id="nc-file-input"/);
  assert.match(appSrc, /promptEl\.addEventListener\('paste'/);
  assert.match(appSrc, /form\.addEventListener\('drop'/);
  assert.match(appSrc, /if \(images\.length\) payload\.images = images;/);
  assert.match(appSrc, /if \(files\.length\) payload\.files = files;/);

  // 主输入框在 !S.threadId 新建首条消息时直接附带 images/files/textBlocks 调用 /remote/create
  assert.match(appSrc, /if \(!S\.threadId\)[\s\S]{0,600}if \(images\.length\) createBody\.images = images;[\s\S]{0,200}if \(uploadedFiles\.length\) createBody\.files = uploadedFiles;[\s\S]{0,200}apiFetch\(withBase\('\/remote\/create'\), createBody\)/);

  // 新建会话弹窗接入斜杠命令补全浮层、快捷按钮与按所选项目动态加载
  assert.match(appSrc, /id="nc-btn-slash"/);
  assert.match(appSrc, /ncSlashMenu\.id = 'nc-slash-menu'/);
  assert.match(appSrc, /const getNcSlashScope = \(\) =>/);
  assert.match(appSrc, /loadSlashCommands\(\{ silent: true, \.\.\.getNcSlashScope\(\) \}\)/);
  assert.match(appSrc, /promptEl\.addEventListener\('input', \(\) => updateNcSlashMenu\(\)\)/);
  assert.match(appSrc, /S\.modalSlashRefresh = \(\) =>/);
  assert.match(appSrc, /S\.modalSlashCloseIfOpen/);
});

test('createThread 与 getSlashCommands 按工作区 workspaceUris 拉取并发送项目级斜杠命令（如 /dag）', async () => {
  const calls = [];
  const dagInfo = { name: 'dag', description: '项目专属 DAG 拆单模式', type: 'SLASH_COMMAND_TYPE_SKILL' };
  const expectedUri = 'file:///home/libo/work/demo-agv';
  const cfg = {
    languageServer: { httpsPort: 1, csrfToken: 'test' },
    _lsRpc: async (method, body) => {
      calls.push({ method, body });
      if (method === 'GetAvailableModels') return { models: {} };
      if (method === 'GetSlashCommands') {
        const hasWs = Array.isArray(body && body.workspaceUris) && body.workspaceUris.includes(expectedUri);
        return { commands: hasWs ? [dagInfo] : [] };
      }
      if (method === 'ListMcpPrompts') return { prompts: [] };
      return {};
    },
  };

  // 1) 按 cwd 拉取项目级斜杠命令时，必须传 workspaceUris 才能命中 /dag
  agyBridge.invalidateSlashCmdCache();
  const listNoWs = await agyBridge.getSlashCommands(cfg, { force: true });
  assert.equal(listNoWs.some(c => c.name === 'dag'), false);
  const listWithCwd = await agyBridge.getSlashCommands(cfg, { cwd: '/home/libo/work/demo-agv', force: true });
  assert.equal(listWithCwd.some(c => c.name === 'dag'), true);

  // 2) createThread 携带 cwd + /dag 时，sendUserMessage 解析斜杠命令自动透传 workspaceUris 并发送结构化 slashCommand
  calls.length = 0;
  agyBridge.invalidateSlashCmdCache();
  const r = await createThread(cfg, {
    model: 'gemini-helium-high',
    path: '/home/libo/work/demo-agv',
    text: '/dag 拆单执行',
    slashCommand: { name: 'dag', type: 'skill' },
  });
  assert.ok(r.id);
  const slashCall = calls.find(c => c.method === 'GetSlashCommands');
  assert.ok(slashCall && Array.isArray(slashCall.body.workspaceUris) && slashCall.body.workspaceUris.includes(expectedUri));
  const sendCall = calls.find(c => c.method === 'SendUserCascadeMessage');
  assert.ok(sendCall, '新建会话首条项目斜杠命令应触发 SendUserCascadeMessage');
  assert.deepEqual(sendCall.body.items[0], { item: { slashCommand: { info: dagInfo } } });
  assert.deepEqual(sendCall.body.items[1], { text: ' 拆单执行' });
});
