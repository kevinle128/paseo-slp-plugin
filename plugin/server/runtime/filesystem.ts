// Syscall primitives shared by the CLI recovery and durable plugin stores.
import { closeSync, constants, fstatSync, fsyncSync, lstatSync, openSync, realpathSync as nodeRealpathSync } from "node:fs";

export const PRIVATE_DIR_MODE = 0o700;
export const PRIVATE_FILE_MODE = 0o600;

export function lstatOrNull(path: string) {
  try {
    return lstatSync(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}

/** One spelling for one path. Node's own realpathSync keeps the caller's letter case on
 * Windows, so two spellings of a repository would get two ledgers; the native call returns
 * the case on disk. POSIX keeps the existing call, and with it every recorded key. */
export const realpathSync: (path: string) => string =
  process.platform === "win32" ? path => nodeRealpathSync.native(path) : path => nodeRealpathSync(path);

/** Permission bits for a recorded entry. Windows has none, so each kind gets the bits
 * that Git gives an ordinary entry. */
export function entryMode(
  stat: { mode: number; isDirectory(): boolean; isSymbolicLink(): boolean }, platform: string = process.platform,
): number {
  if (platform !== "win32") return stat.mode & 0o777;
  return stat.isSymbolicLink() ? 0o777 : stat.isDirectory() ? 0o755 : 0o644;
}

/** Windows keeps no POSIX permission bits: every writable file reads back 0666.
 * Privacy there comes from the ACL of the user profile. */
export function modeMatches(actual: number, expected: number, platform: string = process.platform): boolean {
  return platform === "win32" || actual === expected;
}

/** Open without following a symbolic link. Windows has no O_NOFOLLOW (the constant is
 * undefined there, which would silently follow), so refuse a link before the open, and
 * after it require that the path itself, not a link target, is the opened file. */
export function openNoFollow(
  path: string, flags: number, mode?: number, noFollow: number | null = constants.O_NOFOLLOW ?? null,
): number {
  if (noFollow !== null) return openSync(path, flags | noFollow, mode);
  const refuse = () => Object.assign(new Error(`ELOOP: symbolic link refused, open '${path}'`), { code: "ELOOP", path });
  if (lstatSync(path, { throwIfNoEntry: false })?.isSymbolicLink()) throw refuse();
  const fd = openSync(path, flags, mode);
  try {
    const opened = fstatSync(fd, { bigint: true });
    const named = lstatSync(path, { bigint: true, throwIfNoEntry: false });
    // A link has its own identity, so this also refuses one that appeared before the open.
    if (named === undefined || named.dev !== opened.dev || named.ino !== opened.ino) throw refuse();
    return fd;
  } catch (error) {
    closeSync(fd);
    throw error;
  }
}

export function fsyncDirectory(path: string, platform: string) {
  if (platform === "win32") return;
  const fd = openSync(path, "r");
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}
