'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');

const {
  compareSemver,
  parseAppLatestFromGettingStarted,
  parseLatestFromChangelog,
  scanOldVersions,
  cleanupOldVersions,
  createAgyUpdater,
} = require('../agy-updater');

test('compareSemver 与官方发布页解析准确无误', () => {
  assert.equal(compareSemver('1.5.22', '1.5.21'), 1);
  assert.equal(compareSemver('2.37.0', '2.37.0'), 0);
  assert.equal(compareSemver('1.5.16', '1.5.21'), -1);

  const md = '[Download for x64](https://storage.googleapis.com/antigravity-public/antigravity-hub/2.38.0-99999/linux-x64/Antigravity.tar.gz)';
  const parsed = parseAppLatestFromGettingStarted(md, 'linux-x64');
  assert.equal(parsed.version, '2.38.0');
  assert.equal(parsed.buildId, '99999');
  assert.match(parsed.downloadUrl, /2\.38\.0-99999\/linux-x64\/Antigravity\.tar\.gz$/);

  const cl = '## Antigravity App\n### [v2.38.1](/releases?tab=hub&version=2.38.1)\n';
  assert.equal(parseLatestFromChangelog(cl, 'Antigravity App'), '2.38.1');
});

test('scanOldVersions 与 cleanupOldVersions 仅清理旧版本并保留运行中与最新版本', t => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-cleanup-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));

  const hubBin = path.join(home, '.antigravity-hub-server', 'bin');
  fs.mkdirSync(path.join(hubBin, '2.35.0-x64'), { recursive: true });
  fs.mkdirSync(path.join(hubBin, '2.36.0-x64'), { recursive: true });
  fs.mkdirSync(path.join(hubBin, '2.37.0-x64'), { recursive: true });
  fs.writeFileSync(path.join(hubBin, '2.35.0-x64', 'language_server'), 'old35');
  fs.writeFileSync(path.join(hubBin, '2.36.0-x64', 'language_server'), 'old36');
  fs.writeFileSync(path.join(hubBin, '2.37.0-x64', 'language_server'), 'cur37');

  const optDir = path.join(home, '.local', 'opt', 'antigravity');
  fs.mkdirSync(path.join(optDir, 'Antigravity-x64'), { recursive: true });
  fs.mkdirSync(path.join(optDir, 'Antigravity-x64.bak-12345'), { recursive: true });
  fs.writeFileSync(path.join(optDir, 'Antigravity-x64.bak-12345', 'bin'), 'backup');

  const binDir = path.join(home, '.local', 'bin');
  fs.mkdirSync(binDir, { recursive: true });
  fs.writeFileSync(path.join(binDir, 'agy'), 'active-cli');
  fs.writeFileSync(path.join(binDir, 'agy.bak'), 'old-cli');

  // 假设当前正在运行 2.36.0，而最新已安装 2.37.0 → 两者都必须保留，只清 2.35.0 + bak
  const scan = scanOldVersions({ homedir: home, activeAppVersion: '2.36.0' });
  assert.equal(scan.items.length, 3);
  assert.ok(scan.items.some(i => i.path.endsWith('2.35.0-x64')));
  assert.ok(!scan.items.some(i => i.path.endsWith('2.36.0-x64')));
  assert.ok(!scan.items.some(i => i.path.endsWith('2.37.0-x64')));

  // 当切到 2.37.0 后执行清理 → 2.35.0、2.36.0、Antigravity-x64.bak-*、agy.bak 全部清掉，保留 2.37.0 与 agy
  const cleaned = cleanupOldVersions({ homedir: home, activeAppVersion: '2.37.0' });
  assert.equal(cleaned.removed.length, 4);
  assert.equal(fs.existsSync(path.join(hubBin, '2.37.0-x64')), true);
  assert.equal(fs.existsSync(path.join(hubBin, '2.36.0-x64')), false);
  assert.equal(fs.existsSync(path.join(optDir, 'Antigravity-x64')), true);
  assert.equal(fs.existsSync(path.join(optDir, 'Antigravity-x64.bak-12345')), false);
  assert.equal(fs.existsSync(path.join(binDir, 'agy')), true);
  assert.equal(fs.existsSync(path.join(binDir, 'agy.bak')), false);
});

