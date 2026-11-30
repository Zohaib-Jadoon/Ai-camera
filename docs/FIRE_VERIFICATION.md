# Fire false-positive fix — 2026-09-14

## Cause

The old live detector merged a color/brightness heuristic directly into YOLO results. It assigned up to 0.98 confidence to warm bright patches and did not require repeated-frame confirmation before emitting fire. An unlit lighter could also be promoted to a fire alert. The supplied non-fire screenshots reproduced five and three legacy boxes at their original resolutions; a synthetic orange rectangle reproduced one.

## Changes

- Removed the color heuristic from live inference; its implementation remains only for regression reproduction.
- Added non-fire model prompts for clothing, skin, furniture, lights and reflections. Low-score negative prompts are internal verification evidence, not displayed object detections.
- Fire/smoke candidates require model provenance, score >=0.65, a source-image region >=16 pixels on each side, and a GPU crop recheck scoring >=0.70 with a >=0.15 margin over overlapping non-fire labels.
- Require four consistent frames spanning >=600 ms and at least two changes in the sampled region. Static repetition cannot confirm a fire. Gaps >750 ms, lost evidence, competing objects and verifier failures break the streak. Evidence is isolated per camera and region; at most four regions are checked per frame.
- An ordinary lighter is not flame evidence. Smoke and flame cannot share confirmation streaks.
- Verification happens before tracking, overlays, generic detections and alerting. The backend independently rejects missing, malformed or stale corroboration metadata before broadcast/persistence. Browser listeners also reject unverified fire events.
- Notifications say “Possible fire / smoke — review required.” Existing alert history is retained, not silently deleted or acknowledged.

## Validation

156 backend tests, 103 AI tests and 17 web tests passed; backend and Next.js production builds passed. Regression tests exercise both accepted synthetic evidence and rejections, including the original orange-color failure, static images, competing labels, gaps, duplicates, multiple regions and verifier errors.

The real YOLO-World model ran on CUDA against both supplied screenshots plus red/orange rectangles. Each was repeated six times; all four inputs produced zero verified fire alerts and no inference failures. The screenshot test resized to at most 1280 pixels and retained existing UI overlays. This is a negative regression check, not a fire recall benchmark. Run `scripts/verify_fire_negatives.py <image paths>` inside the AI-engine virtual environment to repeat it.

## Limits before operational reliance

The crop reuses the same model, not an independent fire classifier. Temporal image change rejects static evidence but cannot distinguish all moving reflections or screen imagery from flames. Strict checks can miss small, steady, obscured or distant fires. Custom model vocabularies need separate validation; no new dedicated fire weights were installed or trained.

The 600 ms evidence window is a minimum, not guaranteed end-to-end latency. Evaluate labeled real fire/smoke clips and hard negatives from each camera to measure recall, false alerts per camera-hour and alert latency. Use existing footage; do not ignite a fire to test this software. Human review and independent certified fire alarms remain necessary.
