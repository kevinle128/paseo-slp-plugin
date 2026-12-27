// The bound runtime follows the plugin. Seats read the bound candidate, not the
// plugin payload, so a plugin update changes nothing until a rebind. A host that
// a person already bound is rebound on the first connected API, with the same
// request as the "Update SLP runtime" button with blank path fields. A host with
// no binding stays untouched: first activation is a manual act. All state is in
// memory, so each plugin load starts fresh.
import { randomUUID } from "node:crypto";
import { homedir } from "node:os";
import { join } from "node:path";
import { realpathSync } from "./runtime/filesystem.ts";
import type { ConnectedDaemon, Manager } from "../shared/contracts.ts";
import { detectDaemonHome } from "./daemon-home.ts";
import type { Journal } from "./journal.ts";

/** The part of the host notification API in use. Older hosts do not have it. */
export type Notify = (input: {
  title: string;
  body: string;
  open: { type: "screen"; screenId: string };
}) => Promise<unknown>;

/** The host cuts a longer notification body, which would drop the instruction. */
const BODY_LIMIT = 500;
const INSTRUCTION = "\nOpen SLP, Maintenance, Runtime setup.";
/** A configuration edit during planning is transient; a permanent one is not retried. */
const ATTEMPT_LIMIT = 3;

/** A notification can leave the machine as a push message, so the user's home
 *  directory, which names the account, becomes "~". Conflict messages can hold
 *  the canonical form of a linked home, so that form goes first. */
function withoutHome(text: string): string {
  const home = homedir();
  let canonical = home;
  try {
    canonical = realpathSync(home);
  } catch {
    // A home that does not resolve has only its configured form.
  }
  // A home of "/" would turn every separator into "~".
  return [canonical, home].reduce((out, path) => (path.length > 1 ? out.replaceAll(path, "~") : out), text);
}

export function createRuntimeFollow(deps: {
  journal: Pick<Journal, "read">;
  manager: Pick<Manager, "activate" | "status">;
  candidateSha256: string;
  notify?: Notify;
}) {
  let running = false;
  let settled = false;
  let attempts = 0;
  let lastOperationId: string | undefined;
  let notified = false;

  function report(
    reason: { code: string; message: string } = { code: "UPDATE_FAILED", message: "The daemon gave no reason." },
  ): void {
    const { notify } = deps;
    if (notified || notify === undefined) return;
    notified = true;
    const body = withoutHome(`${reason.code}: ${reason.message}`).slice(0, BODY_LIMIT - INSTRUCTION.length) + INSTRUCTION;
    // Not awaited: a notification that never settles must not stop later looks.
    void Promise.resolve()
      .then(() => notify({ title: "SLP runtime was not updated", body, open: { type: "screen", screenId: "manager" } }))
      .catch(() => {});
  }

  async function look(paseo: ConnectedDaemon): Promise<void> {
    const home = realpathSync(detectDaemonHome().daemonHome);
    const receipt = deps.journal.read(join(home, "slp-runtime"));
    if (!receipt?.binding || receipt.target.daemonHome !== home || receipt.binding.candidateSha256 === deps.candidateSha256) {
      settled = true;
      return;
    }
    const { target } = receipt;
    const status = await deps.manager.status(
      { schemaVersion: 1, target, ...(lastOperationId === undefined ? {} : { operationId: lastOperationId }) },
      paseo,
    );
    if (status.state === "RECOVERY_REQUIRED") {
      report(status.conflicts[0] ?? { code: status.state, message: "The runtime journal needs reconciliation." });
      return;
    }
    if (status.state !== "ACTIVE") return;
    // An operation can end between the journal read above and this status.
    if (status.binding?.candidateSha256 === deps.candidateSha256) {
      settled = true;
      return;
    }
    // Still on the old candidate after our own request: that request failed.
    if (lastOperationId !== undefined
      && (attempts >= ATTEMPT_LIMIT || !status.conflicts.every(conflict => conflict.code === "RAW_LIVE_DIVERGENCE"))) {
      settled = true;
      report(status.conflicts[0]);
      return;
    }
    const operationId = randomUUID();
    const result = await deps.manager.activate({
      schemaVersion: 1,
      target,
      operationId,
      authority: { exclusiveAdministrativeWindow: true, verifiedHostHomeMapping: true },
      candidateSha256: deps.candidateSha256,
      adoptIdentical: false,
      binaries: {},
    }, paseo);
    if (result.accepted) {
      lastOperationId = operationId;
      attempts += 1;
    } else if (!result.conflicts.some(conflict => conflict.code === "BUSY")) {
      settled = true;
      report(result.conflicts[0]);
    }
  }

  return {
    /** Takes a connected API. Returns at once: callers are hooks and RPC
     *  handlers that must not wait for the update or fail because of it. */
    note(paseo: ConnectedDaemon | undefined): void {
      if (paseo === undefined || running || settled) return;
      running = true;
      void look(paseo).catch(() => {}).finally(() => { running = false; });
    },
  };
}
