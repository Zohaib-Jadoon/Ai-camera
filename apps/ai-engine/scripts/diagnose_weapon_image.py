"""Read-only model diagnosis on a supplied screenshot. Does not emit alerts or store images."""
import sys
from pathlib import Path
sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from dotenv import load_dotenv
load_dotenv(Path(__file__).resolve().parents[1] / '.env')
import cv2
import json
from src.detector import Detector, WORLD_PROMPT_CLASSES

model = Detector('yolov8s-worldv2.pt')
if not model.is_loaded():
    raise RuntimeError('Model unavailable')
image = cv2.imread(sys.argv[1])
if image is None:
    raise RuntimeError('Image unavailable')
# Optional crop is provided explicitly from the visible screenshot camera pane.
if len(sys.argv) == 6:
    x1, y1, x2, y2 = map(int, sys.argv[2:])
    image = image[y1:y2, x1:x2]
vocabularies = {
    'current': WORLD_PROMPT_CLASSES,
    'focused': ['person', 'handgun', 'rifle', 'knife', 'cell phone', 'remote control', 'power drill', 'hair dryer'],
    'pistol': ['person', 'pistol', 'rifle', 'knife', 'cell phone', 'remote control', 'power drill', 'hair dryer'],
    'gun': ['person', 'gun', 'rifle', 'knife', 'cell phone', 'remote control', 'power drill', 'hair dryer'],
}
for name, labels in vocabularies.items():
    model.model.to('cpu')
    model.model.set_classes(labels)
    model.model.to(model.device)
    model.model.predictor = None
    for size in [640, 960]:
        result = model.model.predict(image, imgsz=size, conf=.05, device=model.device, verbose=False)[0]
        boxes = [{'label': labels[int(b.cls[0])], 'confidence': round(float(b.conf[0]), 3), 'box': [round(float(v)) for v in b.xyxy[0]]}
                 for b in result.boxes]
        print(json.dumps({'vocabulary': name, 'size': size, 'device': model.device, 'detections': boxes}))
