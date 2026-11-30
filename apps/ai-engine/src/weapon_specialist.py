"""Optional gun/blade specialist; detections still require the normal evidence gate."""
import hashlib
import importlib
import math
from pathlib import Path
import threading

from .weapon_verification import LOOKALIKE_LABELS, crop_evidence


def load_restricted_model(path, expected_sha256, *, allowed_labels=frozenset({'gun', 'knife'})):
    """Load pinned weights using only trusted installed neural-network classes."""
    if not expected_sha256 or len(expected_sha256) != 64:
        raise ValueError('A pinned SHA256 is required for weapon specialist weights')
    model_path = Path(path)
    if hashlib.sha256(model_path.read_bytes()).hexdigest() != expected_sha256.lower():
        raise ValueError('Weapon specialist weight checksum mismatch')
    import torch
    from ultralytics import YOLO
    allowed = []
    for name in torch.serialization.get_unsafe_globals_in_checkpoint(model_path):
        module, attr = name.rsplit('.', 1)
        if module == 'builtins' and attr in {'set', 'slice'}:
            obj = getattr(importlib.import_module(module), attr)
        elif module.startswith(('torch.nn.modules.', 'ultralytics.nn.modules.', 'ultralytics.nn.tasks')):
            obj = getattr(importlib.import_module(module), attr)
            if not isinstance(obj, type) or not issubclass(obj, torch.nn.Module):
                raise ValueError('Untrusted checkpoint class')
        else:
            raise ValueError('Untrusted checkpoint global')
        allowed.append(obj)
    with torch.serialization.safe_globals(allowed):
        checkpoint = torch.load(model_path, map_location='cpu', weights_only=True)
    network = checkpoint['ema'] if checkpoint.get('ema') is not None else checkpoint['model']
    if not isinstance(network, torch.nn.Module):
        raise ValueError('Checkpoint has no neural network')
    names = network.names
    labels = set(names.values() if isinstance(names, dict) else names)
    if not labels or not labels <= allowed_labels:
        raise ValueError('Specialist must use explicitly allowed classes')
    model = YOLO('yolov8n.yaml')
    model.model, model.task = network.float().eval(), 'detect'
    return model


class WeaponSpecialist:
    """Stateless, serialized GPU inference shared across cameras, without tracking."""
    def __init__(self, path, sha256, device='cuda:0'):
        self.model = load_restricted_model(path, sha256)
        self.device = device
        self.model.to(device)
        self.lock = threading.RLock()
        self.last_error = None

    def detect(self, frame):
        """Return candidates, never verified alerts. Errors propagate to the caller."""
        with self.lock:
            try:
                result = self.model.predict(frame, imgsz=640, conf=.15, device=self.device, verbose=False)[0]
                detections = [{'object_type': 'weapon', 'source': 'weapon_specialist',
                               'raw_label': result.names[int(b.cls[0])], 'confidence': round(float(b.conf[0]), 3),
                               'box': [float(v) for v in b.xyxy[0]], 'track_id': None,
                               'display_name': 'Weapon candidate'} for b in result.boxes]
                self.last_error = None
                return detections
            except Exception:
                self.last_error = 'WEAPON_INFERENCE_FAILED'
                raise

    def crosscheck(self, frame, candidate, general_detector):
        """Require a localized specialist crop match AND beat general-model lookalikes."""
        h, w = frame.shape[:2]
        x1, y1, x2, y2 = candidate['box']
        # Preserve the held-object context and full silhouette. Tight crops can
        # truncate hands/grips and magnify partial guns beyond training scale.
        pad = max(x2-x1, y2-y1) * .75
        left, top = max(0, math.floor(x1-pad)), max(0, math.floor(y1-pad))
        right, bottom = min(w, math.ceil(x2+pad)), min(h, math.ceil(y2+pad))
        if right-left < 16 or bottom-top < 16:
            return {'accepted': False}
        crop = frame[top:bottom, left:right]
        specialized = self.detect(crop)
        general = general_detector.detect(crop)
        if general_detector.last_error:
            return {'accepted': False}
        negatives = [d for d in general if d.get('object_type') in LOOKALIKE_LABELS]
        local = {**candidate, 'box': [x1-left, y1-top, x2-left, y2-top]}
        proof = crop_evidence(local, specialized + negatives)
        if proof['accepted']:
            return proof
        # Check the isolated region at its original full-frame scale as well.
        # Resizing a narrow crop to 640 can magnify a partial gun several-fold.
        # This second view removes unrelated scene pixels without that scale shift.
        import numpy as np
        isolated = np.zeros_like(frame)
        isolated[top:bottom, left:right] = crop
        scale_proof = crop_evidence(candidate, self.detect(isolated))
        # Never bypass the independent crop lookalike scores in this second view.
        scale_proof['negative_score'] = proof['negative_score']
        scale_proof['margin'] = scale_proof['roi_score'] - proof['negative_score']
        scale_proof['accepted'] = scale_proof['roi_score'] >= .6 and scale_proof['margin'] >= .12
        return scale_proof


def detect_candidates(general, specialist, frame):
    """Replace weak open-vocabulary weapon proposals; preserve all other classes."""
    detections = general.detect(frame)
    if specialist is None:
        return detections
    if general.last_error:
        return []  # Independent negative-object checks must remain available.
    return [d for d in detections if d.get('object_type') != 'weapon'] + specialist.detect(frame)
