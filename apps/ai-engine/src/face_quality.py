"""Conservative face enrollment/matching helpers; no model loading or network I/O."""
import cv2
import numpy as np


def normalize(vector):
    """Reject malformed embeddings rather than silently comparing incompatible models."""
    value = np.asarray(vector, dtype=np.float32)
    if value.ndim != 1 or not np.isfinite(value).all() or np.linalg.norm(value) <= 0:
        return None
    return value / np.linalg.norm(value)


def quality(frame, bbox, detection_score, min_pixels=64):
    """Gate recognition on source pixels, detection score and crop sharpness."""
    h, w = frame.shape[:2]
    x1, y1, x2, y2 = [int(v) for v in bbox]
    if x1 < 0 or y1 < 0 or x2 > w or y2 > h:
        return False, 'PARTIAL_FACE'
    if min(x2 - x1, y2 - y1) < min_pixels:
        return False, 'FACE_TOO_SMALL'
    if detection_score < 0.7:
        return False, 'LOW_DETECTION_CONFIDENCE'
    crop = frame[y1:y2, x1:x2]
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
