'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');

const TMP_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-file-dl-linux-'));
const TMP_DATA = path.join(TMP_ROOT, 'data');
const TMP_PROJECTS = path.join(TMP_ROOT, 'projects');
const TMP_WORK = path.join(TMP_ROOT, 'work');
fs.mkdirSync(TMP_DATA, { recursive: true });
fs.mkdirSync(TMP_PROJECTS, { recursive: true });
fs.mkdirSync(TMP_WORK, { recursive: true });
process.env.AGY_BRIDGE_DATA = TMP_DATA;
process.env.AGY_PROJECTS_DIR = TMP_PROJECTS;

const sec = require('../security.js');
const bridge = require('../agy-bridge.js');
const {
  uriToPath,
  resolveReference,
  resolveFilesBatchV2,
  serveFileRef,
  resetFilesStoreForTest,
} = bridge;

function makeMockRes(method = 'GET', reqHeaders = {}) {
  const res = new EventEmitter();
  res.req = { method, headers: reqHeaders };
  res.statusCode = 0;
  res.headers = {};
  res.chunks = [];
  res.ended = false;
  res.writeHead = (code, headers = {}) => {
    res.statusCode = code;
    res.headers = Object.fromEntries(
      Object.entries(headers).map(([k, v]) => [k.toLowerCase(), v]),
    );
  };
  res.write = chunk => {
    res.chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)));
    return true;
  };
  res.end = chunk => {
    if (chunk !== undefined) res.write(chunk);
    res.ended = true;
    res.emit('finish');
  };
  res.destroy = () => {
    res.ended = true;
    res.emit('close');
  };
  res.bodyBuffer = () => Buffer.concat(res.chunks);
  return res;
}

test.after(() => {
  try { fs.rmSync(TMP_ROOT, { recursive: true, force: true }); } catch {}
});

test('resolveReference & uriToPath handle POSIX absolute paths without cwd, tilde, and file:// URIs', () => {
  if (process.platform !== 'win32') {
    assert.equal(
      resolveReference('/home/libo/Downloads/留声匣-v1.0.9-harmonyos-unsigned.hap', ''),
      '/home/libo/Downloads/留声匣-v1.0.9-harmonyos-unsigned.hap',
    );
    assert.equal(
      resolveReference('file:///home/libo/Downloads/%E7%95%99%E5%A3%B0%E5%8C%A3.hap', ''),
      '/home/libo/Downloads/留声匣.hap',
    );
    assert.equal(
      resolveReference('file://localhost/home/libo/Downloads/app.apk', ''),
      '/home/libo/Downloads/app.apk',
    );
    assert.equal(
      uriToPath('/home/libo/Downloads/test.png'),
      '/home/libo/Downloads/test.png',
    );
  }
  assert.equal(
    resolveReference('~/Downloads/demo.hap', ''),
    path.join(os.homedir(), 'Downloads', 'demo.hap'),
  );
  assert.equal(
    resolveReference('sub/file.txt', TMP_WORK),
    path.join(TMP_WORK, 'sub', 'file.txt'),
  );
  // Encoded Windows drive URI should strip leading slash after decoding %3A
  assert.equal(
    uriToPath('file:///d%3A/work/demo.apk'),
    ['d:', 'work', 'demo.apk'].join(path.sep),
  );
});

test('isSafeServePath allows Downloads/Desktop/Documents while blocking system and secret dirs', () => {
  const home = os.homedir();
  const cfg = { _dataDir: TMP_DATA, security: {} };
  const opts = { dataDir: TMP_DATA, roots: [TMP_WORK] };

  assert.equal(sec.isSafeServePath(path.join(home, 'Downloads', 'pkg.hap'), cfg, opts), true);
  assert.equal(sec.isSafeServePath(path.join(home, 'Desktop', 'note.md'), cfg, opts), true);
  assert.equal(sec.isSafeServePath(path.join(home, 'Documents', 'doc.pdf'), cfg, opts), true);
  assert.equal(sec.isSafeServePath(path.join(TMP_WORK, 'out.apk'), cfg, opts), true);

  // Must still block sensitive directories and bare home dotfiles
  assert.equal(sec.isSafeServePath(path.join(home, '.ssh', 'id_rsa'), cfg, opts), false);
  assert.equal(sec.isSafeServePath(path.join(home, '.aws', 'credentials'), cfg, opts), false);
  assert.equal(sec.isSafeServePath(path.join(home, '.bashrc'), cfg, opts), false);
  assert.equal(sec.isSafeServePath(path.join(TMP_DATA, 'config.json'), cfg, opts), false);
  if (process.platform !== 'win32') {
    assert.equal(sec.isSafeServePath('/etc/passwd', cfg, opts), false);
    assert.equal(sec.isSafeServePath('/proc/self/environ', cfg, opts), false);
  }
});

