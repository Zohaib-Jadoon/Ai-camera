"""Conservative weapon candidate gate. Multi-frame/crop agreement is not ground truth."""
from dataclasses import dataclass
import math
import os

WEAPON_LABELS = frozenset({'weapon', 'gun', 'handgun', 'pistol', 'rifle', 'firearm', 'knife', 'sword', 'dagger', 'machete'})
LOOKALIKE_LABELS = frozenset({
    'cell phone', 'smart phone', 'remote', 'remote control', 'power drill',
    'hair drier', 'hair dryer', 'stapler', 'flashlight', 'wallet', 'keys',
    'pen', 'eyeglasses', 'bottle', 'cup', 'scissors', 'baseball bat', 'bat',
    'axe', 'toy gun', 'game controller', 'toothbrush', 'fork', 'spoon',
    'umbrella', 'suitcase',
})


def _is_lookalike(det) -> bool:
    """Return True if detection object_type or raw_label is an everyday lookalike."""
    obj = str(det.get('object_type', '')).lower()
    raw = str(det.get('raw_label', '')).lower()
    return obj in LOOKALIKE_LABELS or raw in LOOKALIKE_LABELS


def iou(a, b):
    """Box overlap, safely rejecting malformed geometry."""
    try:
        if len(a) != 4 or len(b) != 4 or not all(math.isfinite(v) for v in (*a, *b)):
            return 0.0
        inter = max(0., min(a[2], b[2]) - max(a[0], b[0])) * max(0., min(a[3], b[3]) - max(a[1], b[1]))
        union = max(0., a[2]-a[0])*max(0., a[3]-a[1]) + max(0., b[2]-b[0])*max(0., b[3]-b[1]) - inter
        return inter / union if union > 0 else 0.0
    except (TypeError, ValueError):
        return 0.0


def family(det):
    """Keep firearm and blade evidence separate; tools are not automatically weapons."""
    label = str(det.get('raw_label') or det.get('object_type', '')).lower()
    if label in {'gun', 'handgun', 'black handgun', 'firearm held in hand', 'pistol', 'rifle', 'firearm'}:
        return 'firearm'
    if label in {'knife', 'pocket knife', 'kitchen knife', 'utility knife', 'box cutter', 'craft knife', 'blade', 'dagger', 'machete', 'sword'}:
        return 'blade'
    return 'unspecified'


def crop_evidence(candidate, detections, threshold=.6, margin=.12):
    """Require matching weapon evidence at the crop location, above competing everyday labels."""
    positive = negative = 0.0
    for det in detections:
        if iou(candidate['box'], det.get('box', [])) < .25:
            continue
        score = det.get('confidence', 0)
        if not isinstance(score, (int, float)) or not math.isfinite(score):
            continue
        if det.get('object_type') == 'weapon' and family(det) == family(candidate):
            positive = max(positive, score)
        elif _is_lookalike(det):
            negative = max(negative, score)
    return {'accepted': positive >= threshold and positive - negative >= margin,
            'roi_score': positive, 'negative_score': negative, 'margin': positive - negative}


@dataclass
class EvidenceTrack:
    box: list
    family: str
    first: float
    last: float
    hits: int = 1


class WeaponGate:
    """One instance per camera; only fresh, spatially consistent corroborated frames count."""
    def __init__(self, threshold=None):
        self.threshold = float(os.getenv('WEAPON_ALERT_CONFIDENCE', '.6')) if threshold is None else threshold
        if not .5 <= self.threshold <= .99:
            raise ValueError('WEAPON_ALERT_CONFIDENCE must be between 0.5 and 0.99')
        self.tracks = []
        self.stats = {'candidates': 0, 'rejected': 0, 'confirmed': 0, 'verification_errors': 0}

    def filter(self, frame, detections, now, crosscheck):
        """Crosscheck at most four regions per processed frame; fail closed on any verifier error."""
        non_weapons = [d for d in detections if d.get('object_type') != 'weapon']
        # Low-score lookalikes serve as internal weapon-veto evidence only and never leak downstream.
        regular = [
            d for d in non_weapons
            if not _is_lookalike(d)
            or (isinstance(d.get('confidence'), (int, float)) and math.isfinite(d['confidence']) and float(d['confidence']) >= 0.55)
        ]
        if not math.isfinite(now):
            self.tracks = []
            return regular
        candidates = sorted((d for d in detections if d.get('object_type') == 'weapon'), key=lambda d: d.get('confidence', 0), reverse=True)
        previous = self.tracks
        next_tracks = []
        used = set()
        accepted_boxes = []
        for det in candidates[:4]:
            self.stats['candidates'] += 1
            box = det.get('box', [])
            score = det.get('confidence', 0)
            if (not isinstance(score, (int, float)) or not math.isfinite(score) or score < self.threshold or score > 1 or
                len(box) != 4 or not all(math.isfinite(v) for v in box) or min(box[2]-box[0], box[3]-box[1]) < 16 or
                any(iou(box, old) > .5 for old in accepted_boxes)):
                self.stats['rejected'] += 1
                continue
            # A similarly placed everyday-object detection vetoes an ambiguous candidate.
            if any(_is_lookalike(d) and iou(box, d.get('box', [])) >= .4 and d.get('confidence', 0) >= score - .12 for d in non_weapons):
                self.stats['rejected'] += 1
                continue
            try:
                proof = crosscheck(frame, det)
            except Exception:
                self.stats['verification_errors'] += 1
                continue
            if not proof or not proof.get('accepted'):
                self.stats['rejected'] += 1
                continue
            accepted_boxes.append(box)
            matches = [(iou(box, old.box), i, old) for i, old in enumerate(previous)
                       if i not in used and old.family == family(det) and 0 < now-old.last <= .75 and iou(box, old.box) >= .3]
            if matches:
                _, index, old = max(matches, key=lambda item: item[0])
                used.add(index)
                track = EvidenceTrack(box, family(det), old.first, now, old.hits + 1)
            else:
                track = EvidenceTrack(box, family(det), now, now)
            next_tracks.append(track)
            if track.hits >= 3 and now - track.first >= .25:
                self.stats['confirmed'] += 1
                regular.append({**det, 'weapon_verified': True, 'verification': {
                    'method': 'temporal_roi_v1', 'frames': track.hits, 'duration_ms': round((now-track.first)*1000),
                    'roi_score': proof['roi_score'], 'negative_score': proof['negative_score'], 'margin': proof['margin'],
                    'review_required': True,
                }, 'display_name': 'Possible weapon - review required'})
        # No sightings / failed checks break the streak; no stale or cross-object evidence survives.
        self.tracks = next_tracks
        return regular
