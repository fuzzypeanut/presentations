# PRD 0016-3 — Presentations increment 3: collaborative editing

Status: **Done.** Increment 3 of the [Presentations PRD](0016-presentations-native.md), which holds the shared context. Signed Compose and Restricted K3s passed concurrent editing, reconnect, draft recovery and presenter and audience synchronization ([evidence](https://github.com/fuzzypeanut/fuzzypeanut/blob/main/docs/verification-presentations.md#combined-office-and-collaboration-release)). Presenter synchronization with session expiry is in [PRD 0061](https://github.com/fuzzypeanut/fuzzypeanut/blob/main/prds/Todo/0061-foundation-release-qualification.md).

## Owner review acceptance

| Scope | Verification |
|---|---|
| Collaboration | With multiple authenticated clients, edit separate slides and objects, reject overlapping changes safely, propagate presence and selections, and preserve per-user undo, reconnect and authorized offline recovery. Verify presenter and audience remain synchronized. |
| Release | Exercise these flows with signed applications in isolated Compose and Restricted K3s. Keep persistent owner-dev and local main outside the deployment. |

## After 1.0

A local draft can be restored only at the revision from which it was made. When other members have saved since, the editor offers it as a download. On a presentation that several members edit, this is the usual case. A later release could apply the edits of the draft that do not overlap with newer changes.
