import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const helper = fileURLToPath(new URL('../plugin/server/runtime/cli/exit-like-child.mjs', import.meta.url));

// Runs a wrapper process whose child is `argv`, and returns how the wrapper ended.
function wrapperEnding(argv, wrapperPrelude = '') {
  const wrapper = `
    import { spawn } from 'node:child_process';
    import { exitLikeChild } from ${JSON.stringify(helper)};
    ${wrapperPrelude}
    const child = spawn(${JSON.stringify(argv[0])}, ${JSON.stringify(argv.slice(1))}, { stdio: 'inherit' });
    child.on('exit', exitLikeChild);
  `;
  const { status, signal } = spawnSync(process.execPath, ['--input-type=module', '-e', wrapper], { timeout: 10000 });
  return { status, signal };
}
const node = script => [process.execPath, '-e', script];

test('a child exit code passes through unchanged', () => {
  assert.deepEqual(wrapperEnding(node('process.exit(3)')), { status: 3, signal: null });
  assert.deepEqual(wrapperEnding(node('process.exit(0)')), { status: 0, signal: null });
});

test('a child killed by SIGKILL makes the wrapper die by SIGKILL, not exit 143', () => {
  assert.deepEqual(wrapperEnding(node("process.kill(process.pid, 'SIGKILL')")), { status: null, signal: 'SIGKILL' });
});

test('a forwarded SIGTERM handler does not stop the wrapper from dying by SIGTERM', () => {
  const ending = wrapperEnding(node("process.kill(process.pid, 'SIGTERM')"), "process.on('SIGTERM', () => {});");
  assert.deepEqual(ending, { status: null, signal: 'SIGTERM' });
});

test('a signal the wrapper ignores still gives the shell-style exit code', () => {
  // Node ignores SIGPIPE, so raising it on the wrapper does not end the process.
  assert.deepEqual(wrapperEnding(['/bin/sh', '-c', 'kill -PIPE $$']), { status: 141, signal: null });
});

test('a protocol wrapper forwards the last frame, then dies by the child signal', () => {
  const roleProcess = fileURLToPath(new URL('../plugin/server/runtime/cli/role-process.ts', import.meta.url));
  const child = "process.stdout.write(JSON.stringify({ last: true }) + '\\n', () => process.kill(process.pid, 'SIGKILL'))";
  const wrapper = `
    import { runRoleProcess } from ${JSON.stringify(roleProcess)};
    await runRoleProcess(process.execPath, ['-e', ${JSON.stringify(child)}], { protocol: true, transform: m => m });
  `;
  const { status, signal, stdout } = spawnSync(process.execPath, ['--input-type=module', '-e', wrapper], { input: '', encoding: 'utf8', timeout: 10000 });
  assert.equal(stdout, '{"last":true}\n');
  assert.deepEqual({ status, signal }, { status: null, signal: 'SIGKILL' });
});

test('a child killed by SIGUSR1 exits with 128 + SIGUSR1 without starting the V8 inspector', () => {
  const wrapper = `
    import { spawn } from 'node:child_process';
    import { exitLikeChild } from ${JSON.stringify(helper)};
    const child = spawn('/bin/sh', ['-c', 'kill -USR1 $$'], { stdio: 'inherit' });
    child.on('exit', exitLikeChild);
  `;
  const { status, signal, stderr } = spawnSync(process.execPath, ['--input-type=module', '-e', wrapper], { encoding: 'utf8', timeout: 10000 });
  assert.equal(signal, null);
  assert.equal(status > 128, true);
  assert.doesNotMatch(stderr, /Debugger listening/i);
});

test('runRoleProcess exits 1 on spawn failure instead of wrapping negative errno', () => {
  const roleProcess = fileURLToPath(new URL('../plugin/server/runtime/cli/role-process.ts', import.meta.url));
  const wrapper = `
    import { runRoleProcess } from ${JSON.stringify(roleProcess)};
    await runRoleProcess('/nonexistent/slp-missing-binary', [], { protocol: false, transform: m => m });
  `;
  const { status, signal, stderr } = spawnSync(process.execPath, ['--input-type=module', '-e', wrapper], { encoding: 'utf8', timeout: 10000 });
  assert.deepEqual({ status, signal }, { status: 1, signal: null });
  assert.match(stderr, /SLP:/);
});

test('runRoleProcess exits 1 on protocol transform failure instead of re-raising its own SIGTERM', () => {
  const roleProcess = fileURLToPath(new URL('../plugin/server/runtime/cli/role-process.ts', import.meta.url));
  const wrapper = `
    import { runRoleProcess } from ${JSON.stringify(roleProcess)};
    await runRoleProcess(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {
      protocol: true,
      transform: () => { throw new Error('rejected prompt'); },
    });
  `;
  const { status, signal, stderr } = spawnSync(process.execPath, ['--input-type=module', '-e', wrapper], { input: '{}\n', encoding: 'utf8', timeout: 10000 });
  assert.deepEqual({ status, signal }, { status: 1, signal: null });
  assert.match(stderr, /SLP: rejected prompt/);
});
