"""Evaluate a third-party checkpoint with restricted deserialization and trusted local classes only."""
import sys
from pathlib import Path
sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import importlib
import json
import torch
import cv2
from ultralytics import YOLO

path = sys.argv[1]
allowed = []
for name in torch.serialization.get_unsafe_globals_in_checkpoint(path):
    module, attr = name.rsplit('.', 1)
    if module == 'builtins' and attr in {'set', 'slice'}:
        obj = getattr(importlib.import_module(module), attr)
    elif module.startswith(('torch.nn.modules.', 'ultralytics.nn.modules.', 'ultralytics.nn.tasks')):
        obj = getattr(importlib.import_module(module), attr)
        if not isinstance(obj, type) or not issubclass(obj, torch.nn.Module):
            raise RuntimeError(f'Not an allowed neural-network class: {name}')
    else:
        raise RuntimeError(f'Untrusted checkpoint global: {name}')
    allowed.append(obj)
with torch.serialization.safe_globals(allowed):
    checkpoint = torch.load(path, map_location='cpu', weights_only=True)
network = checkpoint['ema'] if checkpoint.get('ema') is not None else checkpoint['model']
if not isinstance(network, torch.nn.Module):
    raise RuntimeError('Invalid model')
print(json.dumps({'classes': network.names, 'restricted_load': True}))
model = YOLO('yolov8n.yaml')
model.model = network.float().eval()
model.task = 'detect'
image = cv2.imread(sys.argv[2])
if image is None: raise RuntimeError('Missing input')
if len(sys.argv) >= 7:
    x1, y1, x2, y2 = map(int, sys.argv[3:7])
    image = image[y1:y2, x1:x2]
for size in [640, 960]:
    result = model.predict(image, imgsz=size, conf=.1, device='cuda:0', verbose=False)[0]
    print(json.dumps({'size': size, 'detections': [{'label': result.names[int(b.cls[0])], 'confidence': round(float(b.conf[0]), 3), 'box': [round(float(v)) for v in b.xyxy[0]]} for b in result.boxes]}))
    if size == 640:
        for box in result.boxes:
            x1,y1,x2,y2 = [int(v) for v in box.xyxy[0]]
            pad = int(max(x2-x1,y2-y1)*.25)
            crop = image[max(0,y1-pad):min(image.shape[0],y2+pad),max(0,x1-pad):min(image.shape[1],x2+pad)]
            roi = model.predict(crop, imgsz=640, conf=.1, device='cuda:0', verbose=False)[0]
            print(json.dumps({'roi_detections': [{'label': roi.names[int(b.cls[0])], 'confidence': round(float(b.conf[0]), 3)} for b in roi.boxes]}))
