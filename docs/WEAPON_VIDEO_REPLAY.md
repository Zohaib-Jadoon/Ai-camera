# Weapon miss: supplied video replay (2026-09-14)

Update: these are the baseline results before the specialist fix. See [WEAPON_SPECIALIST_FIX.md](WEAPON_SPECIALIST_FIX.md) for the subsequent local recognition improvement and its validation limits.

The user supplied `20260914-1118-31.3414627.mp4`: 1916 x 1078, 30 fps, 311 frames, 10.367 seconds. It is a full-camera screen recording with bounding boxes and dashboard controls still embedded, not an original unannotated camera stream. Six preview frames show the handgun-shaped object in multiple orientations. This clip is useful for reproduction, not an independent accuracy benchmark or proof that the object is a functional firearm.

## Method

`apps/ai-engine/scripts/diagnose_weapon_video.py` reads local video only; it does not connect to the backend or send alerts. It samples approximately 12 frames/second (125 samples), runs the installed YOLO-World detector, restores native box coordinates, and applies the actual `WeaponGate` and crop verifier. Recorded source timestamps drive temporal checks, not the speed of offline playback. Optional candidate checkpoints use restricted PyTorch deserialization and trusted installed neural-network classes only. No production thresholds, weights, or camera settings were changed.

## Results

| Replay | Current model candidates / verified | Candidate peak score | Candidate samples >= 0.60 |
| --- | --- | --- | --- |
| 640, current + `weapon-candidate.pt` | 25 / 0 | 0.703 | 3 / 125 |
| 640, current + `handgun-candidate.pt` | 25 / 0 | 0.761 | 5 / 125 |
| 1280, current + `weapon-candidate.pt` | 20 / 0 | 0.513 | 0 / 125 |

The current model's highest 640 score was 0.668 at 4.767 seconds. Its crop check returned zero matching weapon evidence, so verification rejected it. At 1280 the current model's peak was 0.365. Neither run had a verifier exception. Candidate scores are raw proposals, not verified alerts or measured accuracy. Candidate localization can also produce unrelated proposals, so peak confidence must not be treated as recall.

The second candidate's >=0.60 samples occurred at 2.500, 4.933, 8.000, 8.100, and 8.167 seconds: no sustained 250 ms sequence. The first candidate's high scores were similarly brief. Neither was deployed.

## Conclusion and next acceptance requirements

The missed incident remains unresolved. Alert-delivery scheduling does not repair unstable recognition. Increasing input resolution alone did not fix this clip. Disabling verification or forcing a hair-dryer label to mean a gun would not establish reliability.

A replacement must demonstrate sustained correctly localized detections on this clip and separate held-out footage, while passing non-weapon tests (phones, tools, controllers, hair dryers, empty scenes). No non-weapon-only validation clip was provided here, so false alarms per camera-hour and production suitability cannot be measured from this recording. Keep human review and do not present the current detector as dependable protection.

For repeatability, invoke the script with the supplied video path, optional `--checkpoint models/handgun-candidate.pt`, `--size 640` or `1280`, and `--report <local-json-path>`. Reports contain boxes, scores, and timestamps; the script does not copy the video. `--preview <local-jpeg-path>` optionally produces a six-frame visual inspection sheet. Model provenance is documented in `HANDGUN_MISS_DIAGNOSIS.md`.
