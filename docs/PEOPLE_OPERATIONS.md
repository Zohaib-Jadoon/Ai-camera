# Faces, attendance, counting and camera journeys

## What is implemented

Open **Attendance & People** (`/people-operations`), available to administrators and security operators.

- **Configuration:** select cameras by their configured name/ID; independently enable faces, counts and cross-camera candidates. Set face inference size, minimum source face pixels and identity similarity threshold. Attendance roles are Off, Daily observation, Entry and Exit. These are dedicated camera viewpoints, **not inferred crossing direction**. A bidirectional doorway needs separate directional views; line-crossing attendance is not implemented.
- **Enrollment:** use Faces to add multiple clear photos of each participating person, then explicitly enable attendance and set their IANA timezone and shift start/end. Attendance is off for all people and cameras until configured. Use consent-based enrollment and a non-biometric alternative.
- **Attendance:** daily first/last sighting and shift registers; overnight exits before shift end belong to the previous start date. Timestamps are source UTC and displayed in the participant's timezone. Late delivery cannot replace the earlier first sighting. Duplicate deliveries are idempotent. Both registers record all eligible observations; this is not a shift scheduling/payroll engine. No automatic absence, overtime, break deduction, lateness penalties, leave management or discipline.
- **Review:** confirm/dismiss with an explanation; optimistic revision checks protect against reviewing stale data. New evidence resets approval. CSV includes review status and protects spreadsheet formula cells. First entry/last exit are endpoints, **not verified hours worked**. Entry/exit order and missing endpoints require review.
- **Counts:** current visible people per selected camera, including a true observed zero. Stale/offline/no-data is unknown rather than zero. Privacy-masked regions are excluded. Counts are not cumulative traffic, line-crossing totals, or a de-duplicated site occupancy estimate. Counts depend on the camera's selected YOLO model having a person class.
- **Journeys:** pseudonymous camera-to-camera appearance candidates with model fingerprint, similarity and camera names, retained in PostgreSQL. Only enabled cameras in the same nonempty group can match. A two-second minimum travel gap and five-minute gallery TTL are conservative defaults; overlapping views and camera-specific transition graphs are not supported yet. No face identity is inferred from clothing matches.

## Recognition improvements

The face engine retains up to 20 normalized examples per identity instead of overwriting each enrollment photo. It compares the top two **identities**, rejects ambiguous matches (0.08 cosine margin), and gates recognition on sharpness, face detection confidence and source-pixel face size. Two consecutive processed frames within ten seconds are required before attendance. Conflicting same-person assignments within one frame are rejected. Enrollment requires exactly one clear face, at least 80 pixels wide/high. The live default is 64 pixels, a starting threshold, not a guarantee.

The original forced 640px-wide source downscale was removed. Face inference sizes 320/640/960/1280 can be selected per camera; larger sizes use more GPU time. Face processing is no longer dependent on YOLO detecting a full person first. Attendance cameras submit enrichment at most once per second; other cameras at most every 2.5 seconds. Work is bounded, shared models remain serialized off the event loop, and privacy masks are applied before inference. Throughput with many cameras must be measured.

These quality gates do not provide liveness/anti-spoofing. Screens, photographs, similar-looking people, occlusion and poor lighting remain risks. Do not use this implementation for unattended access control or automatic employment decisions.

## Model choices (primary sources checked 2026-09-14)

| Task | Suggested candidate | Important distinction |
| --- | --- | --- |
| Detect/count people | Existing YOLOv8s; benchmark a person-capable YOLO11s/m if changing weights | Detection finds bodies; it does not identify a person across cameras. Larger models cost latency/VRAM. |
| Detect faces | SCRFD-10GF, supplied in the existing buffalo_l pack | Specialized face detector with landmarks for alignment; not a YOLO person box. |
| Recognize enrolled people | Existing ArcFace ResNet50 in buffalo_l; evaluate antelopev2 ResNet100 when licensed | Changing recognition weights requires re-enrollment; embeddings from different models must never be mixed. |
| Cross-camera appearance | Person-trained OSNet-AIN x1.0 or OSNet x1.0; x0.25 for a lighter deployment | Use ReID-trained weights, **not** the ImageNet-only downloads with similar names. Site calibration is mandatory. |
| Within-camera association | Current centroid/IoU tracker; benchmark BoT-SORT/ByteTrack separately | Not a substitute for cross-camera identity management. This change does not replace the existing within-camera tracker. |

