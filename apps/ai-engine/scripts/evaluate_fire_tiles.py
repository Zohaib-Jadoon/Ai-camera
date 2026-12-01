"""Offline bounded-grid small-fire diagnosis; never connects to the backend."""
import argparse
import json
import os
from pathlib import Path
import sys
import time

import cv2

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from src.weapon_specialist import load_restricted_model, load_safe_yolo_checkpoint, verify_checkpoint_sha256


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('checkpoint')
    parser.add_argument('image')
    parser.add_argument('--sha256', default=os.getenv('FIRE_CHECKPOINT_SHA256'))
    parser.add_argument('--crop', nargs=4, type=int)
    parser.add_argument('--fractions', nargs='+', type=float, default=[.33, .5, .75])
    parser.add_argument('--world', action='store_true')
    parser.add_argument('--size', type=int, default=640)
    args = parser.parse_args()
    image = cv2.imread(args.image)
    if image is None:
        raise ValueError('Image missing')
    if args.crop:
        x1, y1, x2, y2 = args.crop
        image = image[y1:y2, x1:x2]
    sha = verify_checkpoint_sha256(args.checkpoint, args.sha256)
    if args.world:
        model = load_safe_yolo_checkpoint(args.checkpoint, expected_sha256=sha, require_sha256=True)
        model.set_classes(['a small flame from a lighter', 'a candle flame', 'fire', 'smoke',
                           'red clothing', 'orange object', 'LED light', 'reflection',
                           'lighter without a flame', 'human skin', 'lamp', 'wooden furniture'])
    else:
        model = load_restricted_model(args.checkpoint, sha, allowed_labels={'fire', 'smoke', 'other'})
    h, w = image.shape[:2]
    tiles = [(0, 0, w, h)]
    for fraction in args.fractions:
        side = min(h, max(32, round(h*fraction)))
        xs = sorted(set([*range(0, max(1, w-side), max(1, side//2)), w-side]))
        ys = sorted(set([*range(0, max(1, h-side), max(1, side//2)), h-side]))
        tiles.extend((x, y, x+side, y+side) for y in ys for x in xs)
    found = []
    start = time.perf_counter()
    for x1, y1, x2, y2 in tiles:
        result = model.predict(image[y1:y2, x1:x2], imgsz=args.size, conf=.15, device='cuda:0', verbose=False)[0]
        for box in result.boxes:
            coords = [float(v) for v in box.xyxy[0]]
            found.append({'label': result.names[int(box.cls[0])], 'score': round(float(box.conf[0]), 4),
                          'tile': [x1, y1, x2, y2],
                          'box': [coords[0]+x1, coords[1]+y1, coords[2]+x1, coords[3]+y1]})
    print(json.dumps({'sha256': sha, 'tiles': len(tiles), 'seconds': time.perf_counter()-start,
                      'detections': sorted(found, key=lambda d: d['score'], reverse=True)[:25]}))


if __name__ == '__main__':
    main()
