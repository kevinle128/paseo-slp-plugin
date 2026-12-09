import { randomBytes } from "node:crypto";
import { realpathSync } from "node:fs";
import { chmod, constants, copyFile, cp, lstat, mkdir, mkdtemp, readdir, realpath, rm, symlink, utimes } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, join, relative, sep } from "node:path";
import { detectDaemonHome } from "../../daemon-home.ts";
import { inspectDirectoryChain } from "../../publication-files.ts";
import { AntigravityError } from "./wire.ts";

/**
 * Every agy process resumes the conversations left running in the store it
 * starts in, executing them with its own environment and MCP relays. A seat
 * therefore runs in a private store (`--gemini_dir`), and a probe in a
 * throwaway one, so no process ever resumes another process's turn.
 */
export interface StateRootConfig {
  /** Directory that holds one subdirectory per seat state root. */
  base: string;
  /** The user's own agy home; its read-only inputs are linked into each root. */
  sharedHome: string;
  /** Optional trusted parent directory; every path component below it through `base` must be a real directory, never a symlink. */
  anchor?: string;
}

export function defaultStateRootConfig(): StateRootConfig {
  const rawHome = detectDaemonHome().daemonHome;
  let daemonHome = rawHome;
  try {
    daemonHome = realpathSync(rawHome);
  } catch {
    // Home may not exist yet; open/sweep will canonicalize or fail closed.
  }
  return {
    base: join(daemonHome, "slp-runtime", "state", "antigravity"),
    sharedHome: join(homedir(), ".gemini"),
    anchor: daemonHome,
  };
}

function baseDirectoryChain(state: StateRootConfig, canonicalAnchor?: string): string[] {
  if (state.anchor === undefined) return [state.base];
  const rel = relative(state.anchor, state.base);
  if (rel === "" || rel.startsWith("..") || isAbsolute(rel)) {
    throw new AntigravityError("Antigravity state root base escapes its anchor", "INVALID_STATE_ROOT");
  }
  const levels: string[] = [];
  let current = canonicalAnchor ?? state.anchor;
  for (const segment of rel.split(sep)) {
    if (!segment) continue;
    current = join(current, segment);
    levels.push(current);
  }
  return levels;
}

async function ensureBaseDirectory(state: StateRootConfig): Promise<string> {
  if (state.anchor !== undefined) {
    const anchor = await realpath(state.anchor);
    const anchorStat = await lstat(anchor);
    if (!anchorStat.isDirectory() || anchorStat.isSymbolicLink()) {
      throw new AntigravityError("Antigravity state root anchor is not a real directory", "INVALID_STATE_ROOT");
    }
    const levels = baseDirectoryChain(state, anchor);
    for (const dir of levels) {
      await mkdir(dir, { mode: 0o700 }).catch(ignoreCode("EEXIST", undefined));
      const info = await lstat(dir);
      if (!info.isDirectory() || info.isSymbolicLink()) {
        throw new AntigravityError("Antigravity state root base is not a real directory", "INVALID_STATE_ROOT");
      }
    }
    return levels[levels.length - 1];
  }
  await mkdir(state.base, { recursive: true, mode: 0o700 });
  const info = await lstat(state.base);
  if (!info.isDirectory() || info.isSymbolicLink()) {
    throw new AntigravityError("Antigravity state root base is not a real directory", "INVALID_STATE_ROOT");
  }
  return state.base;
}

async function inspectBaseDirectory(state: StateRootConfig): Promise<string | null> {
  let levels: string[];
  if (state.anchor !== undefined) {
    const anchor = await realpath(state.anchor).catch(ignoreCode("ENOENT", null));
    if (anchor === null) return null;
    const anchorStat = await lstat(anchor);
    if (!anchorStat.isDirectory() || anchorStat.isSymbolicLink()) {
      throw new AntigravityError("Antigravity state root anchor is not a real directory", "INVALID_STATE_ROOT");
    }
    levels = baseDirectoryChain(state, anchor);
  } else {
    levels = [state.base];
  }
  const issue = await inspectDirectoryChain(levels);
  if (issue?.kind === "missing") return null;
  if (issue?.kind === "unsafe") {
    throw new AntigravityError("Antigravity state root base is not a real directory", "INVALID_STATE_ROOT");
  }
  return levels[levels.length - 1];
}

