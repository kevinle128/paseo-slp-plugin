// Plain JavaScript: the gate and the shim load it before any native TypeScript import.
import { constants } from 'node:os';

// A wrapper ends the way its child ended. When the child dies by a signal, the
// wrapper raises the same signal on itself, so the host sees the real cause
// (SIGKILL, SIGABRT, SIGTERM) and not one fixed exit code for every signal.
/** @param {number | null} code @param {NodeJS.Signals | null} signal */
export function exitLikeChild(code, signal) {
  if (!signal) {
    process.exitCode = code !== null && code >= 0 ? code : 1;
    return;
  }
  // Node ignores some signals (SIGPIPE). The shell-style code keeps the exit non-zero then.
  process.exitCode = 128 + (constants.signals[signal] ?? 0);
  // Node's native SIGUSR1 handler opens the V8 inspector even with no JS listeners.
  if (signal === 'SIGUSR1') return;
  process.removeAllListeners(signal);
  // Flush output already written to stdout before the wrapper dies.
  process.stdout.write('', () => process.kill(process.pid, signal));
}