test('createAgyUpdater 定时节流查版本、手动升级 CLI 并在升级后自动清理旧版本', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-updater-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const dataDir = path.join(dir, 'data');
  const home = path.join(dir, 'home');
  fs.mkdirSync(path.join(home, '.antigravity-hub-server', 'bin', '2.36.0-x64'), { recursive: true });
  fs.mkdirSync(path.join(home, '.antigravity-hub-server', 'bin', '2.37.0-x64'), { recursive: true });
  fs.writeFileSync(path.join(home, '.antigravity-hub-server', 'bin', '2.36.0-x64', 'ls'), 'old');
  fs.writeFileSync(path.join(home, '.antigravity-hub-server', 'bin', '2.37.0-x64', 'ls'), 'new');

  let cliVersion = '1.5.21';
  let fetchCount = 0;
  let now = 100000;

  const updater = createAgyUpdater({
    dataDir,
    homedir: home,
    platform: 'linux',
    arch: 'x64',
    intervalMs: 7200000,
    now: () => now,
    getLsInfo: async () => ({ ok: true, version: '2.37.0' }),
    findCliBin: () => '/fake/agy',
    fetchText: async url => {
      fetchCount += 1;
      if (url.includes('getting-started.md')) {
        return '[Download](https://storage.googleapis.com/antigravity-public/antigravity-hub/2.37.0-100/linux-x64/Antigravity.tar.gz)';
      }
      return JSON.stringify({ version: '1.5.22', url: 'https://example.com/cli.tar.gz' });
    },
    execText: async (cmd, args) => {
      if (cmd === '/fake/agy' && args[0] === '--version') return { stdout: `${cliVersion}\n`, stderr: '' };
      return { stdout: 'inactive\n', stderr: '' };
    },
    spawnProc: () => {
      const ee = new EventEmitter();
      ee.stdout = new EventEmitter();
      ee.stderr = new EventEmitter();
      setTimeout(() => {
        ee.stdout.emit('data', Buffer.from('Updated to 1.5.22\n'));
        cliVersion = '1.5.22';
        ee.emit('close', 0);
      }, 15);
      return ee;
    },
  });

  // 1) 首次检查发现 CLI 有更新，且检测到 1 个旧版 SSH 引擎待清理
  const s1 = await updater.checkUpdates({ force: false });
  assert.equal(s1.app.current, '2.37.0');
  assert.equal(s1.app.hasUpdate, false);
  assert.equal(s1.cli.current, '1.5.21');
  assert.equal(s1.cli.latest, '1.5.22');
  assert.equal(s1.cli.hasUpdate, true);
  assert.equal(s1.hasUpdate, true);
  assert.equal(s1.cleanup.count, 1);
  assert.equal(fetchCount, 2);

  // 2) 节流窗口内不重复外网请求
  now += 60000;
  await updater.checkUpdates({ force: false });
  assert.equal(fetchCount, 2);

  // 3) 手动点击升级 CLI → 成功后版本号变为 1.5.22 且自动清理掉旧版 2.36.0-x64
  const started = updater.startUpgrade('cli');
  assert.equal(started.ok, true);
  assert.equal(started.statusCode, 202);
  await new Promise(r => setTimeout(r, 80));

  const s2 = updater.getStatusSnapshot();
  assert.equal(s2.upgrade.state, 'done');
  assert.equal(s2.cli.current, '1.5.22');
  assert.equal(s2.cli.hasUpdate, false);
  assert.equal(s2.cleanup.count, 0);
  assert.equal(fs.existsSync(path.join(home, '.antigravity-hub-server', 'bin', '2.36.0-x64')), false);
});

