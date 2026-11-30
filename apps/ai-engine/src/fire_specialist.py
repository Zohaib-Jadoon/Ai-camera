"""Optional native-resolution fire proposals. This module never verifies an alert."""
import math
import threading
import numpy as np

from .fire_verification import FIRE_NEGATIVES, fire_crop_evidence
from .weapon_specialist import load_restricted_model
from .weapon_verification import iou


def fire_windows(height, width):
    """Full frame plus six overlapping views, bounded independently of resolution."""
    if min(height, width) < 32:
        return []
    tile_w, tile_h = math.ceil(width / 2), math.ceil(height * 2 / 3)
    return list(dict.fromkeys([(0, 0, width, height), *[
        (x, y, x + tile_w, y + tile_h)
        for y in (0, height - tile_h)
        for x in (0, (width - tile_w) // 2, width - tile_w)
    ]]))


class FireSpecialist:
    """Serialized GPU fire inference with explicit, checksum-pinned flame-only weights."""
    def __init__(self, path, sha256, device='cuda:0'):
        self.model = load_restricted_model(path, sha256, allowed_labels={'fire'})
        self.model.to(device)
        self.device, self.sha256 = device, sha256.lower()
        self.lock = threading.RLock()
        self.last_error = None
        # Pay batch initialization cost before cameras connect, not on the first incident.
        self._predict(np.zeros((640, 640, 3), dtype=np.uint8), fire_windows(640, 640))

    def _predict(self, frame, windows):
        with self.lock:
            try:
                results = self.model.predict(
                    [frame[y1:y2, x1:x2] for x1, y1, x2, y2 in windows],
                    imgsz=640, conf=.15, device=self.device, verbose=False,
                )
                if len(results) != len(windows):
                    raise RuntimeError('Incomplete fire batch')
                detections = []
                for result, (x, y, _, _) in zip(results, windows):
                    for box in result.boxes:
                        if result.names[int(box.cls[0])] != 'fire':
                            raise RuntimeError('Unexpected fire model label')
                        left, top, right, bottom = [float(v) for v in box.xyxy[0]]
                        detections.append({
                            'object_type': 'fire', 'source': 'yolo',
                            'confidence': float(box.conf[0]),
                            'box': [left+x, top+y, right+x, bottom+y],
                            'fire_specialist': self.sha256, 'track_id': None,
                        })
                self.last_error = None
                return detections
            except Exception:
                self.last_error = 'FIRE_INFERENCE_FAILED'
                raise

    def detect(self, frame):
        """Examine original masked pixels, merge duplicate tile proposals, keep top four."""
        windows = fire_windows(*frame.shape[:2])
        if not windows:
            return []
        kept = []
        for det in sorted(self._predict(frame, windows), key=lambda d: d['confidence'], reverse=True):
            if not any(iou(det['box'], other['box']) > .4 for other in kept):
                kept.append(det)
            if len(kept) == 4:
                break
        return kept

    def crosscheck(self, frame, candidate, general):
        """A contextual second view must independently beat non-fire object scores."""
        if general.last_error:
            return {'accepted': False}
        h, w = frame.shape[:2]
        x1, y1, x2, y2 = candidate['box']
        pad = max(x2-x1, y2-y1) * 2
        left, top = max(0, math.floor(x1-pad)), max(0, math.floor(y1-pad))
        right, bottom = min(w, math.ceil(x2+pad)), min(h, math.ceil(y2+pad))
        if min(right-left, bottom-top) < 16:
            return {'accepted': False}
        crop = frame[top:bottom, left:right]
        positives = self._predict(crop, [(0, 0, right-left, bottom-top)])
        negatives = general.detect(crop)
        if general.last_error:
            return {'accepted': False}
        local = {**candidate, 'box': [x1-left, y1-top, x2-left, y2-top]}
        return fire_crop_evidence(local, positives + [d for d in negatives if d.get('object_type') in FIRE_NEGATIVES])


def add_fire_candidates(frame, detections, specialist, general):
    """Add native fire proposals; preserve general smoke and all other object classes."""
    if specialist is None:
        return detections
    if general.last_error:
        return [d for d in detections if d.get('object_type') != 'fire']
    return [d for d in detections if d.get('object_type') != 'fire'] + specialist.detect(frame)
