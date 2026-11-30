const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { EventEmitter } = require('node:events');
const { spawnSync } = require('node:child_process');
const { createUpdater, newerThan, safeRelease, githubErrorMessage } = require('../lib/updater');

const release = {
  tagName: 'v1.4.0', name: '1.4.0', body: '修复同步问题', isDraft: false, isPrerelease: false,
  assets: [{ name: 'ubc-assignment-manager-1.4.0-windows.zip' }, { name: 'ubc-assignment-manager-1.4.0-windows.zip.sha256' }],
};

test('only a newer stable release with the matching Windows package and checksum is offered', () => {
  assert.equal(newerThan('v1.2.0', '1.1.0'), true);
  assert.equal(newerThan('v1.1.0', '1.1.0'), false);
  assert.equal(newerThan('v1.0.9', '1.1.0'), false);
  assert.equal(newerThan('main', '1.1.0'), false);
  assert.equal(safeRelease(release, 'win32').version, '1.4.0');
  assert.equal(safeRelease({ tag_name: 'v1.4.0', name: '1.4.0', body: 'API response', draft: false, prerelease: false,
    assets: release.assets }, 'win32').version, '1.4.0');
  assert.equal(safeRelease({ ...release, isPrerelease: true }, 'win32'), null);
  assert.equal(safeRelease({ ...release, assets: [release.assets[0]] }, 'win32'), null);
});

test('macOS offers matching DMG and ZIP archives with checksums for manual installation', async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'ubc-mac-update-'));
  const macRelease = { ...release, assets: [
    ...release.assets,
    { name: 'ubc-assignment-manager-1.4.0-macos-arm64.dmg' },
    { name: 'ubc-assignment-manager-1.4.0-macos-arm64.dmg.sha256' },
    { name: 'ubc-assignment-manager-1.4.0-macos-arm64.zip' },
    { name: 'ubc-assignment-manager-1.4.0-macos-arm64.zip.sha256' },
  ] };
  try {
    assert.equal(safeRelease(release, 'darwin', 'arm64'), null);
    assert.equal(safeRelease(macRelease, 'darwin', 'x64'), null);
    assert.equal(safeRelease({ ...macRelease, assets: macRelease.assets.slice(0, -1) }, 'darwin', 'arm64'), null);
    const updater = createUpdater({ platform: 'darwin', arch: 'arm64', directory,
      fetchImpl: async () => Response.json(macRelease) });
    const result = await updater.check();
    assert.equal(result.kind, 'available');
    assert.equal(result.updateMode, 'manual');
    assert.equal(result.canInstall, false);
    assert.match(result.release.assetUrl, /macos-arm64\.dmg$/);
    assert.match(result.release.zipUrl, /macos-arm64\.zip$/);
    assert.equal(result.release.zipChecksumName, 'ubc-assignment-manager-1.4.0-macos-arm64.zip.sha256');
    await assert.rejects(updater.install(), /手动安装更新/);
  } finally { fs.rmSync(directory, { recursive: true, force: true }); }
});

test('startup check reports no package, then detects an update without sending credentials to the UI', async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'ubc-update-check-'));
  let calls = 0;
  const updater = createUpdater({ fetchImpl: async () => {
    calls++;
    if (calls === 1) return new Response('', { status: 404 });
    return Response.json(release);
  }, directory, platform: 'win32', now: () => 1000 });
  try {
    assert.equal((await updater.check()).kind, 'no_package');
    assert.equal((await updater.check()).kind, 'no_package');
    assert.equal(calls, 1);
    const result = await updater.check(true);
    assert.equal(result.kind, 'available');
    assert.equal(result.release.version, '1.4.0');
    assert.equal(JSON.stringify(result).includes('token'), false);
  } finally { fs.rmSync(directory, { recursive: true, force: true }); }
});

