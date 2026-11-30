import type { RuntimeError } from './types.ts';
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { once } from 'node:events';
import { exitLikeChild } from './exit-like-child.mjs';

// Own the child lifecycle and NDJSON flow; adapters own protocol detection
// and instruction transforms. Some protocols require untouched frame bytes.
export async function runRoleProcess(command: string, args: string[], { protocol, transform, preserveUnchanged = false }: { protocol: boolean; transform: (message: unknown) => unknown; preserveUnchanged?: boolean }) {
  const child = spawn(command, args, {
    stdio: protocol ? ['pipe', 'pipe', 'inherit'] : 'inherit',
  });
  let exited = false;
  let abortedByWrapper = false;
  const fail = (error: unknown, wrapperAbort = false) => {
    console.error(`SLP: ${(error as RuntimeError).message}`);
    process.exitCode = 1;
    if (wrapperAbort && !exited) abortedByWrapper = true;
    child.kill();
    process.stdin.destroy();
  };
  child.on('error', error => fail(error));
  for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP'] as const) process.on(signal, () => child.kill(signal));
  child.on('exit', () => { exited = true; process.stdin.destroy(); });
  // `close` waits for the child's stdout, so every frame reaches the host first.
  child.on('close', (code, signal) => {
    if (exited && !abortedByWrapper) exitLikeChild(code, signal);
  });
  if (protocol) {
    child.stdout!.pipe(process.stdout);
    child.stdin!.on('error', (error: RuntimeError) => {
      if (error.code === 'EPIPE') { process.stdin.destroy(); return; }
      fail(error, true);
    });
    const lines = createInterface({ input: process.stdin, crlfDelay: Infinity });
    try {
      for await (const line of lines) {
        if (!line.trim()) continue;
        const message = JSON.parse(line);
        const next = transform(message);
        const output = (preserveUnchanged && next === message ? line : JSON.stringify(next)) + '\n';
        if (!child.stdin!.write(output)) await once(child.stdin!, 'drain');
      }
      child.stdin!.end();
    } catch (error) {
      if ((error as RuntimeError)?.code === 'EPIPE') { process.stdin.destroy(); return; }
      fail(error, true);
    }
  }
}
