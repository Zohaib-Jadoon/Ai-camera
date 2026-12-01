"""Offline fire gate replay. No backend connection, notifications, or new recordings."""
import argparse
import json
from pathlib import Path
import sys
import time
import cv2
import numpy as np

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from dotenv import load_dotenv
load_dotenv(Path(__file__).resolve().parents[1] / '.env')
from src.detector import Detector
from src.fire_specialist import FireSpecialist, add_fire_candidates
from src.fire_verification import FireGate


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('input')
    parser.add_argument('--crop', nargs=4, type=int)
    parser.add_argument('--video', action='store_true')
    parser.add_argument('--report')
    args = parser.parse_args()
    base = Detector('yolov8s-worldv2.pt')
    specialist = FireSpecialist('models/fire-yolo11-eval.pt',
        '032950356a98ecfe8da8d30f1badb1e42af4fcebb0d8da2ac5df43e88fdf5c2d', base.device)
    capture = cv2.VideoCapture(args.input) if args.video else None
    rate = capture.get(cv2.CAP_PROP_FPS) if capture else 1
    count = int(capture.get(cv2.CAP_PROP_FRAME_COUNT)) if capture else 1
    gate, frames, times = FireGate(), [], []
    try:
        for index in range(0, count, max(1, round(rate/8))):
            if capture:
                capture.set(cv2.CAP_PROP_POS_FRAMES, index)
                ok, frame = capture.read()
                if not ok:
                    raise RuntimeError('Video decode failed')
            else:
                frame = cv2.imread(args.input)
            if frame is None:
                raise RuntimeError('Image unavailable')
            if args.crop:
                x1, y1, x2, y2 = args.crop
                frame = frame[y1:y2, x1:x2]
            h, w = frame.shape[:2]
            begin = time.perf_counter()
            small = cv2.resize(frame, (640, max(1, round(h * 640 / w))))
            general = base.detect(small)
            if base.last_error:
                raise RuntimeError('General model failed')
            for det in general:
                det['box'] = [value * (w/640 if n%2 == 0 else h/small.shape[0]) for n, value in enumerate(det['box'])]
            detections = add_fire_candidates(frame, general, specialist, base)
            candidates = [d for d in detections if d['object_type'] in ('fire', 'smoke')]
            image_checks = [{ 'box': det['box'], 'proof': specialist.crosscheck(frame, det, base)}
                            for det in candidates if det.get('fire_specialist')] if not capture else []
            result = gate.filter(frame, detections, index/rate,
                lambda image, det: specialist.crosscheck(image, det, base) if det.get('fire_specialist') else base.crosscheck_fire(image, det))
            elapsed = (time.perf_counter()-begin)*1000
            times.append(elapsed)
            frames.append({'seconds': index/rate, 'candidates': candidates,
                           'verified': [d for d in result if d.get('fire_verified')], 'pipeline_ms': elapsed,
                           'image_only_checks': image_checks})
        report = {'input': Path(args.input).name, 'kind': 'video' if capture else 'single_image',
                  'samples': len(frames), 'stats': gate.stats,
                  'first_sample_ms': times[0] if times else None,
                  'warmed_p50_ms': float(np.median(times[1:])) if len(times) > 1 else None,
                  'warmed_p95_ms': float(np.percentile(times[1:], 95)) if len(times) > 1 else None, 'frames': frames}
        if args.report:
            Path(args.report).write_text(json.dumps(report, indent=2), encoding='utf8')
        print(json.dumps({k: v for k, v in report.items() if k != 'frames'}))
        if not capture:
            print(json.dumps(frames[0]))
    finally:
        if capture:
            capture.release()


if __name__ == '__main__':
    main()
