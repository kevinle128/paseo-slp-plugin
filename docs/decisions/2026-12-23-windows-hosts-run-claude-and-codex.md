# Windows hosts run Claude Code and Codex seats

- Status: Accepted
- Date: 2026-12-23
- Decided by: Human
- Source: Human answers on the assignment to make SLP usable on Windows
- Supersedes: none

## Context

Every layer refused Windows on purpose: executable lookup, launch sets,
activation and the desk bridge. Windows cannot run a shell launcher, has no Unix
socket path that Node can listen on, and keeps no POSIX permission bits.

## Decision

- Windows runs Claude Code and Codex seats. Other families are unavailable there.
- The desk uses a named pipe with the default access list. There is no TCP path.
- Privacy of files comes from the user profile folder. Mode checks do not run on
  Windows; SHA-256, link and type checks stay.
- The provider command is `[node, launcher.mjs]`, because `cmd.exe` cannot carry
  a line break in an argument.

## Consequences

- An executable-bit change is not visible on Windows. Git for Windows does not
  track it either.
- Another local account can take the pipe name while the plugin is stopped. The
  desk then stays unavailable. Revisit if hosts are shared between accounts.
- CI has no Windows job, so Windows proof comes from a manual run.
- A new family needs its own proof on Windows before it gets `windows: true`.
