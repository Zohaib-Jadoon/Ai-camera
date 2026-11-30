# Face enrollment and weapon-alert validation

## Face enrollment

The Faces page accepts JPEG, PNG and WebP files up to 10 MB, resizes them to a maximum 1280-pixel edge, and submits a bounded JPEG. The engine independently validates the encoded image, dimensions and format. Enrollment requires one sufficiently large, sharp face; group photos and failed extraction return an actionable error.

When a photo is supplied with a new person, extraction must succeed before the person, reference photo and normalized 512-value template are written together. Adding a photo to an existing person saves the template and reference photo in a transaction. Duplicate templates do not consume another slot; each person supports 20 distinct templates. A failed engine sync is reported separately from a successful database save. Templates are resynchronized on engine reconnect.

Use consented enrollment photos, restrict access to biometric data and review recognition-assisted attendance before using it for consequential decisions.

## Weapon candidate checks

Low-threshold YOLO detections are candidates, not alerts. Before displaying or sending a weapon alert, the engine now requires:

1. Full-frame candidate confidence of at least 0.60 by default (`WEAPON_ALERT_CONFIDENCE`, allowed range 0.50–0.99), with a box at least 16 pixels on each side in the source image.
2. No similarly placed, similarly scored everyday-object competitor, such as a phone or remote.
3. A padded source-resolution crop checked again by the GPU detector, with weapon confidence at least 0.60 and a margin of at least 0.12 over overlapping everyday-object labels.
4. At least three spatially consistent processed frames spanning at least 250 ms. Missing evidence, a competing object or a gap longer than 750 ms breaks the streak.

Only four highest-scoring candidate regions are checked per frame to bound load. Tools such as bats, scissors and axes are no longer automatically classified as weapons. Explicit custom rules can still address these objects.

The backend rejects weapon alerts without fresh corroboration metadata. Generic object detections cannot bypass the weapon-alert path. Live notifications and event displays use the same weapon labels and corroboration requirement. Alerts are labeled **Possible weapon — human review required**.

### Important limits

The crop check reuses the same detector; it is **not an independent verification model**. The current YOLO-World vocabulary includes competing everyday objects. Custom weapon-only models do not necessarily contain these negative classes and must be evaluated separately before deployment. Model scores are not calibrated probabilities. Agreement can still produce false positives and stricter checks can miss weapons.

The 250 ms evidence window is a minimum, not an end-to-end latency guarantee. Inference, camera frame rate, motion, load, network delivery and alert cooldowns add latency. No camera-specific accuracy claim is justified by unit tests or an empty-frame check. Existing fire/safety alert pipelines are separate from this weapon change.

## Validation recorded on 2026-09-14

- Backend production compilation and 153 unit/security tests passed.
- AI engine: 93 unittest tests passed, including competing-object vetoes, stale/duplicate evidence, multiple candidates and invalid enrollment images.
- Web: 16 tests and production build passed.
- Always-rollback PostgreSQL integration checks covered atomic enrollment, normalization and duplicate handling without retaining test people.
- Real local GPU check extracted a valid 512-value template from an existing enrollment photo and rejected an empty weapon crop. YOLO and InsightFace reported CUDA execution. This was not a weapon accuracy benchmark.
- Browser inspection checked enrollment controls and console errors. It did not enroll a new real person.

Before relying on alerts, evaluate consented, labeled clips from each deployed camera, including phones, remotes, tools, darkness, glare and crowded scenes. Measure false alerts per camera-hour, missed weapon incidents and detection-to-alert latency. Use existing footage or safe test props; do not handle a real weapon solely to test the application.
