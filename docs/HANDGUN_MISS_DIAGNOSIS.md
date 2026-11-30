# Handgun miss — unresolved model capability, 2026-09-14

The user supplied a dashboard screenshot containing a handgun-shaped object. The camera pane was approximately 499×280 pixels and already contained detection boxes and labels. Diagnostic inference used that visible camera pane, not the entire application screenshot, and did not publish alerts or save biometric data.

## Measured results on CUDA

| Model / configuration | Result |
| --- | --- |
| Existing YOLOv8s-Worldv2, current 56-label vocabulary, 640 input | No handgun candidate above 0.05; object labeled hair dryer at 0.401 and cell phone at 0.297 |
| Existing model, 960 input | No handgun candidate above 0.05 |
| Focused vocabularies with handgun, pistol or gun plus non-weapon competitors, 640 and 960 | No successful handgun candidate |
| WasifSohail5 specialized weapon checkpoint, 640 | Weapon candidate 0.411; padded crop recheck produced no candidate above 0.10 |
| Same checkpoint, 960 | No candidate above 0.10 |
| AbdulHadi806 handgun checkpoint, 640 | Candidate 0.252 at the object; also spurious detections around dashboard overlays; crop score 0.136 |
| Same checkpoint, 960 | No correct candidate at the handgun region |

These are model scores, not calibrated probabilities. No candidate checkpoint was deployed, no thresholds were lowered, and no live weapon/fire safeguards were removed. The miss remains unresolved. This screenshot alone cannot establish overall recall, specificity or whether the pictured object is functional rather than a replica.

The existing model fails *before* the multi-frame/crop gate. Lowering the 0.60 alert threshold therefore does not solve this sample. A model with demonstrated firearm recall and representative hard-negative performance is needed. Evaluate original footage without UI annotations before adopting replacement weights; include phones, remotes, tools and different lighting/distance. Do not repeat a weapon demonstration to generate footage.

## Recording limitation

Read-only database checks found FAILED recording attempts starting around 15:35–15:37 local time; the inspected incident clip files were absent. This prevented obtaining an original clip from the application's existing recordings. No recording history was deleted or changed.

## Reproducibility and provenance

- `apps/ai-engine/scripts/diagnose_weapon_image.py`: compare current and focused vocabularies at two resolutions. Optional crop coordinates are explicit command-line inputs.
- `apps/ai-engine/scripts/evaluate_weapon_checkpoint.py`: restricted `torch.load(weights_only=True)` with allowlisting limited to installed neural-network module classes and safe builtins. No downloaded Python code is imported, and no alerts are sent.
- [WasifSohail5/Weapon-Detection-System](https://github.com/WasifSohail5/Weapon-Detection-System), revision `ce7ee553c301d72abe33035b08c2e7bc4fde6f0d`, `weapon-detection-system/backend/best.pt`. Repository README states MIT licensing; no separate LICENSE was found in the inspected tree. Local evaluation file: `models/weapon-candidate.pt`, SHA-256 `0784387b8d2d0900b81e11266a4dad55d17bf4364440dcf7dd6390121d0f4c67`.
- [AbdulHadi806/gun-detection](https://github.com/AbdulHadi806/gun-detection), revision `19b497ad06445897a1543520b114c2fa34c56387`, `best3.pt`. MIT license, copyright 2024 Abdul Haadi. Local evaluation file: `models/handgun-candidate.pt`, SHA-256 `bdab2c672867d7372ecbfcba3c9c0d11a70b59df5e9eb48d888a21afcbfae5d7`.

The downloaded checkpoints remain local evaluation artifacts, unregistered and inactive. Neither is recommended for deployment based on these results. Review upstream model, dataset and framework licensing before redistribution or production adoption.
