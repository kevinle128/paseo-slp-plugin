# The bound runtime follows the plugin

- Status: Accepted
- Date: 2026-12-27
- Decided by: Human
- Source: Human requests of 2026-12-27 ("khi update plugin thì runtime phải tự update theop": the runtime must update itself when the plugin updates; approval of the failure notification with its reason)
- Supersedes: none

## Context

Seats read the bound candidate, not the plugin payload, so a plugin update changed nothing until a person pressed "Update SLP runtime". A host stayed on an old candidate after one failed activation.

## Decision

A host that a person already bound is rebound to the packaged candidate on the first connected call after a plugin load, with the same request as the button with blank path fields. A host without a binding is never activated. A failed or interrupted update sends one notification with the reason.

## Consequences

The request sets both authority acknowledgments with no person at the screen. The Human request above is the standing grant; host and home come from the receipt of the person's activation. The exclusive administrative window is not proven. The drift check, the owned-key patch through the daemon and the classification after the patch protect the config, as for the button. A raw file edit between the last read and the patch stays possible. Nothing starts the update while no app is connected and no agent is created, and the first seat created may still get the old role text. Interrupted updates are not reconciled automatically.
