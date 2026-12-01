"""Offline static-negative stress checks. Repeated images are not live-video validation."""
import json
import sys
from pathlib import Path
import cv2
sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from dotenv import load_dotenv
load_dotenv(Path(__file__).resolve().parents[1] / '.env')
from src.detector import Detector
from src.weapon_specialist import WeaponSpecialist
from src.weapon_verification import WeaponGate

base = Detector('yolov8s-worldv2.pt')
specialist = WeaponSpecialist('models/gun-knife-yolo11n-eval.pt', '07241a8fc57d0f3fd29231dd72b9f452375745290b2185440de0165590997cb5', base.device)
for path in sys.argv[1:]:
    frame = cv2.imread(path)
    if frame is None:
        raise RuntimeError('Cannot read negative image')
    h, w = frame.shape[:2]
    small = cv2.resize(frame, (640, max(1, int(h * 640 / w))))
    general = base.detect(small)
    if base.last_error:
        raise RuntimeError('General verifier unavailable')
    detections = [d for d in general if d['object_type'] != 'weapon'] + specialist.detect(small)
    sx = w / small.shape[1]
    sy = h / small.shape[0]
    for d in detections:
        x1, y1, x2, y2 = d['box']
        d['box'] = [x1 * sx, y1 * sy, x2 * sx, y2 * sy]
    gate = WeaponGate()
    any_verified = False
    for i in range(12):
        result = gate.filter(frame, detections, i*.1, lambda image, det: specialist.crosscheck(image, det, base))
        any_verified |= any(d.get('weapon_verified') for d in result)
    print(json.dumps({'image': Path(path).name, 'verified': any_verified, 'stats': gate.stats}))
    if any_verified:
        raise RuntimeError('False alert on supplied negative image')