test('temporary GitHub failures retry and error messages distinguish timeout from DNS', async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'ubc-update-retry-'));
  let calls = 0;
  const updater = createUpdater({ fetchImpl: async () => {
    calls += 1;
    if (calls < 3) throw Object.assign(new Error('request timed out'), { code: 'ETIMEDOUT' });
    return Response.json(release);
  }, directory, platform: 'win32', wait: async () => {}, now: () => 1000 });
  try {
    assert.equal((await updater.check()).kind, 'available');
    assert.equal(calls, 3);
    assert.match(githubErrorMessage(Object.assign(new Error('timeout'), { code: 'ETIMEDOUT' }), '检查更新'), /超时.*自动重试/);
    assert.match(githubErrorMessage(Object.assign(new Error('getaddrinfo'), { code: 'ENOTFOUND' })), /DNS/);
  } finally { fs.rmSync(directory, { recursive: true, force: true }); }
});

test('a successful release check is reused across app restarts for six hours', async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'ubc-update-cache-'));
  const checkedAt = Date.parse('2026-10-04T12:00:00.000Z');
  try {
    const first = createUpdater({ fetchImpl: async () => Response.json(release), directory, platform: 'win32', now: () => checkedAt });
    assert.equal((await first.check()).kind, 'available');
    const second = createUpdater({ fetchImpl: async () => { throw new Error('network should not be used'); },
      directory, platform: 'win32', now: () => checkedAt + 60_000 });
    const cached = await second.check();
    assert.equal(cached.kind, 'available');
    assert.equal(cached.release.version, '1.4.0');
    assert.equal(cached.checkedAt, '2026-10-04T12:00:00.000Z');
  } finally { fs.rmSync(directory, { recursive: true, force: true }); }
});

