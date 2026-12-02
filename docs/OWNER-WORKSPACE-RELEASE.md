# Owner workspace release

The Owner workspace is linked from the existing authenticated local demo. The
existing release marker enables the workspace only for the running boot commit.
The formal service uses the canonical gateway for private Owner retrieval and
rechecks the source and version before passing bounded quotations to the local
companion. The companion keeps its own single-Owner workspace and lesson store.
Formal memory writes are out of scope for this release.

The companion uses the previously verified 9B and Flash-Next Sandbox runtime.
It switches the resident Sandbox when changing models and releases it after
15 minutes without a request. It checks the asset inventory and each file hash
before startup. The browser can plan, inspect, and stop work. Actual document
creation and local Worker execution require a plan and source readback in the
separate interactive Owner terminal. The Owner types the displayed `REVIEW`
line and then a fresh native confirmation. External dispatch remains a proposal.

The companion requires a private Owner state directory and fails closed if its
ACL admits other principals. Provision that exact directory only during an
approved installation. Keep the Owner private state outside the Sandbox maps.
The mapped input and code are read-only and the Sandbox network is disabled.

## Backup and cutover

Use one exact candidate commit and asset manifest. Stage the source capture,
isolated restore and an independent readback as separate bounded operations.
Bind the manifest, snapshot, complete four-table contents and file inventory to
the exact candidate and original capture expiry. The existing combined backup
receipt format and readiness authority remain in force until the staged native
coordinator and verifier complete their own review. Use no diagnostic readiness
ID to authorize the workspace release.

The release transaction retires the temporary diagnostic hook and its three
matching helper files after preserving their exact bytes. Preserve the live
launcher overlay and the previously captured base entry. Recovery disables the
release marker and stops the Owner companion, verifies the Sandbox is absent,
then restores the saved prior source and launcher. The recovered prior service
must answer with its own boot commit and health, with the diagnostic grant
absent. Retain any uncertain work receipt. File replay and service recovery are
distinct verification steps.

Release and feature activation require distinct Owner authorization. The
activation command must verify the service proof for the loaded build. Keep the
existing executable proof checks in place. A receipt for the prior diagnostic
boot cannot supply the new build's activation authority.

## Owner activation lifecycle

Use the merged deployment's candidate SHA and completed run ID. In a regular
Owner terminal, run the installed `scripts/localBrain/ownerWorkspace.cjs prepare`
with those two values. Standby checks the asset inventory, provisions the two
protected heartbeat slots and permits only the synthetic signed channel round
trip. The work runtime and model are loaded lazily after approval. Ctrl+C stops
standby. Each standby is limited to 15 minutes.

After the synthetic round trip, run the installed `scripts/repository/phase1Owner.cjs enable`
with the same candidate SHA and run ID from an elevated Owner terminal. The
preflight reads the current listener's primary access token using TOKEN_QUERY.
It checks the boot, PID, release receipt hash, signed companion peer and
effective channel ACLs before displaying the one-time native confirmation.
Elevation is only for this token inspection and native approval.

The separate Owner marker records both the boot commit and startup time. A
service restart invalidates an earlier activation and requires fresh standby
evidence. If a stale marker remains, the corresponding deployment's native
`recover` operation can clear it. The legacy experimental profiles use their
existing independent marker. Existing business, dispatch and memory-write
authorities remain separate.

After typing STOP or pressing Ctrl+C, `ownerWorkspace.cjs start` can attach to
the same approved service startup using a new companion peer. Native `disable`
first closes access, then verifies release of a resident worker when one is
available. A crash with unverifiable shutdown leaves the private worker lock
for inspection. Ordinary worker responses retain their existing cleanup ACL.
Heartbeat contents are written in place, preserving the protected DACL and
identity. An unexpected replacement stops the companion. The next Owner
startup validates existing slots and creates a missing slot with the protected
DACL set at creation.

The unified chat candidate also accepts `ownerWorkspace.cjs resume <candidate> <deployment>`
in a regular Owner terminal. The command verifies the deployment evidence and
chooses active recovery on an already approved boot or standby when no activation
marker exists. A marker left by a prior boot requires the same native `recover`
procedure. Native `enable` still uses fresh evidence when starting a new boot.

Run the explicit `resume <candidate> <deployment>` once to save the exact
release-receipt binding in private Owner state. Subsequent `resume` commands
verify that receipt, the current Git tree and the running service boot again.
The terminal prints the native recovery or enable command when it is required.

## Original chat cutover

Stage the v2 package with `scripts/localBrain/workspaceAssets.cjs` into a new
directory. The builder verifies every v1 asset before copying and verifies the
complete derived inventory afterwards. Bind the new asset inventory to the
reviewed release. The companion expects the approved v2 package at
`C:/Aroma/local-brain-runtime/owner-workspace-v2/assets`. Retain v1 for
rollback. Enable the original chat's local selector through the approved
service configuration using `XIANGXIANG_UNIFIED_CHAT=on`. The classic mode
continues to use its existing history and controls.

Live answer previews are limited to visible answer content, authenticated on
the local relay, and rendered as plain text until the final receipt verifies.
Stopping an in-flight turn invalidates its attempt, discards partial output
and preserves the input draft. Worker jobs have their own stop and approval
flow. Computer operations and external dispatch stay proposal-only.