Sources: [InsightFace model zoo](https://github.com/deepinsight/insightface/blob/master/python-package/README.md), [InsightFace commercial licensing](https://www.insightface.ai/solutions/face-recognition-licensing), [Torchreid model zoo](https://kaiyangzhou.github.io/deep-person-reid/MODEL_ZOO.html), [OSNet paper](https://arxiv.org/abs/1905.00953), [Ultralytics tracking](https://docs.ultralytics.com/modes/track/).

**Licensing:** InsightFace code licensing does not grant commercial rights to its supplied pretrained weights, including buffalo_l/antelopev2. Review model, training-data and software terms for every production model. No new face/ReID weights were downloaded or licensed by this change.

## GPU / model setup

Existing face GPU support uses ONNX Runtime CUDA. Keep `onnxruntime-gpu` and the compatible CUDA/cuDNN runtime; do not install CPU and GPU ONNX Runtime packages over each other. A requested GPU that silently falls back fails closed.

The new ReID adapter intentionally removes generic ResNet18/ImageNet and color-histogram fallback matching. **Cross-camera model inference is unavailable until a compatible trained model is supplied.** The UI shows ReID readiness from the engine heartbeat.

To use an approved Torchreid checkpoint, install the official [deep-person-reid](https://github.com/KaiyangZhou/deep-person-reid) package in an export environment, then run:

```powershell
python scripts/export_osnet.py --architecture osnet_ain_x1_0 --weights <licensed-checkpoint.pth> --output .weights/osnet-site-v1.onnx
```

Set in the AI engine environment and restart:

```dotenv
REID_ONNX_MODEL=.weights/osnet-site-v1.onnx
REID_DEVICE=cuda
INSIGHTFACE_CTX_ID=0
INSIGHTFACE_MODEL=buffalo_l
```

ONNX input contract: one float32 `[1,3,256,128]`, RGB /255 then ImageNet mean/std normalization; output `[1,D]` embedding. No classifier logits, built-in preprocessing, or incompatible color ordering. Shape validation cannot prove the model's training provenance; verify the checkpoint and test matching before enabling camera groups. A filename/hash identifies the loaded model in persisted candidates. `REID_DEVICE=auto` allows CPU when CUDA is absent; explicit `cuda` does not. No accuracy claims are made from synthetic shape tests.

## Camera selection and practical range

Use an entrance camera at face height, sufficient shutter speed, even lighting and a detect stream that retains face detail. A wide overhead camera may be useful for counting and body ReID but poor for face attendance. Assign different roles accordingly. A higher-resolution source must be configured in Cameras (`detect_url`); increasing inference size cannot reconstruct missing face pixels. Range should be accepted by measured face-pixel size and recognition results at each intended distance, not a universal meter claim.

Enroll several clear views per person; collect a held-out evaluation set with different days, lighting, distances, clothing, glasses and crowding. Measure false identity matches, unknown rejection, missed attendance, duplicate identities, handoff precision/recall, count error, capture-to-result latency and GPU memory/utilization. Use consented footage, no evaluation leakage from enrollment images. Set deployment thresholds from those measurements; supplied thresholds are only conservative starting points.

## Database and retention

### Named room alerts

Open **Attendance Tracking → Configuration** from the sidebar:

1. Create one camera group per physical room through **Create / manage rooms**. Map each camera to its room and choose a room tracking role: Inside, dedicated Entry, dedicated Exit, or Off. Enable face recognition. A room group is distinct from the optional appearance-ReID tracking group.
2. Select an enrolled participant. Under **Room alerts for [name]**, independently enable entry and/or exit notifications, select the cameras on their route, and save. These preferences are independent of attendance participation and general known-face arrival alerts. They default off; no existing person is automatically opted in.
3. Review **Room alerts** for the latest 200 observations, optionally filtered by person. Enabled directions also create persistent LOW-severity alerts in **Alerts** and live dashboard notifications. Disabled directions remain recorded as supporting movement observations while either direction is enabled.

Only known, quality-checked, temporally confirmed face observations above the camera's identity threshold contribute. Names and opt-in settings are read from the database; clothing-based ReID candidates are never assigned a name for room alerts.

Inside/entry sightings **infer** entry, including the first sighting after configuration. A sighting in a different selected room within ten minutes infers departure from the preceding room; its timestamp is the new sighting time, not an exact observed exit time. Dedicated exit views record an exit-camera observation, **not verified motion direction**. The message and evidence label explain these distinctions. Camera silence, offline status, and timeouts never generate exits. After a longer gap or remapped previous camera, no old-room departure is asserted. The default minimum interval between room changes is ten seconds (configurable 2–300); conflicting observations less than two seconds apart are ignored. Faster movements, missed faces, overlapping cameras and incorrect room mapping require site testing and can miss or misattribute transitions.

Per-person database locks serialize concurrent observations. Room state, movement history and alert creation commit together; duplicate or out-of-order source timestamps do not create another alert. Preference saves reset that person's room baseline. Persistent history survives restarts; live toasts are best-effort and are not a durable delivery queue. No automatic external notifications, payroll decisions or disciplinary actions are enabled by this feature.

Migration `20260914150000_person_room_alerts` is additive. Movement history is retained for 30 days, stale room state for one day, with hourly cleanup. Person deletion cascades room state/history; separate alert messages follow the existing alert retention policy and should be included in organizational data-erasure procedures.

Migration: `20260914120000_people_operations` (additive). Normal deployments: `npx prisma migrate deploy`, then regenerate Prisma and rebuild/restart backend/web/engine. Existing locally pushed databases must be baselined only after schema comparison and backup; never reset an existing database.

Counts retain 30 days, candidate journeys seven days, duplicate receipts 90 days via an hourly cleanup. Attendance records are not automatically purged; administrators must define an organization-specific retention/deletion process before production. Person deletion cascades attendance records. Attendance approval changes are captured by the existing mutation audit interceptor. Historical record timezone/shift fields are snapshots of creation-time configuration; changing enrollment settings affects new observations, not a historical payroll recalculation.

## Acceptance checklist still requiring site validation

- Licensed trained ReID weights installed and real inference verified; commercial face model rights confirmed.
- Enrolled participants and eligible cameras explicitly selected; entry/exit views physically verified.
- Multiple people moving A→B→C, similar outfits, simultaneous arrivals, occlusions and returning to a camera.
- Night/distance face recognition and entry/exit latency, missed frames and lost network connections.
- Attendance human-review procedure, consent, non-biometric fallback, retention and correction workflow.
- No spoof-resistance, perfect identity accuracy or enterprise payroll readiness is claimed.

## Verification on 2026-09-14

- Backend: 130 tests passed; AI engine: 76 tests passed; existing web tests: 13 passed.
- Backend and Next.js production builds passed; ESLint passed for the changed web page, hook and sidebar.
- PostgreSQL integration exercised attendance ingestion, duplicate receipts, stale review rejection, entry/exit updates, counts and journey persistence inside an always-rolled-back transaction.
- Existing live schema matched the pre-change Prisma schema exactly. A custom-format pg_dump backup was created under ignored `backups/` before baselining existing migrations and applying the additive migration. Archive listing succeeded; a restore drill was not performed in this feature change. Post-migration schema comparison reported no differences.
- Existing InsightFace detection and recognition graphs both executed synthetic inputs using CUDA. Updated engine connected to the existing camera and reported live counts. This verifies GPU execution and the data path, not face accuracy or count ground truth.
- Signed-in browser checks covered daily/shift date filters, camera selection/save success, enrollment/shift controls, stale and fresh counts, and explicit unavailable ReID status. No browser console errors were observed during these checks. Browser testing also exposed and fixed disappearing save feedback and the hardcoded engine-online indicator.
- Cross-camera tests use synthetic embeddings: no trained ReID weights were installed, and real multi-camera accuracy remains unmeasured.

### Room-alert feature verification

- 145 backend tests and 13 existing web tests pass; backend and Next.js production builds pass. New room tests cover identity evidence, person/camera opt-in, timestamp validation, duplicate and out-of-order delivery, handoffs, direction preferences, stale/remapped views, debounce and exit-camera observations.
- PostgreSQL rollback-only integration covers persisted movements and alerts, independent people, disabling preferences, missing enrollment/camera validation, baseline reset, and actual `UpdatePersonDto` instances. Browser testing found omitted DTO fields overwriting stored values during validation; partial update merging now excludes undefined fields in both person and camera services.
- The additive room-alert migration was applied after an ignored custom-format database backup; archive listing verified and post-migration schema diff empty. No restore drill was performed.
- Signed-in browser verified sidebar navigation, history/person filtering, camera/participant switching and successful room-preference save with notifications left disabled. The browser-automation checks exposed a duplicate sibling React key, now fixed. Final browser console error list was empty. No actual participant was enabled for room tracking by these tests; real multi-camera accuracy and directional behavior remain site acceptance tasks.