test('the updater authorizes installation only after checksum and installer readiness', async () => {
  const temporary = fs.mkdtempSync(path.join(os.tmpdir(), 'ubc-update-test-'));
  let valid = true;
  let ready = false;
  let launches = 0;
  let stage;
  fs.writeFileSync(path.join(temporary, 'install-update.ps1'), 'fixture');
  const download = async (url, target) => {
    assert.match(url, /^https:\/\/github\.com\/AnonChihaya0908\/ubc-assignment-manager\/releases\/download\//);
    assert.doesNotMatch(url, /token|PRIVATE/i);
    const filename = path.basename(target);
    const bytes = Buffer.from('test package bytes');
    fs.writeFileSync(target, filename.endsWith('.sha256')
      ? `${valid ? crypto.createHash('sha256').update(bytes).digest('hex') : '0'.repeat(64)}  ubc-assignment-manager-1.4.0-windows.zip`
      : bytes);
  };
  const start = (program, args, options) => {
    assert.equal(program, 'powershell.exe');
    assert.equal(options.windowsHide, true);
    assert.notEqual(options.detached, true);
    assert.ok(args.includes('-Launch'));
    stage = args[args.indexOf('-StageDirectory') + 1];
    assert.equal(args[args.indexOf('-File') + 1], path.join(stage, 'install-update.ps1'));
    assert.equal(fs.existsSync(path.join(stage, 'apply')), false);
    launches++;
    const child = new EventEmitter();
    queueMicrotask(() => {
      if (ready) fs.writeFileSync(path.join(stage, 'ready'), '');
      child.emit('exit', 0);
    });
    return child;
  };
  try {
    const updater = createUpdater({ fetchImpl: async () => Response.json(release), download, start,
      directory: temporary, appDirectory: temporary, platform: 'win32' });
    await updater.check();
    valid = false;
    await assert.rejects(updater.install(), /校验失败/);
    assert.equal(launches, 0);
    valid = true;
    await assert.rejects(updater.install(), /未确认接手/);
    assert.equal(updater.status().installing, false);
    assert.equal(fs.existsSync(stage), false);
    ready = true;
    const installed = await updater.install();
    assert.equal(installed.attempt, path.basename(stage));
    assert.equal(installed.version, '1.4.0');
    assert.equal(fs.existsSync(path.join(stage, 'apply')), true);
    await assert.rejects(updater.install(), /更新正在进行/);
  } finally {
    fs.rmSync(temporary, { recursive: true, force: true });
  }
});

test('Windows installer restores the old program and user data when the new app fails health check',
  { skip: process.platform !== 'win32', timeout: 45000 }, () => {
    const temporary = fs.mkdtempSync(path.join(os.tmpdir(), 'ubc-rollback-test-'));
    const app = path.join(temporary, 'app');
    const source = path.join(temporary, 'package', 'UBC作业管理工具');
    const updates = path.join(temporary, 'updates');
    const stage = path.join(updates, 'download-fixture');
    const executable = path.join(process.env.WINDIR, 'System32', 'whoami.exe');
    try {
      for (const root of [app, source]) {
        fs.mkdirSync(root, { recursive: true });
        for (const folder of ['lib', 'public', 'runtime']) {
          fs.mkdirSync(path.join(root, folder));
          fs.writeFileSync(path.join(root, folder, 'marker.txt'), root === app ? 'old' : 'new');
        }
        for (const file of ['notify.ps1', 'tray.ps1', 'README.md', 'install-update.ps1']) fs.writeFileSync(path.join(root, file), root === app ? 'old' : 'new');
        fs.copyFileSync(executable, path.join(root, 'UBC作业管理工具.exe'));
        fs.copyFileSync(executable, path.join(root, '卸载 UBC作业管理工具.exe'));
        fs.copyFileSync(executable, path.join(root, 'runtime', 'node.exe'));
        fs.writeFileSync(path.join(root, 'app.js'), root === app ? 'old' : 'new');
        fs.writeFileSync(path.join(root, 'package.json'), JSON.stringify({ version: root === app ? '1.1.0' : '1.2.0' }));
      }
      fs.mkdirSync(path.join(app, '.local-data'));
      fs.writeFileSync(path.join(app, '.local-data', 'private.txt'), 'preserve me');
      fs.mkdirSync(stage, { recursive: true });
      fs.writeFileSync(path.join(stage, 'apply'), '');
      const archive = path.join(stage, 'ubc-assignment-manager-1.2.0-windows.zip');
      const packer = path.join(temporary, 'pack.ps1');
      fs.writeFileSync(packer, 'param([string]$SourceDir,[string]$Archive)\nCompress-Archive -LiteralPath $SourceDir -DestinationPath $Archive -Force\n');
      const packed = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-File', packer,
        '-SourceDir', source, '-Archive', archive],
      { encoding: 'utf8', timeout: 15000, windowsHide: true });
      assert.equal(packed.status, 0, packed.stderr);
      const installer = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass',
        '-File', path.join(__dirname, '..', 'install-update.ps1'), '-Archive', archive, '-AppDirectory', app,
        '-StageDirectory', stage, '-Version', '1.2.0', '-ParentPid', '2147483647',
        '-HealthUrl', 'http://127.0.0.1:65534/api/state', '-HealthAttempts', '1'],
      { encoding: 'utf8', timeout: 30000, windowsHide: true });
      assert.equal(installer.status, 0, installer.stderr);
      const result = JSON.parse(fs.readFileSync(path.join(updates, 'last-update.json'), 'utf8').replace(/^\uFEFF/, ''));
      assert.equal(result.state, 'failed');
      assert.match(result.detail, /新版应用未能启动。 已恢复旧版。/);
      assert.equal(fs.readFileSync(path.join(app, 'app.js'), 'utf8'), 'old');
      assert.equal(fs.readFileSync(path.join(app, 'lib', 'marker.txt'), 'utf8'), 'old');
      assert.equal(fs.readFileSync(path.join(app, '.local-data', 'private.txt'), 'utf8'), 'preserve me');
    } finally {
      fs.rmSync(temporary, { recursive: true, force: true, maxRetries: 6, retryDelay: 100 });
    }
  });
