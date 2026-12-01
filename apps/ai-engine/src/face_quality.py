"""Conservative face enrollment/matching helpers; no model loading or network I/O."""
import math
import cv2
import numpy as np


def normalize(vector):
    """Reject malformed embeddings rather than silently comparing incompatible models."""
    if vector is None:
        return None
    try:
        value = np.asarray(vector, dtype=np.float32)
    except (TypeError, ValueError):
        return None
    if value.ndim != 1 or value.size == 0 or not np.isfinite(value).all():
        return None
    norm = float(np.linalg.norm(value))
    if not math.isfinite(norm) or norm <= 0.0:
        return None
    return value / norm


def quality(frame, bbox, detection_score, min_pixels=64):
    """Gate recognition on source pixels, detection score and crop sharpness."""
    if frame is None or getattr(frame, 'size', 0) == 0:
        return False, 'INVALID_FRAME'
    if bbox is None or len(bbox) != 4 or not all(isinstance(v, (int, float, np.number)) and math.isfinite(float(v)) for v in bbox):
        return False, 'INVALID_BBOX'
    if detection_score is None or not isinstance(detection_score, (int, float, np.number)) or not math.isfinite(float(detection_score)):
        return False, 'LOW_DETECTION_CONFIDENCE'
    h, w = frame.shape[:2]
    x1, y1, x2, y2 = [int(v) for v in bbox]
    if x1 < 0 or y1 < 0 or x2 > w or y2 > h:
        return False, 'PARTIAL_FACE'
    if x2 <= x1 or y2 <= y1 or min(x2 - x1, y2 - y1) < min_pixels:
        return False, 'FACE_TOO_SMALL'
    if float(detection_score) < 0.7:
        return False, 'LOW_DETECTION_CONFIDENCE'
    crop = frame[y1:y2, x1:x2]
    if crop.size == 0:
        return False, 'FACE_TOO_SMALL'
    gray = cv2.cvtColor(cv2.resize(crop, (112, 112)), cv2.COLOR_BGR2GRAY)
    if cv2.Laplacian(gray, cv2.CV_64F).var() < 35:
        return False, 'BLURRED_FACE'
    return True, None


def match_identity(embedding, gallery, threshold=0.6, margin=0.08):
    """Score every enrolled photo, but compare runner-up *identities*, not photos."""
    vector = normalize(embedding)
    if vector is None:
        return None, 0.0
    scores = []
    for person_id, (_, examples, _, _) in gallery.items():
        valid = [float(np.dot(vector, example)) for example in examples if example.shape == vector.shape]
        if valid:
            scores.append((max(valid), person_id))
    scores.sort(reverse=True)
    if not scores:
        return None, 0.0
    score, person_id = scores[0]
    runner_up = scores[1][0] if len(scores) > 1 else -1.0
    if score < threshold or score - runner_up < margin:
        return None, max(0.0, score)
    return person_id, min(1.0, score)