test('studio-app.js: openAgyVersionModal 在手机端使用 setSidebarOpen(false) 且以对象参数调用 openModal', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', '..', 'web', 'studio-app.js'), 'utf8');
  assert.doesNotMatch(src, /\bcloseSidebar\s*\(/);
  assert.match(src, /function openAgyVersionModal\(\)[\s\S]{0,120}setSidebarOpen\(false\)/);
  assert.match(src, /function openAgyVersionModal\(\)[\s\S]{0,8000}openModal\(wrap,\s*\{\s*maxWidth:/);
});

test('createAgyUpdater 本机已安装新版时跳过重复下载，并优雅停止旧版 SSH 遗留进程后重启常驻服务', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-updater-switch-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const dataDir = path.join(dir, 'data');
  const home = path.join(dir, 'home');

  const optDir = path.join(home, '.local', 'opt', 'antigravity', 'Antigravity-x64');
  fs.mkdirSync(path.join(optDir, 'resources', 'bin'), { recursive: true });
  fs.writeFileSync(path.join(optDir, '.version'), '2.40.0\n', 'utf8');
  fs.writeFileSync(path.join(optDir, 'resources', 'bin', 'language_server'), 'bin240', 'utf8');

  const unitDir = path.join(home, '.config', 'systemd', 'user');
  fs.mkdirSync(unitDir, { recursive: true });
  fs.writeFileSync(path.join(unitDir, 'antigravity-ls.service'), '[Service]\nExecStart=/home/libo/.local/bin/antigravity-ls-start.sh\n', 'utf8');

  const daemonDir = path.join(home, '.gemini', 'antigravity', 'daemon');
  fs.mkdirSync(daemonDir, { recursive: true });
  const hubFile = path.join(daemonDir, 'ls_test.json');
  fs.writeFileSync(hubFile, JSON.stringify({ pid: 43210, lsVersion: '2.39.0' }), 'utf8');
  fs.writeFileSync(hubFile + '.lease', 'dev-linux 43210 1 v1\n', 'utf8');

  const killed = [];
  const restarted = [];
  let alive = true;
  const updater = createAgyUpdater({
    dataDir,
    homedir: home,
    platform: 'linux',
    arch: 'x64',
    intervalMs: 7200000,
    getLsInfo: async () => ({ ok: true, pid: 43210, version: '2.39.0', hubFile }),
    findCliBin: () => '',
    killPid: (pid, sig) => {
      killed.push({ pid, sig });
      if (sig === 'SIGTERM') alive = false;
      else if (sig === 0 && !alive) throw new Error('ESRCH');
    },
    fetchText: async url => {
      if (url.includes('getting-started.md')) {
        return '[Download](https://storage.googleapis.com/antigravity-public/antigravity-hub/2.40.0-100/linux-x64/Antigravity.tar.gz)';
      }
      return JSON.stringify({ version: '1.5.30', url: 'https://example.com/cli.tar.gz' });
    },
    execText: async (cmd, args) => {
      if (cmd === 'systemctl' && args[1] === 'is-active') return { stdout: 'active\n', stderr: '' };
      if (cmd === 'systemctl' && args[1] === 'restart') {
        restarted.push(args[2]);
        return { stdout: '', stderr: '' };
      }
      return { stdout: '', stderr: '' };
    },
  });

  await updater.checkUpdates({ force: true });
  const started = updater.startUpgrade('app');
  assert.equal(started.ok, true);
  for (let i = 0; i < 40; i++) {
    if (updater.getStatusSnapshot().upgrade.state !== 'upgrading') break;
    await new Promise(r => setTimeout(r, 20));
  }
  const st = updater.getStatusSnapshot();
  assert.equal(st.upgrade.state, 'done');
  assert.equal(st.app.current, '2.40.0');
  assert.equal(st.app.hasUpdate, false);
  assert.ok(killed.some(k => k.pid === 43210 && k.sig === 'SIGTERM'), '应先优雅停止旧版 SSH 遗留进程');
  assert.deepEqual(restarted, ['antigravity-ls.service']);
  assert.match(st.upgrade.logs, /跳过重复下载/);
});
