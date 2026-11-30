# Small lighter-flame miss — 2026-09-14

The supplied screenshot `codex-clipboard-787a649a-46c1-42c8-8327-96cef72378fb.png` shows a small bright flame above a held lighter. The visible camera pane is approximately 486 x 282 pixels with UI overlays. It is not a sequence suitable for validating the fire gate's temporal-change requirement.

## Diagnosis

Live logs around 16:52 showed roughly 12 inference passes/second, almost no fire proposals, zero confirmed fire, and no verification exceptions. Offline evaluation of the camera pane reproduced the missing proposals with the existing YOLOv8s-Worldv2 model at 640 and 960 input sizes (no fire above the diagnostic 0.05 reporting threshold). This is a recognition failure, not evidence of a delayed notification.

Two pinned specialist checkpoints were evaluated with restricted PyTorch deserialization and no live event emission:

| Candidate | Full camera pane, 640 / 960 | Manually selected close-up (200,40)-(350,190) |
| --- | --- | --- |
| rabahdev/fire-smoke-yolov8n | No detections >= 0.10 | Fire 0.172 at 640; 0.568 at 960. Recheck at 640 reported fire 0.169 and an incorrect smoke proposal 0.799. |
| SalahALHaismawi/yolov26-fire-detection | No detections >= 0.10 | Fire 0.213 at 640; 0.483 at 960. Recheck fire 0.235. |

The manually selected close-up is a diagnostic aid, not an automated localization result. Scores are not calibrated probabilities or accuracy measurements. Neither replacement passed the existing confidence/crop requirements, and neither was enabled. No thresholds or color-only shortcuts were changed. The miss remains unresolved.

## Validation needed

Use an existing recording of this incident to test source-frame recognition, regional verification, and temporal evidence. Do not recreate a flame demonstration. The earlier red/orange-clothing and LED false-alarm cases must remain negative. One screenshot cannot establish live latency, sensitivity, false alarms per camera-hour, or safe production performance. Vision alerts do not replace certified smoke/fire alarms.

## Native-resolution improvement (same day, follow-up)

Implemented an optional flame-only YOLO11 specialist in `apps/ai-engine/src/fire_specialist.py`. It examines the privacy-masked **native camera frame**, not the general detector's pre-resized 640-wide frame. One full-frame view and six overlapping crops are batched on the configured GPU; duplicate proposals are merged and at most four regions enter verification. This is a bounded model pass, not a color heuristic or an alert shortcut. Startup warms the batch before connecting cameras. All inference remains off the asyncio event loop.

Enabled locally with ignored `apps/ai-engine/.env` entries `FIRE_MODEL_PATH=models/fire-yolo11-eval.pt` and `FIRE_MODEL_SHA256=032950356a98ecfe8da8d30f1badb1e42af4fcebb0d8da2ac5df43e88fdf5c2d`. Other deployments remain opt-in: obtain the licensed pinned checkpoint and set both variables; omission retains the existing pipeline. Invalid hashes/classes fail startup. GPU failures are exposed through engine health, not reported as successful empty detections. Custom non-World camera models and general smoke detection retain their existing routes.

The gate is unchanged: model score >= 0.65, localized second-view score >= 0.70, non-fire margin >= 0.15, native box >= 16 pixels per side, at least four fresh frames spanning 600 ms, and two regional changes. Non-fire crop competitors still veto. There is no confidence inflation, screenshot-specific ROI, or simulated live alert. New counters distinguish absent candidates, weak scores, invalid/tiny boxes, lookalike vetoes, rejected crops, temporal waiting, and static regions.

### Measured results

- Supplied tiny-flame screenshot: automatic proposal now localizes the flame at approximately `(273,88)-(286,106)`, score **0.572**; previously no proposal above 0.05. **Still rejected by the unchanged gate. This particular small-flame miss is not resolved or proven reliable.** The screenshot also lacks the native detail and changing frames needed for end-to-end validation.
- Both earlier false-fire screenshots: zero fire candidates with the new model (camera regions only).
- Existing 10.37-second user recording (no visible fire): **78 sampled frames, zero verified fire alerts**, two weak proposals rejected. Warmed offline object/fire checks: median **78.5 ms**, p95 **90.4 ms**, on the local GPU. This excludes capture, weapon verification, auxiliary processing, transport and browser delivery; it is not alert latency or a statistical false-alarm rate.
- Published larger-fire example `fire1.jpg`: main score **0.910**, close-up score **0.905**, strongest negative **0.240**. Image-stage checks pass; no temporal alert is emitted from a single image. This upstream example is not an independent accuracy benchmark.
- AI suite: **124 unittest tests passed**, including native-pixel coordinate mapping, bounded crops, duplicate suppression, non-fire vetoes, failure visibility, optional/custom routing boundaries, and unchanged temporal requirements. `pytest` is not installed in this environment; use `python -m unittest discover -s tests`.
- Activated locally at approximately 20:10 on 2026-09-14: startup reports both specialists on `cuda:0`; backend connection and the 1920x1080 room camera recovered. Subsequent 10-second windows report **10.15–10.88 inference FPS**, no model errors and no fire-verification exceptions. This observation is not a live-fire test. All changed Python modules compile successfully.

Reproduction tools: `scripts/evaluate_fire_tiles.py` (offline architecture comparison) and `scripts/replay_fire_specialist.py` (image or video through the actual fire gate). Both run without a backend connection. Private input files are not uploaded. The bug-hunter workflow kept the reproduced positive miss explicit instead of treating a passing negative test as proof that detection is fixed.

### New checkpoint provenance

[UEmmanuel5/ProFSAM-Fire-Detector](https://huggingface.co/UEmmanuel5/ProFSAM-Fire-Detector), revision `7465b5d7afd8a8c275c359423aec97321121ae25`, `Fire_best.pt`, local `models/fire-yolo11-eval.pt`, SHA256 above. Its model card declares **AGPL-3.0 for weights** and reports training on a FASDD fire/non-fire subset. Account for that license before distributing or deploying a commercial product. The four public example images are upstream demonstration data, not a held-out project test set.

## Provenance

- [rabahdev/fire-smoke-yolov8n](https://huggingface.co/rabahdev/fire-smoke-yolov8n): revision `13017fe8af477c25f5298d168e2dfede4b000753`, `best.pt`. Upstream declares AGPL-3.0. Local inactive artifact `models/fire-smoke-eval.pt`, SHA256 `b91633799ceb052c814b4f8b77a37efc9a40f002d528df97d74463585fa4f28f`.
- [SalahALHaismawi/yolov26-fire-detection](https://huggingface.co/SalahALHaismawi/yolov26-fire-detection): revision `5397b43994c39c2ed4ef81a6996c6334e2b7a5fa`, `best.pt`. Model card declares MIT and attributes its dataset under CC BY 4.0. Local inactive artifact `models/fire-yolo26-eval.pt`, SHA256 `52684ddffd4797f1bc5ff1bd2b72af3ec34eabf0c1646c37f518bb766b27b79f`.

Reproduction used the existing read-only `scripts/diagnose_weapon_image.py` (current vocabulary results only) and generic restricted-checkpoint runner `scripts/evaluate_weapon_checkpoint.py`, whose historical filename does not restrict it to weapon labels. Evaluation files are ignored by git; no user images were uploaded to model providers.
