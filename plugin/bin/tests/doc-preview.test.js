'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const { EventEmitter } = require('node:events');

const bridge = require('../agy-bridge');

const WEB_DIR = path.join(__dirname, '..', '..', 'web');
const renderSrc = fs.readFileSync(path.join(WEB_DIR, 'studio-render.js'), 'utf8');
const appSrc = fs.readFileSync(path.join(WEB_DIR, 'studio-app.js'), 'utf8');
const cssSrc = fs.readFileSync(path.join(WEB_DIR, 'studio.css'), 'utf8');

function loadStudioRender() {
  const sandbox = {
    window: {},
    navigator: {},
    document: { createElement: () => ({ style: {}, setAttribute() {}, appendChild() {} }) },
    URLSearchParams,
    console,
  };
  sandbox.window = sandbox;
  vm.runInNewContext(renderSrc, sandbox, { filename: 'studio-render.js' });
  return sandbox.StudioRender;
}

function makeMockRes(urlPath) {
  const res = new EventEmitter();
  res.req = { method: 'GET', url: urlPath, headers: {} };
  res.statusCode = 0;
  res.headers = {};
  res.chunks = [];
  res.writableEnded = false;
  res.writeHead = (code, hdrs) => {
    res.statusCode = code;
    res.headers = { ...hdrs };
  };
  res.write = (chunk) => {
    res.chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    return true;
  };
  res.end = (chunk) => {
    if (chunk) res.write(chunk);
    res.writableEnded = true;
    res.emit('finish');
  };
  res.bodyText = () => Buffer.concat(res.chunks).toString('utf8');
  return res;
}

test('serveFileRef 支持对 .md/.html 默认 inline 返回，携带 ?download=1 时强制 attachment 下载', async t => {
  const dlRoot = path.join(os.homedir(), 'Downloads');
  fs.mkdirSync(dlRoot, { recursive: true });
  const tmpDir = fs.mkdtempSync(path.join(dlRoot, 'agy-doc-preview-'));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

  const mdFile = path.join(tmpDir, 'report.md');
  const htmlFile = path.join(tmpDir, 'demo.html');
  fs.writeFileSync(mdFile, '# 标题\n\n正文内容\n', 'utf8');
  fs.writeFileSync(htmlFile, '<!doctype html><h1>Hello</h1>', 'utf8');

  const mdHash = bridge.rememberFile(mdFile);
  const htmlHash = bridge.rememberFile(htmlFile);
  const cfg = { security: {} };

  const mdInlineRes = makeMockRes(`/api/sessions/_/files/${mdHash}`);
  await new Promise(resolve => {
    mdInlineRes.once('finish', resolve);
    bridge.serveFileRef(mdInlineRes, cfg, '_', mdHash);
  });
  assert.equal(mdInlineRes.statusCode, 200);
  assert.match(mdInlineRes.headers['content-type'], /text\/markdown/);
  assert.match(mdInlineRes.headers['content-disposition'], /^inline;/);

  const mdDlRes = makeMockRes(`/api/sessions/_/files/${mdHash}?download=1`);
  await new Promise(resolve => {
    mdDlRes.once('finish', resolve);
    bridge.serveFileRef(mdDlRes, cfg, '_', mdHash);
  });
  assert.equal(mdDlRes.statusCode, 200);
  assert.match(mdDlRes.headers['content-disposition'], /^attachment;/);
  assert.equal(mdDlRes.headers['cache-control'], 'private, no-cache');

  const htmlDlRes = makeMockRes(`/api/sessions/_/files/${htmlHash}?download=1`);
  await new Promise(resolve => {
    htmlDlRes.once('finish', resolve);
    bridge.serveFileRef(htmlDlRes, cfg, '_', htmlHash);
  });
  assert.equal(htmlDlRes.statusCode, 200);
  assert.match(htmlDlRes.headers['content-type'], /text\/html/);
  assert.match(htmlDlRes.headers['content-disposition'], /^attachment;/);
});

