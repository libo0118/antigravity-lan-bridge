'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createAgyAccountManager, safeEmailId } = require('../agy-accounts.js');

function makeTokenJson(email, { refresh = '1//refresh-test', expiry = '2026-12-11T10:00:00Z' } = {}) {
  return JSON.stringify({
    token: {
      access_token: 'ya29.fake-access-token',
      token_type: 'Bearer',
      refresh_token: refresh,
      expiry,
      expires_in: 3599,
    },
    auth_method: 'consumer',
    id_token_email: email,
    writer_id: 'test-writer',
  }, null, 2);
}

function createFakeAgyScript(dir, { email = 'pro@example.com', refresh = '1//pro-refresh' } = {}) {
  const scriptPath = path.join(dir, 'fake-agy.sh');
  const script = `#!/usr/bin/env node
const fs = require('fs');
const path = require('path');
const args = process.argv.slice(2);
if (args[0] === 'login' && args.includes('--status')) {
  const tokPath = path.join(process.env.HOME, '.gemini', 'antigravity-cli', 'antigravity-oauth-token');
  if (!fs.existsSync(tokPath)) {
    console.error('Error: not signed in');
    process.exit(1);
  }
  const d = JSON.parse(fs.readFileSync(tokPath, 'utf8'));
  console.log('Signed in as ' + d.id_token_email + ' (Google OAuth).');
  process.exit(0);
}
if (args[0] === 'login' && args.includes('--no-browser')) {
  console.log('Open this URL in a browser to sign in with Google:\\n');
  console.log('  https://accounts.google.com/o/oauth2/auth?client_id=test&state=xyz123\\n');
  console.log('Paste the authorization code (or full callback URL) and press Enter:');
  let buf = '';
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', (c) => {
    buf += c;
    if (buf.includes('\\n')) {
      const code = buf.trim();
      if (code === 'BAD_CODE') {
        console.error('Error: invalid_grant');
        process.exit(1);
      }
      const outDir = path.join(process.env.HOME, '.gemini', 'antigravity-cli');
      fs.mkdirSync(outDir, { recursive: true });
      fs.writeFileSync(path.join(outDir, 'antigravity-oauth-token'), JSON.stringify({
        token: {
          access_token: 'ya29.new-access',
          token_type: 'Bearer',
          refresh_token: ${JSON.stringify(refresh)},
          expiry: '2026-12-11T12:00:00Z',
          expires_in: 3599,
        },
        auth_method: 'consumer',
        id_token_email: ${JSON.stringify(email)},
        writer_id: 'fake-agy',
      }));
      process.exit(0);
    }
  });
}
`;
  fs.writeFileSync(scriptPath, script, { mode: 0o755 });
  return scriptPath;
}