const ID = /^[a-f0-9]{16}$/;
export function newStateRootId(): string {
  return randomBytes(8).toString("hex");
}

// Linked from the user's home so a seat sees the same account, MCP servers,
// hooks and skills. An explicit list, each entry observed unchanged across
// `agy models` and a print turn run in a fresh root; backups, flags that other
// tools keep in the user's config and anything agy adds later stay out until
// they are proven read-only. A new top-level link therefore needs a release.
// agy rewrites config.json, projects/ and .migrated at start-up, so config.json
// is copied once (user settings still apply) and the rest is created per root.
// The sign-in file is linked too: agy keeps its login there when it does not use the keychain.
const SHARED_ROOT_ENTRIES = ["GEMINI.md", "skills", "extensions", "policies", "commands"];
const SHARED_STORE_ENTRIES = ["antigravity-oauth-token"];
const SHARED_CONFIG_ENTRIES = ["mcp_config.json", "hooks.json", "GEMINI.md", "skills", "plugins", "node_modules", "sidecars", "import_manifest.json"];

function ignoreCode<T>(code: string, fallback: T): (error: unknown) => T {
  return (error) => {
    if ((error as NodeJS.ErrnoException).code === code) return fallback;
    throw error;
  };
}

async function link(target: string, path: string): Promise<void> {
  await symlink(target, path).catch(ignoreCode("EEXIST", undefined));
}

async function linkExisting(sourceDir: string, targetDir: string, names: readonly string[]): Promise<void> {
  for (const name of names) {
    const source = join(sourceDir, name);
    if (await lstat(source).then(() => true, ignoreCode("ENOENT", false))) await link(source, join(targetDir, name));
  }
}

async function populate(root: string, sharedHome: string): Promise<void> {
  const config = join(root, "config");
  await mkdir(config, { recursive: true, mode: 0o700 });
  await linkExisting(sharedHome, root, SHARED_ROOT_ENTRIES);
  const store = join(root, "antigravity-cli");
  await mkdir(store, { recursive: true, mode: 0o700 });
  await linkExisting(join(sharedHome, "antigravity-cli"), store, SHARED_STORE_ENTRIES);
  const sharedConfig = join(sharedHome, "config");
  await linkExisting(sharedConfig, config, SHARED_CONFIG_ENTRIES);
  // EEXIST: this seat already owns a copy. ENOENT: the user has no config.json.
  const copied = await copyFile(join(sharedConfig, "config.json"), join(config, "config.json"), constants.COPYFILE_EXCL).then(
    () => true,
    (error: NodeJS.ErrnoException) => {
      if (error.code === "EEXIST" || error.code === "ENOENT") return false;
      throw error;
    },
  );
  if (copied) await chmod(join(config, "config.json"), 0o600);
}

// Roots a session of this plugin process holds or is opening, and roots the sweep
// is removing. A hold is taken before any await, so the sweep's last check before
// each removal sees an open that has started.
const heldRoots = new Set<string>();
const heldCanonical = new Map<string, string>();

function releaseHold(root: string): void {
  const canonical = heldCanonical.get(root);
  heldCanonical.delete(root);
  heldRoots.delete(root);
  if (canonical !== undefined) {
    heldRoots.delete(canonical);
  } else {
    for (const [raw, target] of heldCanonical) {
      if (target === root) {
        heldCanonical.delete(raw);
        heldRoots.delete(raw);
      }
    }
  }
}

function touch(root: string): Promise<void> {
  const now = new Date();
  return utimes(root, now, now).catch(ignoreCode("ENOENT", undefined));
}

