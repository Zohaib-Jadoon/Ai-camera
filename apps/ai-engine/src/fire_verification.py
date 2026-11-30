"""Conservative model-only fire gate. Color, brightness and motion alone never establish fire."""
from dataclasses import dataclass
import math
import cv2
import numpy as np
from .weapon_verification import iou

FIRE_LABELS = frozenset({'fire', 'flame', 'open flame', 'burning flame', 'smoke'})
FIRE_NEGATIVES = frozenset({'red object', 'orange object', 'red clothing', 'orange clothing',
                          'wooden furniture', 'human skin', 'LED light', 'lamp', 'reflection', 'lighter'})


def fire_family(det):
    """Smoke cannot accumulate flame evidence and vice versa."""
    return 'smoke' if det.get('object_type') == 'smoke' else 'fire'


def fire_crop_evidence(candidate, detections):
    """Require a spatially matching model candidate to beat non-fire labels."""
    positive = negative = 0.0
    for det in detections:
        if iou(candidate['box'], det.get('box', [])) < .25:
            continue
        score = det.get('confidence', 0)
        if not isinstance(score, (int, float)) or not math.isfinite(score) or not 0 <= score <= 1:
            continue
        if det.get('source') == 'yolo' and det.get('object_type') in FIRE_LABELS and fire_family(det) == fire_family(candidate):
            positive = max(positive, score)
        elif det.get('object_type') in FIRE_NEGATIVES:
            negative = max(negative, score)
    return {'accepted': positive >= .70 and positive-negative >= .15,
            'roi_score': positive, 'negative_score': negative}


@dataclass
class FireTrack:
    box: list
    family: str
    first: float
    last: float
    sample: np.ndarray
    hits: int = 1
    changes: int = 0


class FireGate:
    """Per-camera fresh evidence, bounded crop work and static-image rejection."""
    def __init__(self):
        self.tracks = []
        self.stats = {'candidates': 0, 'rejected': 0, 'confirmed': 0, 'verification_errors': 0}
        self.stats.update(dict.fromkeys(('no_candidates', 'low_model_score', 'invalid_region',
                                        'non_fire_competitor', 'crop_rejected', 'awaiting_temporal',
                                        'static_region'), 0))

    def filter(self, frame, detections, now, crosscheck):
        """Keep ordinary detections; only emit corroborated fire/smoke after temporal checks."""
        # Low-score negative prompts are internal evidence, not confident object detections.
        regular = [d for d in detections if d.get('object_type') not in FIRE_LABELS and
                   (d.get('object_type') not in FIRE_NEGATIVES or d.get('confidence', 0) >= .55)]
        candidates = [d for d in detections if d.get('object_type') in FIRE_LABELS]
        if not candidates:
            self.stats['no_candidates'] += 1
        previous, self.tracks = self.tracks, []
        used, boxes = set(), []
        if frame is None or not math.isfinite(now):
            return regular
        h, w = frame.shape[:2]
        for det in sorted(candidates, key=lambda d: float(d.get('confidence') or 0), reverse=True)[:4]:
            self.stats['candidates'] += 1
            rejection_reason = 'low_model_score'
            try:
                score, box = float(det.get('confidence', 0)), det.get('box', [])
                if det.get('source') != 'yolo' or not .65 <= score <= 1 or len(box) != 4 or not all(math.isfinite(v) for v in box):
                    raise ValueError('Insufficient model evidence')
                x1, y1, x2, y2 = map(int, box)
                rejection_reason = 'invalid_region'
                if not (0 <= x1 < x2 <= w and 0 <= y1 < y2 <= h) or min(x2-x1, y2-y1) < 16:
                    raise ValueError('Invalid region')
                if any(iou(box, old) > .5 for old in boxes):
                    continue
                rejection_reason = 'non_fire_competitor'
                if any(d.get('object_type') in FIRE_NEGATIVES and iou(box, d.get('box', [])) >= .4 and d.get('confidence', 0) >= score-.15 for d in detections):
                    raise ValueError('Non-fire competitor')
                rejection_reason = 'crop_rejected'
                proof = crosscheck(frame, det)
                if not proof or not proof.get('accepted') or not .70 <= proof.get('roi_score', 0) <= 1 or not 0 <= proof.get('negative_score', -1) <= 1 or proof['roi_score']-proof['negative_score'] < .15:
                    raise ValueError('Crop did not corroborate')
                sample = cv2.resize(cv2.cvtColor(frame[y1:y2, x1:x2], cv2.COLOR_BGR2GRAY), (32, 32)).astype(np.float32)
            except ValueError:
                self.stats['rejected'] += 1
                self.stats[rejection_reason] += 1
                continue
            except Exception:
                self.stats['verification_errors'] += 1
                continue
            boxes.append(box)
            matches = [(iou(box, old.box), index, old) for index, old in enumerate(previous)
                       if index not in used and old.family == fire_family(det) and 0 < now-old.last <= .75 and iou(box, old.box) >= .3]
            track = FireTrack(box, fire_family(det), now, now, sample)
            if matches:
                _, index, old = max(matches, key=lambda item: item[0])
                used.add(index)
                track.first, track.hits = old.first, old.hits+1
                # A static warm surface/screenshot cannot pass merely by being seen repeatedly.
                # This rejects static evidence; it does NOT establish flame dynamics.
                track.changes = old.changes + int(float(np.mean(np.abs(sample-old.sample))) >= 3)
            self.tracks.append(track)
            if track.hits < 4 or now-track.first < .6:
                self.stats['awaiting_temporal'] += 1
            elif track.changes < 2:
                self.stats['static_region'] += 1
            if track.hits >= 4 and now-track.first >= .6 and track.changes >= 2:
                self.stats['confirmed'] += 1
                regular.append({**det, 'fire_verified': True, 'display_name': f'Possible {track.family} - review required',
                                'fire_verification': {'method': 'fire_temporal_roi_v1', 'frames': track.hits,
                                    'duration_ms': round((now-track.first)*1000), 'changes': track.changes,
                                    'roi_score': proof['roi_score'], 'negative_score': proof['negative_score'],
                                    'review_required': True}})
        return regular
