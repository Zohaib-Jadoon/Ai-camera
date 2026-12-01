"""Evaluate a third-party checkpoint with SHA-256 verification, weights_only=True, and trusted local classes only."""
import argparse
import json
import os
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import cv2
from src.weapon_specialist import load_safe_yolo_checkpoint


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('checkpoint')
    parser.add_argument('image')
    parser.add_argument('crop', nargs='*', type=int)
    parser.add_argument('--sha256', default=os.getenv('CHECKPOINT_SHA256'))
    args = parser.parse_args()

    model = load_safe_yolo_checkpoint(args.checkpoint, expected_sha256=args.sha256, require_sha256=True)
    print(json.dumps({'classes': model.model.names, 'restricted_load': True}))

    image = cv2.imread(args.image)
    if image is None:
        raise RuntimeError('Missing input')
    if len(args.crop) >= 4:
        x1, y1, x2, y2 = args.crop[:4]
        image = image[y1:y2, x1:x2]

    for size in [640, 960]:
        result = model.predict(image, imgsz=size, conf=.1, device='cuda:0', verbose=False)[0]
        print(json.dumps({'size': size, 'detections': [{'label': result.names[int(b.cls[0])], 'confidence': round(float(b.conf[0]), 3), 'box': [round(float(v)) for v in b.xyxy[0]]} for b in result.boxes]}))
        if size == 640:
            for box in result.boxes:
                x1, y1, x2, y2 = [int(v) for v in box.xyxy[0]]
                pad = int(max(x2 - x1, y2 - y1) * .25)
                crop = image[max(0, y1 - pad):min(image.shape[0], y2 + pad), max(0, x1 - pad):min(image.shape[1], x2 + pad)]
                roi = model.predict(crop, imgsz=640, conf=.1, device='cuda:0', verbose=False)[0]
                print(json.dumps({'roi_detections': [{'label': roi.names[int(b.cls[0])], 'confidence': round(float(b.conf[0]), 3)} for b in roi.boxes]}))


if __name__ == '__main__':
    main()
