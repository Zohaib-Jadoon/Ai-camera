"""Scoped cross-camera candidates from a local, licensed person-ReID ONNX export.
Input: RGB ImageNet-normalized NCHW [1,3,256,128]. Output: embedding [1,D].
No ImageNet classifier or histogram fallback is used for identity association.
"""
import logging
import math
import os
import time
import uuid
from dataclasses import dataclass, field
from pathlib import Path
import cv2
import numpy as np
from .face_quality import normalize

logger = logging.getLogger(__name__)


@dataclass
class ReIDConfig:
    """Conservative initial values; calibrate using site positive/negative pairs."""
    match_threshold: float = 0.80
    ambiguity_margin: float = 0.08
    max_gallery_size: int = 500
    gallery_ttl_sec: float = 300.0
    min_crop_size: int = 40
    frame_skip: int = 1
    min_travel_sec: float = 2.0


@dataclass
class GalleryEntry:
    """Latest appearance and bounded pseudonymous journey."""
    global_id: str
    camera_id: str
    track_id: str
    embedding: np.ndarray
    timestamp: float
    group: str = ''
    sightings: list[tuple[str, float]] = field(default_factory=list)


class ReIDEngine:
    """Appearance association only; never supplies an enrolled person's identity."""
    def __init__(self, config=None):
        self.config = config or ReIDConfig()
        self._gallery = []
        self._track_map = {}
        self._frame_counter = {}
        self._session = None
        self._loaded = False
        self.last_error = 'REID_MODEL_NOT_CONFIGURED'
        self.model_name = 'unconfigured'
        self._policies = {}
        path = os.getenv('REID_ONNX_MODEL', '')
        if path:
            try:
                import hashlib
                import onnxruntime as ort
                if not Path(path).is_file():
                    raise ValueError('REID_ONNX_MODEL is not a local file')
                requested = os.getenv('REID_DEVICE', 'auto')
                gpu = requested != 'cpu' and 'CUDAExecutionProvider' in ort.get_available_providers()
                if requested not in ('auto', 'cpu', 'cuda'):
                    raise ValueError('REID_DEVICE must be auto, cpu or cuda')
                if requested == 'cuda' and not gpu:
                    raise ValueError('ReID CUDA provider unavailable')
                if gpu and hasattr(ort, 'preload_dlls'):
                    ort.preload_dlls()
                providers = ['CUDAExecutionProvider', 'CPUExecutionProvider'] if gpu else ['CPUExecutionProvider']
                self._session = ort.InferenceSession(path, providers=providers)
                if gpu and 'CUDAExecutionProvider' not in self._session.get_providers():
                    raise ValueError('ReID CUDA initialization fell back to CPU')
                inputs = self._session.get_inputs()
                if len(inputs) != 1 or inputs[0].type != 'tensor(float)' or len(inputs[0].shape) != 4:
                    raise ValueError('Expected one float32 NCHW input')
                for actual, expected in zip(inputs[0].shape, [1, 3, 256, 128]):
                    if isinstance(actual, int) and actual != expected:
                        raise ValueError('Expected input shape [1,3,256,128]')
                self._input = inputs[0].name
                output = self._session.run(None, {self._input: np.zeros((1, 3, 256, 128), np.float32)})[0]
                if output.ndim != 2 or output.shape[0] != 1 or not 128 <= output.shape[1] <= 4096:
                    raise ValueError('Expected a [1,D] ReID embedding')
                with open(path, 'rb') as model_file:
                    digest = hashlib.file_digest(model_file, 'sha256').hexdigest()[:16]
                self.model_name = f'{Path(path).stem}:{digest}'
                self._loaded = True
                self.last_error = None
                logger.info('ReID model loaded: %s providers=%s', self.model_name, self._session.get_providers())
            except Exception as exc:
                self._session = None
                self.last_error = 'REID_MODEL_LOAD_FAILED'
                logger.error('ReID disabled: %s', exc)

    def is_loaded(self):
        """Report absence explicitly instead of producing heuristic identity claims."""
        return self._loaded

    def configure(self, cameras):
        """Clear identities when camera scope changes, including removed cameras."""
        policies = {c['id']: (bool(c.get('reid_enabled', False)), c.get('reid_group', '').strip()) for c in cameras}
        if policies != self._policies:
            self._gallery.clear()
            self._track_map.clear()
            self._frame_counter.clear()
            self._policies = policies

    def _extract_embedding(self, crop):
        if not self._loaded or self._session is None or crop is None or getattr(crop, 'size', 0) == 0:
            return None
        rgb = cv2.cvtColor(cv2.resize(crop, (128, 256)), cv2.COLOR_BGR2RGB).astype(np.float32) / 255.0
        rgb = (rgb - np.array([.485, .456, .406], np.float32)) / np.array([.229, .224, .225], np.float32)
        tensor = np.ascontiguousarray(rgb.transpose(2, 0, 1)[None])
        try:
            output = self._session.run(None, {self._input: tensor})[0]
            if output is None or len(output) == 0:
                return None
            return normalize(output[0])
        except Exception:
            self.last_error = 'REID_INFERENCE_FAILED'
            return None

    def _evict_stale(self):
        now = time.time()
        self._gallery = [e for e in self._gallery if now - e.timestamp < self.config.gallery_ttl_sec][-self.config.max_gallery_size:]
        retained = {e.global_id for e in self._gallery}
        self._track_map = {key: value for key, value in self._track_map.items() if value in retained}

    def process(self, detections, frame, camera_id):
        """Associate selected cameras within one group and plausible travel time."""
        enabled, group = self._policies.get(camera_id, (False, ''))
        if not enabled or not group or not self._loaded or frame is None or getattr(frame, 'size', 0) == 0:
            return []
        self._frame_counter[camera_id] = self._frame_counter.get(camera_id, 0) + 1
        if self._frame_counter[camera_id] % self.config.frame_skip:
            return []
        self._evict_stale()
        now = time.time()
        h, w = frame.shape[:2]
        events = []
        active = {str(d['track_id']) for d in detections if d.get('object_type') == 'person' and d.get('track_id') is not None}
        claimed = {value for key, value in self._track_map.items() if key[1] == camera_id and key[0] in active}
        for det in detections:
            if det.get('object_type') != 'person' or det.get('track_id') is None:
                continue
            tid = str(det['track_id'])
            box = det.get('smooth_box') or det.get('box')
            if box is None or len(box) != 4 or not all(isinstance(v, (int, float, np.number)) and math.isfinite(float(v)) for v in box):
                continue
            x1, y1, x2, y2 = map(int, box)
            x1, y1, x2, y2 = max(0, x1), max(0, y1), min(w, x2), min(h, y2)
            if min(x2 - x1, y2 - y1) < self.config.min_crop_size:
                continue
            raw_embedding = self._extract_embedding(frame[y1:y2, x1:x2])
            embedding = normalize(raw_embedding)
            if embedding is None:
                continue
            key = (tid, camera_id)
            gid = self._track_map.get(key)
            existing = next((e for e in self._gallery if e.global_id == gid), None)
            if existing and existing.camera_id == camera_id:
                existing.timestamp, existing.embedding = now, embedding
                continue
            self._track_map.pop(key, None)
            scores = []
            for e in self._gallery:
                if (
                    e.group == group
                    and e.camera_id != camera_id
                    and now - e.timestamp >= self.config.min_travel_sec
                    and e.embedding.shape == embedding.shape
                ):
                    sim = float(np.dot(embedding, e.embedding))
                    if math.isfinite(sim):
                        scores.append((sim, e))
            scores.sort(key=lambda pair: pair[0], reverse=True)
            best = scores[0] if scores else None
            runner_up = scores[1][0] if len(scores) > 1 else -1
            if best and best[1].global_id not in claimed and best[0] >= self.config.match_threshold and best[0] - runner_up >= self.config.ambiguity_margin:
                similarity, entry = best
                events.append({'track_id': tid, 'global_id': entry.global_id, 'matched_camera': entry.camera_id,
                               'matched_track': entry.track_id, 'similarity': round(min(1.0, similarity), 3),
                               'camera_id': camera_id, 'object_type': 'CROSS_CAMERA_MATCH', 'status': 'CANDIDATE',
                               'model': self.model_name, 'sighting_count': len(entry.sightings) + 1})
                self._track_map = {k: v for k, v in self._track_map.items() if v != entry.global_id}
                entry.camera_id, entry.track_id, entry.timestamp, entry.embedding = camera_id, tid, now, embedding
                entry.sightings = (entry.sightings + [(camera_id, now)])[-100:]
            else:
                entry = GalleryEntry(str(uuid.uuid4()), camera_id, tid, embedding, now, group, [(camera_id, now)])
                self._gallery.append(entry)
            self._track_map[key] = entry.global_id
            claimed.add(entry.global_id)
        self._evict_stale()
        return events

    def get_timeline(self, global_id):
        """Return the bounded in-memory journey; backend persists candidate handoffs."""
        return next((e.sightings for e in self._gallery if e.global_id == global_id), [])

    def cleanup(self, active_ids, camera_id):
        """Expire local tracker IDs while retaining the cross-camera gallery."""
        active = {str(t) for t in active_ids}
        self._track_map = {k: v for k, v in self._track_map.items() if k[1] != camera_id or k[0] in active}
