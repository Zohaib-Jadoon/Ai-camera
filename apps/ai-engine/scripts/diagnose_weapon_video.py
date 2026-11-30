"""Offline recorded-video diagnosis; never connects to cameras or emits live alerts."""
import argparse
import json
from pathlib import Path
import sys
import time
import cv2

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('video')
    parser.add_argument('--preview')
    parser.add_argument('--crop', type=int, nargs=4)
    parser.add_argument('--checkpoint')
    parser.add_argument('--specialist')
    parser.add_argument('--sha256')
    parser.add_argument('--size', type=int, choices=[640, 960, 1280], default=640)
    parser.add_argument('--report')
    args = parser.parse_args()
    cap = cv2.VideoCapture(args.video)
    if not cap.isOpened():
        raise RuntimeError('Cannot open supplied video')
    fps, count = cap.get(cv2.CAP_PROP_FPS), int(cap.get(cv2.CAP_PROP_FRAME_COUNT))
    if fps <= 0 or count <= 0:
        raise RuntimeError('Invalid video metadata')
    if args.preview:
        panels = []
        for seconds in [0, 2, 4, 6, 8, 10]:
            cap.set(cv2.CAP_PROP_POS_MSEC, seconds * 1000)
            ok, frame = cap.read()
            if not ok:
                break
            frame = cv2.resize(frame, (640, 360))
            cv2.putText(frame, f'{seconds}s', (12, 355), cv2.FONT_HERSHEY_SIMPLEX, .8, (255, 255, 255), 2)
            panels.append(frame)
        cap.release()
        if len(panels) != 6:
            raise RuntimeError('Preview expects at least ten seconds of video')
        cv2.imwrite(args.preview, cv2.vconcat([cv2.hconcat(panels[:3]), cv2.hconcat(panels[3:])]))
        print(args.preview)
        return

    from dotenv import load_dotenv
    load_dotenv(Path(__file__).resolve().parents[1] / '.env')
    from src.detector import Detector
    from src.weapon_verification import WeaponGate
    detector = Detector('yolov8s-worldv2.pt')
    if not detector.is_loaded():
        raise RuntimeError('Detector unavailable')
    detector.model.overrides['imgsz'] = args.size
    specialist = None
    if args.specialist:
        from src.weapon_specialist import WeaponSpecialist
        specialist = WeaponSpecialist(args.specialist, args.sha256, detector.device)
    if args.checkpoint:
        # Third-party weights may contain pickle globals. Allow installed neural
        # network classes only; never execute checkpoint-supplied Python code.
        import importlib
        import torch
        from ultralytics import YOLO
        allowed = []
        for name in torch.serialization.get_unsafe_globals_in_checkpoint(args.checkpoint):
            module, attr = name.rsplit('.', 1)
            if module == 'builtins' and attr in {'set', 'slice'}:
                obj = getattr(importlib.import_module(module), attr)
            elif module.startswith(('torch.nn.modules.', 'ultralytics.nn.modules.', 'ultralytics.nn.tasks')):
                obj = getattr(importlib.import_module(module), attr)
                if not isinstance(obj, type) or not issubclass(obj, torch.nn.Module):
                    raise RuntimeError(f'Untrusted checkpoint global: {name}')
            else:
                raise RuntimeError(f'Untrusted checkpoint global: {name}')
            allowed.append(obj)
        with torch.serialization.safe_globals(allowed):
            checkpoint = torch.load(args.checkpoint, map_location='cpu', weights_only=True)
        network = checkpoint['ema'] if checkpoint.get('ema') is not None else checkpoint['model']
        candidate = YOLO('yolov8n.yaml')
        candidate.model, candidate.task = network.float().eval(), 'detect'
    else:
        candidate = None
    gate = WeaponGate()
    records = []
    next_sample = 0.0
    index = 0
    started = time.monotonic()
    while True:
        ok, frame = cap.read()
        if not ok:
            break
        seconds = index / fps
        index += 1
        if seconds + 1e-6 < next_sample:
            continue
        next_sample += 1 / 12
        if args.crop:
            x1, y1, x2, y2 = args.crop
            if not (0 <= x1 < x2 <= frame.shape[1] and 0 <= y1 < y2 <= frame.shape[0]):
                raise ValueError('Crop outside video frame')
            frame = frame[y1:y2, x1:x2]
        h, w = frame.shape[:2]
        resized = cv2.resize(frame, (args.size, max(1, int(h * args.size / w))))
        detections = detector.detect(resized)
        if detector.last_error:
            raise RuntimeError(f'Inference failed at {seconds:.3f}s: {detector.last_error}')
        if specialist:
            detections = [d for d in detections if d['object_type'] != 'weapon'] + specialist.detect(resized)
        for det in detections:
            det['box'] = [v * w / args.size for v in det['box']]
        evidence = []
        def check(image, det):
            proof = specialist.crosscheck(image, det, detector) if specialist else detector.crosscheck_weapon(image, det)
            evidence.append(proof)
            return proof
        verified = gate.filter(frame, detections, seconds, check)
        row = {'seconds': round(seconds, 3), 'weapons': [d for d in detections if d['object_type'] == 'weapon'],
               'lookalikes': [d for d in detections if d['object_type'] in {'hair dryer', 'game controller', 'toy gun'}],
               'crop_checks': evidence, 'verified': any(d.get('weapon_verified') for d in verified)}
        if candidate:
            result = candidate.predict(resized, imgsz=args.size, conf=.1, device=detector.device, verbose=False)[0]
            row['candidate'] = [{'label': result.names[int(b.cls[0])], 'confidence': round(float(b.conf[0]), 3),
                                 'box': [round(float(v) * w / args.size, 1) for v in b.xyxy[0]]} for b in result.boxes]
        records.append(row)
    cap.release()
    report = {'video': Path(args.video).name, 'duration_sec': count / fps, 'sampled_frames': len(records), 'size': args.size,
              'sample_fps': 12, 'checkpoint': Path(args.checkpoint).name if args.checkpoint else None,
              'specialist': Path(args.specialist).name if args.specialist else None,
              'elapsed_sec': round(time.monotonic() - started, 2), 'gate': gate.stats, 'records': records}
    if args.report:
        Path(args.report).write_text(json.dumps(report, indent=2), encoding='utf-8')
    print(json.dumps({k: v for k, v in report.items() if k != 'records'}))


if __name__ == '__main__':
    main()