test('serveHtmlPreview 托管 HTML 同目录静态资源、自动重定向入口并阻断目录越权', async t => {
  const dlRoot = path.join(os.homedir(), 'Downloads');
  fs.mkdirSync(dlRoot, { recursive: true });
  const rootDir = fs.mkdtempSync(path.join(dlRoot, 'agy-html-preview-'));
  t.after(() => fs.rmSync(rootDir, { recursive: true, force: true }));

  const appDir = path.join(rootDir, 'hmi-web');
  const assetsDir = path.join(appDir, 'assets');
  fs.mkdirSync(assetsDir, { recursive: true });
  const htmlFile = path.join(appDir, 'index.html');
  const cssFile = path.join(appDir, 'style.css');
  const jsFile = path.join(assetsDir, 'app.js');
  const secretFile = path.join(rootDir, 'outside.txt');
  const mdFile = path.join(appDir, 'readme.md');
  fs.writeFileSync(htmlFile, '<!doctype html><link rel="stylesheet" href="./style.css"><script src="./assets/app.js"></script>', 'utf8');
  fs.writeFileSync(cssFile, 'body{color:#111}', 'utf8');
  fs.writeFileSync(jsFile, 'console.log("ok");', 'utf8');
  fs.writeFileSync(secretFile, 'top-secret', 'utf8');
  fs.writeFileSync(mdFile, '# readme', 'utf8');

  const htmlHash = bridge.rememberFile(htmlFile);
  const mdHash = bridge.rememberFile(mdFile);
  const cfg = { security: {} };

  // resolveFilesBatchV2 仅为 HTML 返回 previewUrl
  const batch = await bridge.resolveFilesBatchV2(cfg, { threadId: 't-hmi', paths: [htmlFile, mdFile] });
  assert.equal(batch.results[htmlFile].file.previewUrl, `/api/sessions/t-hmi/preview/${htmlHash}/index.html`);
  assert.equal(batch.results[mdFile].file.previewUrl, undefined);

  // 无子路径时 302 重定向到入口文件名
  const redirRes = makeMockRes(`/api/sessions/t-hmi/preview/${htmlHash}`);
  await new Promise(resolve => {
    redirRes.once('finish', resolve);
    bridge.serveHtmlPreview(redirRes, cfg, 't-hmi', htmlHash, '');
  });
  assert.equal(redirRes.statusCode, 302);
  assert.equal(redirRes.headers.location, `/api/sessions/t-hmi/preview/${htmlHash}/index.html`);

  // 入口 HTML 与相对静态资源均可正常返回
  const entryRes = makeMockRes(`/api/sessions/t-hmi/preview/${htmlHash}/index.html`);
  await new Promise(resolve => {
    entryRes.once('finish', resolve);
    bridge.serveHtmlPreview(entryRes, cfg, 't-hmi', htmlHash, 'index.html');
  });
  assert.equal(entryRes.statusCode, 200);
  assert.match(entryRes.headers['content-type'], /text\/html/);
  assert.equal(entryRes.headers['cache-control'], 'private, no-cache');

  const jsRes = makeMockRes(`/api/sessions/t-hmi/preview/${htmlHash}/assets/app.js`);
  await new Promise(resolve => {
    jsRes.once('finish', resolve);
    bridge.serveHtmlPreview(jsRes, cfg, 't-hmi', htmlHash, 'assets/app.js');
  });
  assert.equal(jsRes.statusCode, 200);
  assert.match(jsRes.headers['content-type'], /text\/javascript/);
  assert.equal(jsRes.bodyText(), 'console.log("ok");');

  // 阻止 ../ 越出 HTML 所在目录
  const escapeRes = makeMockRes(`/api/sessions/t-hmi/preview/${htmlHash}/../outside.txt`);
  await new Promise(resolve => {
    escapeRes.once('finish', resolve);
    bridge.serveHtmlPreview(escapeRes, cfg, 't-hmi', htmlHash, '../outside.txt');
  });
  assert.equal(escapeRes.statusCode, 403);

  // 阻止对非 HTML 文件开启预览容器
  const nonHtmlRes = makeMockRes(`/api/sessions/t-hmi/preview/${mdHash}/readme.md`);
  await new Promise(resolve => {
    nonHtmlRes.once('finish', resolve);
    bridge.serveHtmlPreview(nonHtmlRes, cfg, 't-hmi', mdHash, 'readme.md');
  });
  assert.equal(nonHtmlRes.statusCode, 400);
});