test('win32 reports unsupported cleanly', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-acct-win-'));
  try {
    const mgr = createAgyAccountManager({ homeDir: tmp, platform: 'win32' });
    const list = await mgr.listAccounts();
    assert.equal(list.ok, true);
    assert.equal(list.supported, false);
    assert.deepEqual(list.accounts, []);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('seeds active CLI/LS account, adds Pro via guided login, switches back and forth cleanly', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-acct-test-'));
  try {
    const cliTok = path.join(tmp, '.gemini', 'antigravity-cli', 'antigravity-oauth-token');
    const lsTok = path.join(tmp, '.gemini', 'jetski-standalone-oauth-token');
    fs.mkdirSync(path.dirname(cliTok), { recursive: true });
    fs.writeFileSync(cliTok, makeTokenJson('ultra@example.com', { refresh: '1//ultra-ref', expiry: '2026-12-11T09:30:00Z' }), { mode: 0o600 });
    fs.writeFileSync(lsTok, makeTokenJson('ultra@example.com', { refresh: '1//ultra-ref', expiry: '2026-12-01T18:00:00Z' }), { mode: 0o600 });

    const fakeAgy = createFakeAgyScript(tmp, { email: 'pro@example.com', refresh: '1//pro-ref' });
    let restartCalls = 0;

    const mgr = createAgyAccountManager({
      homeDir: tmp,
      platform: 'linux',
      agyBin: fakeAgy,
      cliTokenFile: cliTok,
      lsTokenFile: lsTok,
      detectLsProcessesImpl: async () => [{ pid: 99999, cmd: 'language_server --headless=true', isDesktopHub: false }],
      restartLsImpl: async () => {
        restartCalls += 1;
        return { restarted: true, killedPids: [99999], hadDesktopHubLs: false, systemdRestarted: true, systemdError: '' };
      },
      verifyCliImpl: async () => {
        const d = JSON.parse(fs.readFileSync(cliTok, 'utf8'));
        return { ok: true, email: d.id_token_email, raw: '' };
      },
    });

    // 1) Initial list auto-seeds ultra@example.com and exposes no tokens
    const init = await mgr.listAccounts({ currentLsEmail: 'ultra@example.com', currentLsPlan: { planName: 'Pro', tierName: 'Google AI Ultra' } });
    assert.equal(init.supported, true);
    assert.equal(init.accounts.length, 1);
    assert.equal(init.accounts[0].email, 'ultra@example.com');
    assert.equal(init.accounts[0].tierName, 'Google AI Ultra');
    assert.equal(init.accounts[0].isActive, true);
    assert.equal('token' in init.accounts[0], false);

    // 2) Start guided login in isolated HOME -> active files untouched!
    const started = await mgr.startLogin({ label: 'Pro 账号' });
    assert.equal(started.ok, true);
    assert.match(started.authUrl, /^https:\/\/accounts\.google\.com\/o\/oauth2\/auth\?/);
    assert.equal(JSON.parse(fs.readFileSync(cliTok, 'utf8')).id_token_email, 'ultra@example.com');

    // 3) Complete guided login with switchNow=true -> adds pro@example.com and switches both CLI + LS
    let hookEmail = '';
    const completed = await mgr.completeLogin({
      loginId: started.loginId,
      code: 'https://antigravity.google/oauth-callback?code=4/valid-code',
      switchNow: true,
      onLsRestarted: async ({ targetEmail }) => {
        hookEmail = targetEmail;
        return { lsVerified: true, quota: { ok: true, account: { email: targetEmail }, plan: { planName: 'Pro', tierName: 'Google AI Pro' } } };
      },
    });

    assert.equal(completed.ok, true);
    assert.equal(completed.added, true);
    assert.equal(completed.switched, true);
    assert.equal(completed.cliVerified, true);
    assert.equal(completed.lsVerified, true);
    assert.equal(hookEmail, 'pro@example.com');
    assert.equal(restartCalls, 1);
    assert.equal(JSON.parse(fs.readFileSync(cliTok, 'utf8')).id_token_email, 'pro@example.com');
    assert.equal(JSON.parse(fs.readFileSync(lsTok, 'utf8')).id_token_email, 'pro@example.com');
    assert.equal(completed.accounts.length, 2);

    // 4) Switch back to ultra@example.com
    const swBack = await mgr.switchAccount({
      accountId: safeEmailId('ultra@example.com'),
      onLsRestarted: async ({ targetEmail }) => ({ lsVerified: true, quota: { ok: true, account: { email: targetEmail } } }),
    });
    assert.equal(swBack.ok, true);
    assert.equal(restartCalls, 2);
    assert.equal(JSON.parse(fs.readFileSync(cliTok, 'utf8')).id_token_email, 'ultra@example.com');
    assert.equal(JSON.parse(fs.readFileSync(lsTok, 'utf8')).id_token_email, 'ultra@example.com');

    // 5) Refuse deleting active account, allow deleting inactive account
    await assert.rejects(
      () => mgr.deleteAccount({ accountId: safeEmailId('ultra@example.com') }),
      (err) => err.status === 409 && err.code === 'cannot_delete_active_account'
    );

    const upd = await mgr.updateAccountMeta({ accountId: safeEmailId('pro@example.com'), label: 'Office Pro' });
    assert.equal(upd.account.label, 'Office Pro');

    const del = await mgr.deleteAccount({ accountId: safeEmailId('pro@example.com') });
    assert.equal(del.deleted, true);
    assert.equal(del.accounts.length, 1);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
