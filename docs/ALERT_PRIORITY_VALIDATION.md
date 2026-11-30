# Critical alert priority — 2026-09-14

## Changes

- Verified weapon/fire dispatch now runs before routine object events, training collection, recording requests, enrichment results, and traffic analytics.
- Fall/fight and intrusion processing also precede routine publishing. Fall/fight threat messages are emitted before their persistence-oriented safety events.
- Training collection uses a bounded single-flight background worker per camera. Busy disk writes drop additional training samples instead of blocking subsequent inference; shutdown drains the worker.
- Low-confidence lookalike candidates remain available to verification and zones but are no longer published as routine detection events below the camera detector's configured threshold.
- Gun and blade notices use separate repeat cooldown keys. Browser urgent repeat suppression is 2 seconds instead of 15; this cooldown does not delay the first notice.
- The three-toast stack ranks severity and refreshes matching incidents. Routine notices cannot evict critical ones. Generic HAND notices no longer produce popups; hand intrusion alerts remain eligible.

## Validation

- AI regression executes the actual dispatch block with a blocked disk writer and simultaneous verified gun, knife, and fire candidates. All three publish before routine detections; unverified smoke and weak routine candidates do not publish. No additional disk job queues while busy.
- Backend regression confirms verified danger broadcasts without awaiting a pending persistence promise.
- Browser helper regressions cover separate gun/knife keys, repeat cooldowns, critical retention, incident refresh, and bounded toast capacity.
- AI suite: 104 tests passed. Backend: 157 passed. Web: 23 passed. Backend and Next.js production builds passed.

## Limits

These are scheduling and presentation fixes, not a model-accuracy improvement or a measured end-to-end latency guarantee. Weapon verification still requires multiple fresh frames spanning at least 250 ms; fire requires at least 600 ms plus crop/model/temporal checks. Capture delay, inference, network transport, and display time add latency. Human review remains required.

The screenshot handgun recall issue is still unresolved; see `HANDGUN_MISS_DIAGNOSIS.md`. Current models can miss or reject real hazards. No fake danger alerts were injected into the live installation during regression testing. The system is not a replacement for certified fire alarms or established emergency procedures.
