"""
Face recognition engine using InsightFace (ArcFace + RetinaFace).
Reports unavailable recognition when InsightFace cannot initialize.
Fetches known embeddings from backend on startup.
"""
import math
import numpy as np
import logging
import os
import threading
import time
from typing import TYPE_CHECKING, Optional

from .config import config
from .face_quality import normalize, quality, match_identity

if TYPE_CHECKING:
    from insightface.app import FaceAnalysis

logger = logging.getLogger(__name__)

try:
    import insightface  # type: ignore[import-untyped]
    from insightface.app import FaceAnalysis  # type: ignore[import-untyped]
    INSIGHTFACE_AVAILABLE = True
except ImportError:
    INSIGHTFACE_AVAILABLE = False
    logger.warning("InsightFace not available — face recognition unavailable")


class FaceEngine:
    SIMILARITY_THRESHOLD = config.FACE_SIMILARITY_THRESHOLD  # 0.6

    def __init__(self):
        self.app: Optional["FaceAnalysis"] = None
        self._loaded = False
        self._lock = threading.RLock()
        self.last_error = "MODEL_UNAVAILABLE"
        # {person_id: (name, embedding_vector, alert_message, alert_enabled)}
        self.known_faces: dict[str, tuple[str, list[np.ndarray], Optional[str], bool]] = {}
        self._confirmations: dict[tuple[str, str], float] = {}
        self.model_name = os.getenv('INSIGHTFACE_MODEL', 'buffalo_l')

        if INSIGHTFACE_AVAILABLE:
            try:
                import onnxruntime as ort
                if hasattr(ort, 'preload_dlls') and 'CUDAExecutionProvider' in ort.get_available_providers():
                    ort.preload_dlls()
                has_cuda = "CUDAExecutionProvider" in ort.get_available_providers()
            except ImportError:
                has_cuda = False

            try:
                root = os.getenv("INSIGHTFACE_ROOT", os.path.expanduser("~/.insightface"))
                ctx_id = int(os.getenv("INSIGHTFACE_CTX_ID", "0" if has_cuda else "-1"))
                if ctx_id >= 0 and not has_cuda:
                    raise RuntimeError('GPU face recognition requested but ONNX CUDA provider is unavailable')
                providers = [('CUDAExecutionProvider', {'device_id': ctx_id}), 'CPUExecutionProvider'] if ctx_id >= 0 else ['CPUExecutionProvider']
                self.app = FaceAnalysis(name=self.model_name, root=root, providers=providers,
                                        allowed_modules=['detection', 'recognition'])
                self.app.prepare(ctx_id=ctx_id, det_size=(640, 640))
                if ctx_id >= 0 and any('CUDAExecutionProvider' not in model.session.get_providers()
                                       for model in self.app.models.values()):
                    raise RuntimeError('ONNX face model silently fell back from CUDA')
                self._loaded = True
                self.last_error = None
                logger.info(f"InsightFace ({self.model_name}) loaded successfully (ctx_id={ctx_id})")
            except Exception as e:
                self.app = None
                logger.error(f"InsightFace load failed: {e}")

    def is_loaded(self) -> bool:
        return self._loaded

    def cleanup_camera(self, camera_id):
        """Discard confirmation history after camera removal or policy changes."""
        with self._lock:
            self._confirmations = {key: value for key, value in self._confirmations.items() if key[0] != camera_id}

    def _set_detection_size(self, size):
        """Support both old SCRFD input_size and newer InsightFace input_sizes APIs."""
        detector = self.app.det_model
        requested = (size, size)
        fixed = getattr(detector, 'static_input_size', None)
        if fixed is not None and tuple(fixed) != requested:
            raise ValueError('Face detector has a fixed input shape; choose its native size')
        detector.input_size = requested
        if hasattr(detector, 'input_sizes'):
            detector.input_sizes = [requested]

    def register_face(self, person_id: str, name: str, embedding: list[float], alert_message: Optional[str] = None, alert_enabled: bool = False):
        """Register a known face embedding."""
        with self._lock:
            vector = normalize(embedding)
            if vector is None:
                return
            examples = self.known_faces.get(person_id, (name, [], None, False))[1]
            self.known_faces[person_id] = (name, (examples + [vector])[-20:], alert_message, alert_enabled)

    def load_embeddings(self, data: list):
        """Load known face embeddings from a provided list of records."""
        with self._lock:
            self._load_embeddings(data)

    def _load_embeddings(self, data: list):
        try:
            self.known_faces.clear()
            self._confirmations.clear()
            for item in data or []:
                if item.get("embedding_vector") and item.get("person_id"):
                    person = item.get("person") or {}
                    self.register_face(
                        item["person_id"],
                        person.get("name", "Unknown"),
                        item["embedding_vector"],
                        person.get("alert_message"),
                        bool(person.get("alert_enabled", False)),
                    )
            logger.info(f"Loaded {len(self.known_faces)} face embeddings from backend sync")
        except Exception as e:
            logger.error(f"Failed to load face embeddings: {e}")

    def extract_embedding(self, frame) -> Optional[list[float]]:
        """Enroll exactly one clear face; never guess who a group photo belongs to."""
        with self._lock:
            return self._extract_embedding(frame)

    def _extract_embedding(self, frame) -> Optional[list[float]]:
        if frame is None or getattr(frame, 'size', 0) == 0 or not self._loaded or self.app is None:
            return None
        try:
            self._set_detection_size(640)
            detected = self.app.get(frame)
            if not detected:
                return None

            if len(detected) != 1:
                raise ValueError('Use a photo containing exactly one face')
            face = detected[0]
            bbox = getattr(face, 'bbox', None)
            det_score = getattr(face, 'det_score', None)
            ok, reason = quality(frame, bbox, det_score, 80)
            if not ok:
                raise ValueError(f'Enrollment rejected: {reason}. Use a sharp, closer, front-facing photo')
            vector = normalize(getattr(face, 'normed_embedding', None))
            if vector is None:
                return None
            return vector.tolist()
        except ValueError:
            raise
        except Exception as e:
            logger.error(f"Failed to extract embedding: {e}")
            return None

    def process(self, frame, camera_id='', policy=None) -> list[dict]:
        """Detect and recognize faces in a video frame."""
        if frame is None or getattr(frame, 'size', 0) == 0:
            return []

        with self._lock:
            if self._loaded and self.app is not None:
                return self._real_process(frame, camera_id, policy if isinstance(policy, dict) else {})
            return []

    def _real_process(self, frame, camera_id='', policy=None) -> list[dict]:
        assert self.app is not None
        faces = []
        try:
            policy = policy if isinstance(policy, dict) else {}
            raw_size = policy.get('face_det_size')
            size = int(raw_size) if raw_size is not None else 640
            size = size if size in (320, 640, 960, 1280) else 640

            raw_min_pixels = policy.get('face_min_pixels')
            min_pixels = int(raw_min_pixels) if raw_min_pixels is not None else 64

            raw_threshold = policy.get('face_match_threshold')
            match_threshold = float(raw_threshold) if raw_threshold is not None else self.SIMILARITY_THRESHOLD

            self._set_detection_size(size)
            detected = self.app.get(frame) or []
            now = time.monotonic()
            self._confirmations = {key: value for key, value in self._confirmations.items() if now - value < 10}
            present: set[tuple[str, str]] = set()
            fh, fw = frame.shape[:2]
            self.last_error = None

            for face in detected:
                raw_bbox = getattr(face, 'bbox', None)
                if raw_bbox is None or len(raw_bbox) != 4:
                    continue
                try:
                    coords = [float(v) for v in raw_bbox]
                except (TypeError, ValueError):
                    continue
                if not all(math.isfinite(v) for v in coords):
                    continue

                x1, y1, x2, y2 = coords
                cx1 = max(0, min(fw, int(x1)))
                cy1 = max(0, min(fh, int(y1)))
                cx2 = max(cx1, min(fw, int(x2)))
                cy2 = max(cy1, min(fh, int(y2)))
                clipped_bbox = [cx1, cy1, cx2, cy2]

                det_score = getattr(face, 'det_score', None)
                ok, reason = quality(frame, coords, det_score, min_pixels)

                raw_emb = getattr(face, 'normed_embedding', None)
                embedding = normalize(raw_emb) if raw_emb is not None else None
                if ok and embedding is None:
                    ok = False
                    reason = 'MISSING_EMBEDDING'

                if ok and embedding is not None:
                    person_id, person_name, score, alert_message, alert_enabled = self._match(embedding, match_threshold)
                else:
                    person_id, person_name, score, alert_message, alert_enabled = (None, None, 0.0, None, False)

                key = (camera_id, person_id)
                confirmed = person_id is not None and key in self._confirmations
                if person_id is not None:
                    present.add((camera_id, person_id))

                faces.append({
                    "is_known": person_id is not None,
                    "person_id": person_id,
                    "person_name": person_name,
                    "confidence": round(score, 3),
                    "bbox": clipped_bbox,
                    "alert_message": alert_message,
                    "alert_enabled": alert_enabled,
                    "quality_ok": ok,
                    "quality_reason": reason,
                    "confirmed": confirmed,
                })

            # A named identity cannot occupy two faces in the same camera frame.
            ids = [result['person_id'] for result in faces if result['person_id']]
            duplicates = {pid for pid in ids if ids.count(pid) > 1}
            for result in faces:
                if result['person_id'] in duplicates:
                    dup_key = (camera_id, result['person_id'])
                    present.discard(dup_key)
                    self._confirmations.pop(dup_key, None)
                    result.update(person_id=None, person_name=None, is_known=False,
                                  confirmed=False, alert_enabled=False, quality_reason='DUPLICATE_IDENTITY')

            # Persist multi-frame confirmation across brief misses within the 10s TTL window.
            self._confirmations.update({key: now for key in present})
        except Exception as e:
            self.last_error = "INFERENCE_FAILED"
            logger.error(f"Face processing error: {e}")
            return []
        return faces

    def _match(self, embedding: np.ndarray, threshold=None) -> tuple[Optional[str], Optional[str], float, Optional[str], bool]:
        """Cosine similarity match against known faces."""
        person_id, score = match_identity(embedding, self.known_faces, threshold if threshold is not None else self.SIMILARITY_THRESHOLD)
        if person_id is None:
            return None, None, score, None, False
        name, _, message, enabled = self.known_faces[person_id]
        return person_id, name, score, message, enabled