test('resolveFilesBatchV2 + serveFileRef supports standalone thread Downloads files, GET, HEAD, and RFC 6266 headers', async () => {
  resetFilesStoreForTest();
  const dlDir = path.join(os.homedir(), 'Downloads');
  const dlExisted = fs.existsSync(dlDir);
  if (!dlExisted) fs.mkdirSync(dlDir, { recursive: true });
  const testName = `agy-bridge-test-留声匣-${process.pid}.hap`;
  const testFile = path.join(dlDir, testName);
  const payload = Buffer.from('PK\x03\x04test-hap-payload-0123456789');
  fs.writeFileSync(testFile, payload);

  try {
    const cfg = { _dataDir: TMP_DATA, security: {} };
    // Standalone thread: no cwd passed and threadId not in session index
    const res = await resolveFilesBatchV2(cfg, {
      threadId: 'standalone-thread-1',
      paths: [testFile],
    });
    assert.equal(res.status, 'ok');
    const entry = res.results[testFile];
    assert.equal(entry && entry.ok, true, `Expected resolve ok, got: ${JSON.stringify(entry)}`);
    assert.equal(entry.file.name, testName);
    assert.equal(entry.file.size, payload.length);
    assert.equal(entry.file.mime, 'application/octet-stream');
    assert.match(entry.file.downloadUrl, /^\/api\/sessions\/standalone-thread-1\/files\/[0-9a-f]{64}$/);

    const hash = entry.file.downloadUrl.split('/').pop();

    // GET full file
    const getRes = makeMockRes('GET');
    await new Promise(resolve => {
      getRes.on('finish', resolve);
      void serveFileRef(getRes, cfg, 'standalone-thread-1', hash);
    });
    assert.equal(getRes.statusCode, 200);
    assert.equal(getRes.headers['content-type'], 'application/octet-stream');
    assert.match(getRes.headers['content-disposition'], /^attachment; filename="[^"]+"; filename\*=UTF-8''/);
    assert.ok(getRes.headers['content-disposition'].includes(encodeURIComponent(testName)));
    assert.deepEqual(getRes.bodyBuffer(), payload);

    // HEAD request returns headers with empty body
    const headRes = makeMockRes('HEAD');
    await serveFileRef(headRes, cfg, 'standalone-thread-1', hash);
    assert.equal(headRes.statusCode, 200);
    assert.equal(headRes.headers['content-length'], String(payload.length));
    assert.equal(headRes.bodyBuffer().length, 0);
  } finally {
    try { fs.unlinkSync(testFile); } catch {}
    if (!dlExisted) {
      try { fs.rmdirSync(dlDir); } catch {}
    }
  }
});

test('photoAttachment & resolveFilesBatchV2 mirror verified tmp images into DATA/media while blocking non-images', async () => {
  resetFilesStoreForTest();
  const tinyPng = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
    'base64',
  );
  const tmpPng = path.join(os.tmpdir(), `agy-tmp-img-${process.pid}.png`);
  const fakePng = path.join(os.tmpdir(), `agy-fake-img-${process.pid}.png`);
  const tmpTxt = path.join(os.tmpdir(), `agy-tmp-secret-${process.pid}.txt`);
  fs.writeFileSync(tmpPng, tinyPng);
  fs.writeFileSync(fakePng, 'this is plain text pretending to be png');
  fs.writeFileSync(tmpTxt, 'secret text in tmp');

  try {
    const cfg = { _dataDir: TMP_DATA, security: {} };

    // 1) photoAttachment on real PNG in os.tmpdir() -> mirrors to DATA/media and serves 200 even after /tmp file deleted
    const att = bridge.photoAttachment(null, 'image/png', 'old_zh_catalog.png', tmpPng, null, 'tid-tmp-img');
    assert.ok(att && att.fullUrl, 'Expected photoAttachment to produce serveable URL for tmp PNG');
    const hash1 = att.fullUrl.split('/').pop();

    // 2) resolveFilesBatchV2 on real PNG succeeds with original filename, while fake PNG & txt stay forbidden
    const batch = await resolveFilesBatchV2(cfg, {
      threadId: 'tid-tmp-img',
      paths: [tmpPng, fakePng, tmpTxt],
    });
    assert.equal(batch.results[tmpPng]?.ok, true);
    assert.equal(batch.results[tmpPng]?.file?.name, path.basename(tmpPng));
    assert.equal(batch.results[tmpPng]?.file?.isImage, true);
    assert.equal(batch.results[fakePng]?.forbidden, true);
    assert.equal(batch.results[tmpTxt]?.forbidden, true);

    // 3) Fake PNG in photoAttachment must NOT be mirrored or served
    const fakeAtt = bridge.photoAttachment(null, 'image/png', 'fake.png', fakePng, null, 'tid-tmp-img');
    assert.equal(fakeAtt, null);

    // 4) Delete original tmpPng -> serveFileRef still returns 200 from DATA/media mirror!
    fs.unlinkSync(tmpPng);
    const getRes = makeMockRes('GET');
    await new Promise(resolve => {
      getRes.on('finish', resolve);
      void serveFileRef(getRes, cfg, 'tid-tmp-img', hash1);
    });
    assert.equal(getRes.statusCode, 200);
    assert.equal(getRes.headers['content-type'], 'image/png');
    assert.deepEqual(getRes.bodyBuffer(), tinyPng);

    // 5) Non-image document (.pptx/.pdf) in safe workspace must NOT produce a broken photoAttachment
    const safePptx = path.join(TMP_DATA, `demo-deck-${process.pid}.pptx`);
    fs.writeFileSync(safePptx, Buffer.from('504b0304140000000800', 'hex'));
    try {
      const pptxAtt = bridge.photoAttachment(
        '',
        'application/vnd.openxmlformats-officedocument.presentationml.presentation',
        'demo-deck.pptx',
        `file://${safePptx}`,
        null,
        'tid-tmp-img',
      );
      assert.equal(pptxAtt, null, 'pptx 文档不应被 photoAttachment 包装成图片附件');
    } finally {
      try { fs.unlinkSync(safePptx); } catch {}
    }
  } finally {
    try { fs.unlinkSync(tmpPng); } catch {}
    try { fs.unlinkSync(fakePng); } catch {}
    try { fs.unlinkSync(tmpTxt); } catch {}
  }
});
