"""Read-only GPU regression check for supplied non-fire images; no images/templates saved."""
import sys
from pathlib import Path
sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from dotenv import load_dotenv
load_dotenv(Path(__file__).resolve().parents[1] / '.env')
import json
import cv2
import numpy as np
from src.detector import Detector
from src.fire_verification import FireGate, FIRE_LABELS
from src.fire_detector import FireDetector

detector = Detector('yolov8s-worldv2.pt')
if not detector.is_loaded():
    raise RuntimeError('Model unavailable; negative test cannot pass by disabling inference')
images = [(Path(path).name, cv2.imread(path)) for path in sys.argv[1:]]
for name, color in [('orange_rectangle', (80, 180, 255)), ('red_rectangle', (20, 20, 255))]:
    image = np.zeros((400, 600, 3), dtype=np.uint8)
    image[80:250, 200:320] = color
    images.append((name, image))
for name, image in images:
    if image is None:
        raise RuntimeError(f'Cannot read input: {name}')
    # Keep screenshot overlays: a deliberately challenging non-fire regression input.
    scale = min(1., 1280 / max(image.shape[:2]))
    image = cv2.resize(image, (round(image.shape[1]*scale), round(image.shape[0]*scale)))
    gate, count = FireGate(), 0
    for t in [0., .2, .4, .7, .9, 1.1]:
        detections = detector.detect(image)
        if detector.last_error:
            raise RuntimeError('Inference failed; cannot count as a negative success')
        count += sum(d['object_type'] in FIRE_LABELS for d in detections)
        output = gate.filter(image, detections, t, detector.crosscheck_fire)
        if any(d.get('fire_verified') for d in output):
            raise RuntimeError(f'Non-fire input generated a fire alert: {name}')
    print(json.dumps({'input': name, 'device': detector.device, 'legacy_color_boxes': len(FireDetector().detect(image)),
                      'model_candidate_frames': count, 'verified_fire_alerts': 0, 'gate': gate.stats}))