test('studio-render.js: Markdown、HTML 与 MP4/音视频文件渲染为在线预览 chip，支持相对路径解析与 previewUrl', () => {
  const SR = loadStudioRender();
  assert.equal(SR.getPreviewableKind('/a/b/README.md'), 'markdown');
  assert.equal(SR.getPreviewableKind('/a/b/page.HTM'), 'html');
  assert.equal(SR.getPreviewableKind('/a/b/demo.mp4'), 'video');
  assert.equal(SR.getPreviewableKind('/a/b/clip.MOV'), 'video');
  assert.equal(SR.getPreviewableKind('/a/b/voice.mp3'), 'audio');
  assert.equal(SR.getPreviewableKind('/a/b/archive.zip'), '');
  assert.equal(SR.getPreviewableKind('noext', 'text/markdown; charset=utf-8'), 'markdown');
  assert.equal(SR.getPreviewableKind('noext', 'text/html; charset=utf-8'), 'html');
  assert.equal(SR.getPreviewableKind('noext', 'video/mp4'), 'video');
  assert.equal(SR.getPreviewableKind('noext', 'audio/mpeg'), 'audio');

  assert.equal(SR.resolveRelativeDocPath('./sub/spec.md', '/home/user/docs'), '/home/user/docs/sub/spec.md');
  assert.equal(SR.resolveRelativeDocPath('../README.md', '/home/user/docs/sub'), '/home/user/docs/README.md');
  assert.equal(SR.resolveRelativeDocPath('https://example.com/a.md', '/home/user/docs'), '');

  const resolvedFiles = {
    '/home/user/docs/notes.md': { ok: true, file: { name: 'notes.md', size: 128, mime: 'text/markdown; charset=utf-8', downloadUrl: '/api/sessions/t1/files/aaa' } },
    '/home/user/docs/index.html': { ok: true, file: { name: 'index.html', size: 256, mime: 'text/html; charset=utf-8', downloadUrl: '/api/sessions/t1/files/bbb', previewUrl: '/api/sessions/t1/preview/bbb/index.html' } },
    '/home/user/docs/run.mp4': { ok: true, file: { name: 'run.mp4', size: 2048000, mime: 'video/mp4', downloadUrl: '/api/sessions/t1/files/ddd' } },
    '/home/user/docs/bundle.zip': { ok: true, file: { name: 'bundle.zip', size: 512, mime: 'application/zip', downloadUrl: '/api/sessions/t1/files/ccc' } },
  };

  const mdHtml = SR.renderMarkdown(
    '查看 [说明](file:///home/user/docs/notes.md#L10-L20)、[页面](./index.html)、[录像](./run.mp4) 和 [压缩包](file:///home/user/docs/bundle.zip)',
    { resolvedFiles, basePath: '/agy', docDir: '/home/user/docs' }
  );

  assert.match(mdHtml, /class="file-chip is-resolved is-previewable"[^>]*data-preview-kind="markdown"[^>]*data-line-anchor="L10-L20"/);
  assert.match(mdHtml, /class="file-chip is-resolved is-previewable"[^>]*href="\/agy\/api\/sessions\/t1\/preview\/bbb\/index\.html"[^>]*data-preview-kind="html"[^>]*data-preview-url="\/agy\/api\/sessions\/t1\/preview\/bbb\/index\.html"/);
  assert.match(mdHtml, /class="file-chip is-resolved is-previewable"[^>]*data-preview-kind="video"[^>]*data-file-url="\/agy\/api\/sessions\/t1\/files\/ddd"/);
  assert.doesNotMatch(mdHtml, /data-preview-kind="markdown"[^>]*download=/);
  assert.doesNotMatch(mdHtml, /data-preview-kind="html"[^>]*download=/);
  assert.doesNotMatch(mdHtml, /data-preview-kind="video"[^>]*download=/);
  assert.match(mdHtml, /href="\/agy\/api\/sessions\/t1\/files\/ccc"[^>]*download="bundle\.zip"/);
});

