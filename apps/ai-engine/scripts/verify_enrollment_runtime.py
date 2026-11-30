"""Read one existing enrollment photo from stdin; validate real GPU execution without saving biometrics."""
import sys
import json
import time
from pathlib import Path
sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from dotenv import load_dotenv
load_dotenv(Path(__file__).resolve().parents[1] / '.env')
from src.enrollment_image import decode_enrollment_image
from src.face_engine import FaceEngine
from src.detector import Detector
import numpy as np

image = sys.stdin.read()
engine = FaceEngine()
if not engine.is_loaded():
    raise RuntimeError('Face model failed to initialize')
start = time.monotonic()
embedding = engine.extract_embedding(decode_enrollment_image(image))
if embedding is None or len(embedding) != 512 or not np.isfinite(embedding).all():
    raise RuntimeError('Existing enrollment photo did not produce a valid face template')
print(json.dumps({'face_template_dimensions': len(embedding), 'face_extraction_ms': round((time.monotonic()-start)*1000),
                  'face_cuda': all('CUDAExecutionProvider' in model.session.get_providers() for model in engine.app.models.values())}))
detector = Detector('yolov8s-worldv2.pt')
if not detector.is_loaded():
    raise RuntimeError('YOLO failed to initialize')
frame = np.zeros((640, 640, 3), dtype=np.uint8)
candidate = {'object_type': 'weapon', 'raw_label': 'handgun', 'box': [150, 150, 400, 400], 'confidence': .9}
result = detector.crosscheck_weapon(frame, candidate)
if result['accepted']:
    raise RuntimeError('Empty synthetic frame incorrectly corroborated a weapon')
print(json.dumps({'weapon_crop_device': detector.device, 'empty_crop_rejected': True, 'prompt_categories': len(detector.model.names)}))
