"""Optional gun/blade specialist; detections still require the normal evidence gate."""
import builtins
import hashlib
import hmac
import importlib
import math
import re
from pathlib import Path
import threading

from .weapon_verification import LOOKALIKE_LABELS, _is_lookalike, crop_evidence

_SHA256_HEX_RE = re.compile(r'^[0-9a-f]{64}$')
_TRUSTED_NN_PREFIXES = ('torch.nn.modules.', 'ultralytics.nn.modules.', 'ultralytics.nn.tasks.')


def compute_file_sha256(path: Path | str) -> str:
    """Stream-hash a checkpoint file using SHA-256."""
    digest = hashlib.sha256()
    with open(Path(path), 'rb') as handle:
        for chunk in iter(lambda: handle.read(1024 * 1024), b''):
            digest.update(chunk)
    return digest.hexdigest()


def verify_checkpoint_sha256(path: Path | str, expected_sha256: str | None) -> str:
    """Verify a checkpoint's SHA-256 digest against an expected 64-char hex string."""
    if not isinstance(expected_sha256, str) or not _SHA256_HEX_RE.fullmatch(expected_sha256.strip().lower()):
        raise ValueError('A pinned 64-character SHA256 is required for checkpoint verification')
    actual = compute_file_sha256(path)
    if not hmac.compare_digest(actual, expected_sha256.strip().lower()):
        raise ValueError('Checkpoint weight checksum mismatch')
    return actual


def _is_trusted_nn_module(module: str) -> bool:
    """Allow installed torch/ultralytics neural-network modules with strict prefix boundaries."""
    return module == 'ultralytics.nn.tasks' or module.startswith(_TRUSTED_NN_PREFIXES)


def collect_safe_globals(model_path: Path | str, torch_mod) -> list:
    """Inspect pickle globals in a checkpoint and return only explicitly trusted classes."""
    allowed = []
    for name in torch_mod.serialization.get_unsafe_globals_in_checkpoint(model_path):
        if '.' not in name:
            raise ValueError(f'Untrusted checkpoint global: {name}')
        module, attr = name.rsplit('.', 1)
        if module == 'builtins' and attr in {'set', 'slice'}:
            obj = getattr(builtins, attr)
        elif _is_trusted_nn_module(module):
            obj = getattr(importlib.import_module(module), attr)
            if not isinstance(obj, type) or not issubclass(obj, torch_mod.nn.Module):
                raise ValueError(f'Untrusted checkpoint class: {name}')
        else:
            raise ValueError(f'Untrusted checkpoint global: {name}')
        allowed.append(obj)
    return allowed


def load_safe_yolo_checkpoint(
    path: Path | str,
    expected_sha256: str | None = None,
    *,
    require_sha256: bool = False,
    allowed_labels=None,
    yolo_cls=None,
    yolo_world_cls=None,
):
    """Load a YOLO checkpoint with weights_only=True, strict safe globals, and optional SHA-256 verification."""
    if require_sha256 or expected_sha256 is not None:
        if not isinstance(expected_sha256, str) or not _SHA256_HEX_RE.fullmatch(expected_sha256.strip().lower()):
            raise ValueError('A pinned 64-character SHA256 is required for checkpoint verification')
    model_path = Path(path)
    if not model_path.is_file():
        raise FileNotFoundError(f'Checkpoint file not found: {model_path}')
    if require_sha256 or expected_sha256 is not None:
        verify_checkpoint_sha256(model_path, expected_sha256)
    import torch
    if yolo_cls is None or yolo_world_cls is None:
        from ultralytics import YOLO as _YOLO
        yolo_cls = yolo_cls or _YOLO
        if yolo_world_cls is None:
            try:
                from ultralytics import YOLOWorld as _YOLOWorld
                yolo_world_cls = _YOLOWorld
            except ImportError:
                yolo_world_cls = yolo_cls

    allowed = collect_safe_globals(model_path, torch)
    with torch.serialization.safe_globals(allowed):
        checkpoint = torch.load(model_path, map_location='cpu', weights_only=True)
    if not isinstance(checkpoint, dict):
        raise ValueError('Checkpoint must be a serialized dict')
    network = checkpoint['ema'] if checkpoint.get('ema') is not None else checkpoint.get('model')
    if not isinstance(network, torch.nn.Module):
        raise ValueError('Checkpoint has no neural network')
    names = getattr(network, 'names', None)
    if allowed_labels is not None:
        labels = set(names.values() if isinstance(names, dict) else (names or ()))
        if not labels or not labels <= set(allowed_labels):
            raise ValueError('Specialist must use explicitly allowed classes')
    if hasattr(network, 'set_classes') or 'world' in model_path.name.lower():
        model = yolo_world_cls('yolov8s-worldv2.yaml')
    else:
        model = yolo_cls('yolov8n.yaml')
    model.model, model.task = network.float().eval(), 'detect'
    return model


def load_restricted_model(path, expected_sha256, *, allowed_labels=frozenset({'gun', 'knife'})):
    """Load pinned weights using only trusted installed neural-network classes."""
    return load_safe_yolo_checkpoint(
        path,
        expected_sha256,
        require_sha256=True,
        allowed_labels=allowed_labels,
    )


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
        if getattr(general_detector, '_supports_low_lookalikes', False) is True:
            general = general_detector.detect(crop, include_low_lookalikes=True)
        else:
            general = general_detector.detect(crop)
        if general_detector.last_error:
            return {'accepted': False}
        negatives = [d for d in general if _is_lookalike(d)]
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