test('studio-app.js 与 studio.css: 语法有效、HTML/视频应用内容器与全屏/刷新/复制链接完备、样式合规', () => {
  assert.doesNotThrow(() => new Function(renderSrc));
  assert.doesNotThrow(() => new Function(appSrc));

  assert.match(appSrc, /function openDocumentPreviewModal\(/);
  assert.match(appSrc, /function handlePreviewableFileChipClick\(/);
  assert.match(appSrc, /function buildForceDownloadUrl\(/);
  assert.match(appSrc, /function deriveHtmlPreviewUrl\(/);
  assert.match(appSrc, /iframe\.src = livePreviewUrl/);
  assert.match(appSrc, /doc-preview-video/);
  assert.match(appSrc, /playsinline/);
  assert.match(appSrc, /data-doc-act="fullscreen"/);
  assert.match(appSrc, /data-doc-act="copy-link"/);
  assert.match(appSrc, /data-doc-act="reload"/);
  assert.match(appSrc, /data-html-vp/);
  assert.match(appSrc, /data-html-zoom="fit"/);
  assert.match(appSrc, /data-html-pan/);

  assert.match(cssSrc, /\.doc-preview-modal\s*\{/);
  assert.match(cssSrc, /\.doc-preview-modal\.is-fullscreen\s*\{/);
  assert.match(cssSrc, /\.doc-preview-iframe\s*\{/);
  assert.match(cssSrc, /\.doc-html-bar\s*\{/);
  assert.match(cssSrc, /\.doc-html-pan-overlay\s*\{/);
  assert.match(cssSrc, /\.doc-preview-video\s*\{/);
  assert.match(cssSrc, /\.md-carousel\s*\{/);
  assert.doesNotMatch(cssSrc, /var\(--(?:surface|bg-elev|muted|danger)\b/);
});

test('studio-render.js: 渲染 Antigravity carousel 轮播图并兼容图片标题嵌套方括号', () => {
  const SR = loadStudioRender();
  const resolvedFiles = {
    '/home/libo/.gemini/antigravity/brain/cid/01.png': {
      ok: true,
      file: { name: '01.png', size: 1024, mime: 'image/png', downloadUrl: '/api/sessions/t1/files/img01' },
    },
    '/home/libo/.gemini/antigravity/brain/cid/02.png': {
      ok: true,
      file: { name: '02.png', size: 1024, mime: 'image/png', downloadUrl: '/api/sessions/t1/files/img02' },
    },
  };
  const md = [
    '## Tab 2',
    '',
    '````carousel',
    '![02 · 防护与传感器 [PASS 9.2/10]（3D 视图）](/home/libo/.gemini/antigravity/brain/cid/01.png)',
    '<!-- slide -->',
    '![08 · 点动操控（清零 28 处 [?]）](/home/libo/.gemini/antigravity/brain/cid/02.png)',
    '````',
  ].join('\n');

  const html = SR.renderMarkdown(md, { resolvedFiles, basePath: '/agy' });
  assert.doesNotMatch(html, /class="md-code-block"/, 'carousel 不应退化为普通代码块');
  assert.match(html, /class="md-carousel"[^>]*data-carousel-count="2"/);
  assert.match(html, /data-carousel-counter>1 \/ 2</);
  assert.match(html, /src="\/agy\/api\/sessions\/t1\/files\/img01"/);
  assert.match(html, /src="\/agy\/api\/sessions\/t1\/files\/img02"/);
  assert.match(html, /class="md-img-caption">02 · 防护与传感器 \[PASS 9\.2\/10\]（3D 视图）</);
  assert.match(html, /class="md-img-caption">08 · 点动操控（清零 28 处 \[\?\]）</);
});

test('studio-render.js: 表格与正文中 <br>/<br/> 正常换行，同时保留行内代码与防护 XSS', () => {
  const SR = loadStudioRender();
  const md = [
    '| 步骤 / 工单 | 仓库 & SHA |',
    '| --- | --- |',
    '| **Wave 1** · `AGV-502` <br>agv502-farview | `workspace` <br /> `8652fb00` |',
    '| 说明 `<br>` 原样保留 | 链接 https://example.com<br>https://example.org<BR/>下一行 |',
    '| XSS <br onclick="alert(1)"> | <script>alert(1)</script> |',
  ].join('\n');

  const html = SR.renderMarkdown(md);
  assert.match(html, /<strong>Wave 1<\/strong> · <code class="md-inline-code">AGV-502<\/code> <br>agv502-farview/);
  assert.match(html, /<code class="md-inline-code">workspace<\/code> <br> <code class="md-inline-code">8652fb00<\/code>/);
  assert.match(html, /<code class="md-inline-code">&lt;br&gt;<\/code> 原样保留/);
  assert.match(html, /href="https:\/\/example\.com"[^>]*>https:\/\/example\.com<\/a><br><a class="md-link" href="https:\/\/example\.org"[^>]*>https:\/\/example\.org<\/a><br>下一行/);
  assert.doesNotMatch(html, /<br\s+onclick=/i, '带属性的 <br> 必须转义');
  assert.match(html, /&lt;br onclick=&quot;alert\(1\)&quot;&gt;/);
  assert.doesNotMatch(html, /<script>/i, '其他 HTML 标签必须保持转义');
});
