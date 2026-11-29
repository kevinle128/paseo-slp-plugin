# Every Antigravity process owns its state root

- Status: Accepted
- Date: 2026-11-29
- Decided by: Lead, on the Human assignment
- Source: Human assignment to isolate concurrent `slp-antigravity-*` seats
- Supersedes: none

## Context

Each `agy` start resumes the conversations left running in the store it opens
(`Resuming N conversation(s) interrupted by server restart`) and runs them with
the starting process's own environment and MCP relays. Seat drivers and the
`--version` and `models` probes all used the one shared store under the user's
`~/.gemini`, so a new seat or a status check took over another seat's live turn:
foreign steps in its conversation, another seat's identity and MCP relays. A
failed process signal (`EPERM`) was also rethrown from timers and exited the
whole plugin, and agy dropped tools whose `mcp_<server>_<tool>` name exceeded
64 characters.

## Decision

- The plugin starts every agy process with its own `--gemini_dir`. A seat has a
  private root under the plugin state directory; a catalog or status probe has
  a throwaway root that is removed afterwards. `HOME` is unchanged, so agent
  shells keep their git, ssh and npm configuration.
- A root links an explicit allowlist of the user's read inputs (MCP servers,
  hooks, skills, plugins, extensions, policies, commands, `GEMINI.md`) and
  keeps its own `config.json` copy, `projects/` and conversation store, because
  agy rewrites those at start-up. Each linked entry was observed unchanged
  across `agy models` and a print turn in a fresh root (`spike-results.md` in
  the plan). Backup files, flags that other tools keep in the user's config
  and entries agy adds later are not linked until they are proven read-only.
  Authentication still comes from the login keychain.
- A root has one holder. A second open of a root a session of this plugin
  already holds fails with `STATE_ROOT_IN_USE`, so two sessions with the same
  persistence never share a store.
- New sessions persist as version 4 with the root id. Retained version 1-3
  sessions have their one conversation copied into a new root on open. If the
  copy fails for any reason, the open fails with `STATE_ROOT_MIGRATION_FAILED`,
  the partly built root is removed and the retained persistence is unchanged,
  so a later open tries again. No code path starts agy in the shared store:
  agy there would resume every other live seat's turn. The user can start a new
  conversation instead. A successful move shows a notice; the original stays in
  the shared store and `agy conversations clean` removes it.
- The spawn helpers refuse to start without an absolute root, and the
  activation `--version` probe runs in a throwaway root too. A probe that times
  out is killed and reaped before its root is removed. Group signal failures
  never throw, and new MCP namespaces use 16 hex characters.
- Catalog admission requires agy 1.5.20, the first release verified to honour
  the flag and to reject an unknown `--conversation` id.
- Rejected: one `agy acp` broker (ACP behaviour unverified, and other agy
  processes would still resume) and a start lock (does not cover starts outside
  the plugin and stalls under load).

## Consequences

- `--gemini_dir` is a hidden flag; a future agy may change it. The version floor
  and the fail-closed admission check turn that into a visible error, not a
  silent return to the shared store. Revisit when agy documents a supported way
  to relocate its store.
- Seats cost disk: the host sends no final-close signal and resumes after a
  close, so a closed seat keeps its root. The plugin removes roots idle for 30
  days that no open session holds, and stale probe roots, when it starts. Idle
  means no file under the root's `antigravity-cli` store changed for 30 days;
  an open that starts during the sweep keeps its root. A session that never
  persists a conversation removes its root when it closes.
- A seat sees changes to the user's agy configuration only through its links; an
  allowlisted entry the user adds appears on the next open, any other new entry
  needs a plugin release, and `config.json` is a copy.
- The bare `--version` probe the host runs through the sentinel gate
  (`bin/slp-gate.mjs`) passes through to agy without `--gemini_dir`. The gate
  does not know the family, so it is not changed here; see the open follow-up
  in the plan.
- Conversations moved out of the shared store are copied, not deleted; the user
  can remove the old copies with `agy conversations clean`.