/**
 * Create (or reopen) the private store of one seat and mark it in use. A root
 * has one holder: two agy processes in one store would resume each other's turns.
 */
export async function openSeatStateRoot(state: StateRootConfig, id: string): Promise<string> {
  if (!ID.test(id)) throw new AntigravityError("Invalid Antigravity state root id", "INVALID_STATE_ROOT");
  const root = join(state.base, id);
  if (heldRoots.has(root)) throw new AntigravityError("Antigravity state root is already in use by another session", "STATE_ROOT_IN_USE");
  heldRoots.add(root);
  let claimedTarget: string | null = null;
  try {
    return await building(async () => {
      const base = await ensureBaseDirectory(state);
      const target = join(base, id);
      if (target !== root) {
        if (heldRoots.has(target)) {
          throw new AntigravityError("Antigravity state root is already in use by another session", "STATE_ROOT_IN_USE");
        }
        heldRoots.add(target);
        claimedTarget = target;
        heldCanonical.set(root, target);
      }
      await mkdir(target, { mode: 0o700 }).catch(ignoreCode("EEXIST", undefined));
      const stat = await lstat(target);
      if (!stat.isDirectory() || stat.isSymbolicLink())
        throw new AntigravityError("Antigravity state root is not a real directory", "INVALID_STATE_ROOT");
      await populate(target, state.sharedHome);
      await touch(target);
      return target;
    });
  } catch (error) {
    if (claimedTarget !== null) {
      heldCanonical.delete(root);
      heldRoots.delete(claimedTarget);
    }
    heldRoots.delete(root);
    throw error;
  }
}

/**
 * The seat's session ended. The root stays, because the host resumes the
 * conversation later and sends no final-close signal; it counts as activity
 * so the idle sweep measures from now.
 */
export async function releaseSeatStateRoot(state: StateRootConfig, id: string): Promise<void> {
  if (!ID.test(id)) return;
  releaseHold(join(state.base, id));
  const base = await inspectBaseDirectory(state).catch(() => null);
  if (base !== null) await touch(join(base, id));
}

/** Remove a root that never held a conversation, such as a failed first start. */
export async function discardSeatStateRoot(state: StateRootConfig, id: string): Promise<void> {
  if (!ID.test(id)) return;
  releaseHold(join(state.base, id));
  // Best effort: a root that cannot be removed now is swept later and must not hide the caller's error.
  const base = await inspectBaseDirectory(state).catch(() => null);
  if (base !== null) await rm(join(base, id), { recursive: true, force: true }).catch(() => undefined);
}

const CONVERSATION_ID = /^[A-Za-z0-9-]+$/;

/**
 * Copy one conversation from the shared store into a seat root. The shared
 * copy stays where it is. Throws when the conversation is not in the shared store.
 */
export async function copySharedConversation(state: StateRootConfig, root: string, conversationId: string): Promise<void> {
  if (!CONVERSATION_ID.test(conversationId)) throw new AntigravityError("Antigravity conversation id is not a plain id", "INVALID_STATE_ROOT");
  const from = join(state.sharedHome, "antigravity-cli");
  const to = join(root, "antigravity-cli");
  const files = (await readdir(join(from, "conversations"))).filter((name) => name === conversationId || name.startsWith(`${conversationId}.`));
  if (files.length === 0) throw new AntigravityError("Antigravity conversation is not in the shared store", "CONVERSATION_NOT_FOUND");
  await mkdir(join(to, "conversations"), { recursive: true, mode: 0o700 });
  for (const name of files) await cp(join(from, "conversations", name), join(to, "conversations", name), { recursive: true, errorOnExist: true, force: false });
  await cp(join(from, "brain", conversationId), join(to, "brain", conversationId), { recursive: true, errorOnExist: true, force: false })
    .catch(ignoreCode("ENOENT", undefined));
}

const IDLE_ROOT_MS = 30 * 24 * 3600 * 1000;
const STALE_PROBE_MS = 3600 * 1000;
const ACTIVITY_ENTRY_LIMIT = 50_000;

