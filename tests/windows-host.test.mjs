// Windows-host mechanisms. The line text is asserted on every platform; what needs a real
// Windows kernel (a .cmd child, a junction) runs only there.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { closeSync, constants, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createDirectMeasure, createTaskGitIo, measureMapSha256 } from '../plugin/server/desk-task-execution-host.ts';
import { snapshot } from '../plugin/server/runtime/cli/package.ts';
import { deskBridgePaths } from '../plugin/server/desk-store.ts';
import { roleInstructions } from '../plugin/server/runtime/cli/role-bundle.ts';
import { entryMode, modeMatches, openNoFollow, realpathSync as canonical } from '../plugin/server/runtime/filesystem.ts';
import { windowsInvocation } from '../plugin/shared/runtime/windows-command.mjs';

const windows = process.platform === 'win32';
function tmp(t) {
  const dir = mkdtempSync(join(realpathSync(tmpdir()), 'slp win & (x) %TEMP% ^'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('command: only a .cmd or .bat file on Windows goes through cmd.exe', () => {
  const direct = { args: ['a b'], windowsVerbatimArguments: false };
  assert.deepEqual(windowsInvocation('win32', 'C:\\cmd.exe', 'C:\\x.exe', ['a b']), { file: 'C:\\x.exe', ...direct });
  assert.deepEqual(windowsInvocation('linux', undefined, '/x.cmd', ['a b']), { file: '/x.cmd', ...direct });
  assert.deepEqual(windowsInvocation('win32', 'C:\\cmd.exe', 'C:\\a b\\x.CMD', ['app-server', '%P%', '']), {
    file: 'C:\\cmd.exe',
    args: ['/d', '/s', '/c', '"^"C:\\a^ b\\x.CMD^" app-server ^"^%P^%^" ^"^""'],
    windowsVerbatimArguments: true,
  });
  assert.throws(() => windowsInvocation('win32', undefined, 'C:\\x.cmd', ['a\nb']), /line break/);
});

if (windows) test('command: a real .cmd child receives every argument unchanged', t => {
  const dir = tmp(t);
  writeFileSync(join(dir, 'echo.mjs'), 'process.stdout.write(JSON.stringify(process.argv.slice(2)))');
  writeFileSync(join(dir, 'echo.cmd'), `@"${process.execPath}" "%~dp0echo.mjs" %*\r\n`);
  const args = ['--version', '{"a":"b c","p":"C:\\\\x\\\\"}', '%PATH%', 'a&b|c>d', 'tail\\', '', 'việt', '^x!', 'k=v'];
  const { file, args: line, windowsVerbatimArguments } = windowsInvocation('win32', process.env.ComSpec, join(dir, 'echo.cmd'), args);
  const child = spawnSync(file, line, { encoding: 'utf8', windowsVerbatimArguments });
  assert.deepEqual(JSON.parse(child.stdout), args, child.stderr);
});

test('open: a link is refused with and without O_NOFOLLOW; a real file opens', t => {
  const dir = tmp(t);
  const [file, link] = [join(dir, 'file'), join(dir, 'link')];
  writeFileSync(file, 'x');
  mkdirSync(join(dir, 'target'));
  symlinkSync(join(dir, 'target'), link, 'junction');
  // Windows never defines the constant; pass its absence explicitly to test that branch everywhere.
  for (const open of [path => openNoFollow(path, constants.O_RDONLY),
    path => openNoFollow(path, constants.O_RDONLY, undefined, null)]) {
    assert.throws(() => open(link), { code: 'ELOOP' });
    const fd = open(file);
    try { assert.equal(readFileSync(fd, 'utf8'), 'x'); } finally { closeSync(fd); }
  }
  // A link that takes the place of the file between the check and the open.
  const swap = path => openNoFollow(path, constants.O_RDONLY, undefined, null);
  const realOpen = fs.openSync;
  t.mock.method(fs, 'openSync', (path, ...rest) => {
    rmSync(path);
    writeFileSync(join(dir, 'other'), 'y');
    return realOpen(join(dir, 'other'), ...rest);
  });
  syncBuiltinESMExports();
  try { assert.throws(() => swap(file), { code: 'ELOOP' }); }
  finally { t.mock.restoreAll(); syncBuiltinESMExports(); }
  const created = openNoFollow(join(dir, 'new'), constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL, 0o600);
  closeSync(created);
});

test('modes: compared on POSIX, ignored on Windows', () => {
  assert.equal(modeMatches(0o666, 0o600, 'linux'), false);
  assert.equal(modeMatches(0o600, 0o600, 'darwin'), true);
  assert.equal(modeMatches(0o666, 0o600, 'win32'), true);
});

test('modes: a recorded Windows entry gets the bits Git gives its kind', () => {
  const stat = kind => ({ mode: 0o100666, isDirectory: () => kind === 'dir', isSymbolicLink: () => kind === 'link' });
  assert.deepEqual(['file', 'dir', 'link'].map(kind => entryMode(stat(kind), 'win32')), [0o644, 0o755, 0o777]);
  assert.equal(entryMode(stat('file'), 'linux'), 0o666);
});

test('desk: one pipe name per stable root, a socket file on POSIX', () => {
  const pipe = root => deskBridgePaths(root, 'win32').socketPath;
  assert.match(pipe('C:\\a\\slp-runtime'), /^\\\\\.\\pipe\\slp-desk-[0-9a-f]{32}$/);
  assert.equal(pipe('C:\\a\\slp-runtime'), pipe('C:\\a\\slp-runtime'));
  assert.notEqual(pipe('C:\\a\\slp-runtime'), pipe('C:\\b\\slp-runtime'));
  if (!windows) assert.equal(deskBridgePaths('/a/slp-runtime').socketPath, '/a/slp-runtime/state/enforcement/desk.sock');
});

if (windows) test('paths: every spelling of a Windows path gives the case on disk', t => {
  const dir = canonical(tmp(t));
  mkdirSync(join(dir, 'Repo'));
  const real = join(dir, 'Repo');
  for (const spelling of [real.toUpperCase(), real.toLowerCase(), real.replaceAll('\\', '/')]) assert.equal(canonical(spelling), real);
});

test('role text: Windows commands run in PowerShell from a path with a space and a quote', t => {
  const dir = canonical(tmp(t));
  const root = fileURLToPath(new URL('..', import.meta.url)).replace(/[\\/]$/, '');
  const runtime = join(dir, "it's here");
  mkdirSync(join(runtime, 'bin'), { recursive: true });
  writeFileSync(join(runtime, 'bin/slp.mjs'), 'console.log(JSON.stringify([process.argv.slice(2), process.env.SLP_RUNTIME_ROOT]))');
  const text = roleInstructions(root, 'lead', {
    SLP_MANAGED_RUNTIME: '1', SLP_NODE_BIN: process.execPath, SLP_RUNTIME_ROOT: runtime, SLP_DAEMON_HOME: dir,
  }, { platform: 'win32', carrier: false });
  assert.match(text, /The commands below are for PowerShell\./);
  const command = /^Policy recovery command: (.+)$/m.exec(text)[1];
  assert.ok(command.includes("it''s here") && command.startsWith("$env:SLP_MANAGED_RUNTIME='1'; "), command);
  if (!windows) return;
  const child = spawnSync('powershell.exe', ['-NoProfile', '-Command', command], { encoding: 'utf8' });
  assert.deepEqual(JSON.parse(child.stdout), [['instructions', 'lead'], runtime], child.stderr);
});

test('task base: a commit measures the same as its fresh checkout when Git writes CRLF and plain-file links', async t => {
  const dir = canonical(tmp(t));
  const repo = join(dir, 'repo'), lane = join(dir, 'lane');
  mkdirSync(repo);
  const git = (...args) => { const r = spawnSync('git', ['-C', repo, ...args], { encoding: 'utf8' }); assert.equal(r.status, 0, r.stderr); return r.stdout; };
  git('init', '-q'); git('config', 'core.autocrlf', windows ? 'true' : 'false');
  writeFileSync(join(repo, 'text.txt'), 'a\nb\n');
  writeFileSync(join(repo, 'data.bin'), Buffer.from([0, 10, 255, 10]));
  writeFileSync(join(repo, 'target'), 'text.txt');
  git('add', '.');
  git('update-index', '--add', '--cacheinfo', `120000,${git('hash-object', '-w', '--no-filters', 'target').trim()},link`);
  git('-c', 'user.name=t', '-c', 'user.email=t@example.invalid', 'commit', '-qm', 'base');
  git('worktree', 'add', '-q', '--detach', lane, 'HEAD');
  assert.equal(readFileSync(join(lane, 'text.txt'), 'utf8'), windows ? 'a\r\nb\r\n' : 'a\nb\n');
  const base = await createTaskGitIo().measureReference(repo, 'HEAD');
  assert.equal(measureMapSha256(await createDirectMeasure(snapshot)(lane)), base.reference.mapSha256);
});
