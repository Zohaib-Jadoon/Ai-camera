# Local weapon recognition fix — 2026-09-14

## Outcome on the supplied incident

The former YOLOv8s-Worldv2 pipeline produced no verified gun detection in 125 samples from the user's 10.367-second recording. The integrated gun/knife specialist plus contextual, scale-preserving regional verification produced the first verified detection at **0.767 seconds of recorded source time**, with 25 verified samples overall. This is offline replay, not measured camera-to-browser latency, and it does not mean every subsequent frame was detected.

No alert threshold was lowered. The existing gate still requires confidence >= 0.60, localized region confidence >= 0.60, a >= 0.12 margin over non-weapon lookalikes, and matching fresh-frame evidence spanning >= 250 ms. The general model continues checking competing everyday objects. Existing fire verification is unchanged. All notices remain possible weapons requiring human review.

## Root causes and implementation

1. The open-vocabulary model confused this object with everyday labels. `WeaponSpecialist` supplies gun/knife proposals using a purpose-trained model, while keeping the selected general detector for other classes and lookalike checks.
2. Tight crops magnified partially visible guns and removed their context, making verification unstable. The verifier checks a contextual crop and, if needed, the same isolated region at the original frame scale. The second view retains the negative-object margin check; neither view can emit an alert without the temporal gate.
3. Indoor speed violations were being calculated for all tracked classes using a made-up 30 pixels/metre default. Speed estimation now requires an explicit positive finite calibration and vehicle classes only. The current camera has no such calibration, so it cannot generate physical-speed alerts.

All model work stays off the asyncio event loop. The specialist serializes GPU calls, is shared between cameras, and has no cross-camera tracking state. Per-camera temporal gates remain separate. Explicitly selected custom non-World models are not overridden. Configured model load/checksum failure fails startup; inference failure is surfaced through engine health rather than treated as a successful empty detection.

## Tests and limits

- Positive replay: 125 samples, 25 verified, first at 0.767 s.
- Weapon-free left region of the same recording: 125 samples, zero verified alerts.
- Both earlier weapon-free screenshots: zero verified alerts under static repeated-image stress tests.
- 115 AI unit tests, 7 backend evidence tests, and 23 web tests passed.

These are limited checks, not production accuracy certification. No separate phone/tool/hair-dryer clips were available. The incident clip was used during development, not held out. Independent recordings across cameras, lighting, distance, real negatives, and knife incidents are still needed to measure recall, false alarms per camera-hour, and live alert latency. The model cannot establish whether an object is functional or a replica. Do not rely on this system as the sole safety mechanism.

## Model provenance and local configuration

Source: [cosgun99/gun-knife-yolo11n](https://huggingface.co/cosgun99/gun-knife-yolo11n), revision `572728ceaad5f1b5e3344da0a98e043749c49427`, `best.pt`. Upstream model card declares MIT and describes academic/evaluation use, explicitly warning against standalone safety-critical deployment without additional validation. Framework and dataset rights must also be checked before redistribution/commercial deployment; upstream aggregate accuracy is not our measured camera accuracy.

Local evaluation/deployment weights: `apps/ai-engine/models/gun-knife-yolo11n-eval.pt`.

SHA256: `07241a8fc57d0f3fd29231dd72b9f452375745290b2185440de0165590997cb5`.

The ignored local `.env` enables this pinned model through `WEAPON_MODEL_PATH` and `WEAPON_MODEL_SHA256`. Weights and secrets are not committed. Without these optional settings, the existing detector remains active. Weights are loaded using restricted `torch.load(weights_only=True)` and an allowlist of installed neural-network classes, not downloaded Python code.

Reproduce using `scripts/diagnose_weapon_video.py <video> --specialist models/gun-knife-yolo11n-eval.pt --sha256 <hash-above> --report <local-json-path>`. This never connects to the backend or injects synthetic live alerts. Keep private footage out of git.