/**
 * Newest modification time of a seat root: the root itself and everything under
 * its `antigravity-cli` store (conversations, brain, logs). Uses lstat only, so
 * a symlink is never followed. A store too large to measure, or an entry that
 * cannot be read, counts as active: the sweep must keep what it cannot judge.
 */
async function lastActivity(root: string, now: number): Promise<number> {
  let newest = (await lstat(root)).mtimeMs;
  const pending = [join(root, "antigravity-cli")];
  let seen = 0;
  try {
    while (pending.length > 0) {
      const directory = pending.pop() as string;
      const stat = await lstat(directory).catch(ignoreCode("ENOENT", null));
      if (stat === null) continue;
      newest = Math.max(newest, stat.mtimeMs);
      if (!stat.isDirectory()) continue;
      for (const name of await readdir(directory).catch(ignoreCode("ENOENT", [] as string[]))) {
        if (++seen > ACTIVITY_ENTRY_LIMIT) return now;
        pending.push(join(directory, name));
      }
    }
  } catch {
    return now;
  }
  return newest;
}

export interface SweepResult {
  removed: string[];
  failed: Array<{ root: string; error: unknown }>;
}

/**
 * Best-effort cleanup at plugin start: remove seat roots idle for 30 days that
 * no open session holds, and probe roots a crashed plugin left behind. The
 * host sends no final-close signal, so idleness is the only evidence a
 * conversation will not resume. One root that cannot be removed is reported and
 * does not stop the others.
 */
export async function sweepStateRoots(
  state: StateRootConfig,
  options: { now?: number; onMeasured?: (root: string) => void | Promise<void> } = {},
): Promise<SweepResult> {
  const now = options.now ?? Date.now();
  const result: SweepResult = { removed: [], failed: [] };
  const base = await inspectBaseDirectory(state);
  if (base === null) return result;
  const names = await readdir(base).catch(ignoreCode("ENOENT", [] as string[]));
  for (const name of names.sort()) {
    const root = join(base, name);
    const rawRoot = join(state.base, name);
    const isHeld = () => heldRoots.has(root) || heldRoots.has(rawRoot);
    const probe = name.startsWith("probe-");
    if (!probe && !ID.test(name)) continue;
    if (!probe && isHeld()) continue;
    try {
      const activity = probe ? (await lstat(root)).mtimeMs : await lastActivity(root, now);
      if (now - activity <= (probe ? STALE_PROBE_MS : IDLE_ROOT_MS)) continue;
      if (options.onMeasured) await options.onMeasured(root);
      // A session may have started opening this root while the activity was measured.
      if (!probe && isHeld()) continue;
      if (!probe) heldRoots.add(root);
      try {
        await rm(root, { recursive: true, force: true });
        result.removed.push(root);
      } finally {
        if (!probe) heldRoots.delete(root);
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") result.failed.push({ root, error });
    }
  }
  return result;
}

// A file-system failure while building a root surfaces as an AntigravityError, so
// a status check reports "unavailable" instead of rejecting.
async function building<T>(work: () => Promise<T>): Promise<T> {
  try {
    return await work();
  } catch (error) {
    if (error instanceof AntigravityError) throw error;
    throw new AntigravityError(`Antigravity state root could not be prepared (${error instanceof Error ? error.message : String(error)})`, "STATE_ROOT_ERROR");
  }
}

/** Run a catalog or status probe in a store that exists only for the call. */
export async function withProbeRoot<T>(state: StateRootConfig, run: (root: string) => Promise<T>): Promise<T> {
  const root = await building(async () => {
    const base = await ensureBaseDirectory(state);
    return mkdtemp(join(base, "probe-"));
  });
  try {
    await building(() => populate(root, state.sharedHome));
    return await run(root);
  } finally {
    // A root that cannot be removed now is swept later and must not hide the probe's own result.
    await rm(root, { recursive: true, force: true }).catch(() => undefined);
  }
}
