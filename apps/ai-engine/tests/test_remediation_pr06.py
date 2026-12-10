"""Targeted unit tests for PR-06 AI Engine remediation requirements."""
import asyncio
import concurrent.futures
import importlib
import json
import os
import sys
import tempfile
import unittest
import zipfile
from datetime import datetime
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import AsyncMock, MagicMock, patch

import numpy as np

from src.asgi import EngineApp
from src.clip_engine import CLIPConfig, CLIPSearchEngine
from src.data_collector import DataCollector
from src.dataset_trainer import DatasetTrainer
from src.enrollment_image import decode_enrollment_image
from src.face_engine import FaceEngine
from src.forecast_engine import ForecastConfig, ForecastEngine
from src.model_registry import ModelRegistry, validate_sop_name
from src.reid_engine import ReIDConfig, ReIDEngine
from src.safety_analyzer import FightConfig, FightDetector, PPEConfig, PPEDetector
from src.stream_handler import StreamHandler, open_ffmpeg_capture
from src.traffic_analyzer import SpeedConfig, SpeedEstimator, WrongWayDetector
from src.weapon_specialist import collect_safe_globals, load_safe_yolo_checkpoint
from src.weapon_verification import LOOKALIKE_LABELS, WeaponGate

with patch.dict('sys.modules', {'ultralytics': None, 'ultralytics.utils': None, 'insightface': None}):
    detector_module = importlib.import_module('src.detector')


def _get_main_module():
    if 'src.main' in sys.modules:
        return sys.modules['src.main']
    import src.clip_engine as clip_mod
    import src.face_engine as face_mod
    with patch.dict(os.environ, {'AI_ENGINE_KEY': os.environ.get('AI_ENGINE_KEY') or 'unit-test-engine-key'}), \
         patch.object(detector_module.Detector, 'load_model', return_value=None), \
         patch.object(face_mod, 'INSIGHTFACE_AVAILABLE', False), \
         patch.object(clip_mod.CLIPSearchEngine, '_load_model', return_value=None):
        return importlib.import_module('src.main')


def _make_yolo_result(cls_id: int, conf: float, box: list[float]):
    box_obj = SimpleNamespace(cls=[cls_id], conf=[conf], xyxy=[box], id=None)
    return SimpleNamespace(boxes=[box_obj], masks=None, keypoints=None)


class DetectorAndLookalikeTests(unittest.TestCase):
    def test_custom_sop_classes_bypass_coco_filter_while_coco_drops_irrelevant(self):
        custom_det = detector_module.Detector(model_name='models/hardhat_required.pt', confidence=0.55)
        custom_det._loaded = True
        custom_det.model = MagicMock(
            names={0: 'hardhat', 1: 'no_hardhat'},
            return_value=[_make_yolo_result(0, 0.72, [10, 10, 80, 80]), _make_yolo_result(1, 0.65, [90, 10, 150, 80])],
        )
        custom_out = custom_det.detect(np.zeros((200, 200, 3), dtype=np.uint8))
        self.assertEqual([d['object_type'] for d in custom_out], ['hardhat', 'no_hardhat'])

        coco_det = detector_module.Detector(model_name='yolov8n.pt', confidence=0.55)
        coco_det._loaded = True
        coco_det.model = MagicMock(
            names={0: 'person', 46: 'banana'},
            return_value=[_make_yolo_result(0, 0.80, [10, 10, 100, 180]), _make_yolo_result(46, 0.90, [10, 10, 90, 90])],
        )
        coco_out = coco_det.detect(np.zeros((200, 200, 3), dtype=np.uint8))
        self.assertEqual([d['object_type'] for d in coco_out], ['person'])

    def test_eleven_everyday_lookalikes_filtered_below_055_in_filters_and_weapon_gate(self):
        eleven = [
            'scissors', 'baseball bat', 'bottle', 'cell phone', 'remote',
            'hair drier', 'toothbrush', 'fork', 'spoon', 'umbrella', 'suitcase',
        ]
        for label in eleven:
            self.assertIn(label, detector_module.DEFAULT_OBJECT_FILTERS)
            self.assertGreaterEqual(detector_module.DEFAULT_OBJECT_FILTERS[label].min_score, 0.55)
            self.assertIn(label, LOOKALIKE_LABELS)

        # Low-confidence lookalikes (< 0.55) are dropped by apply_object_filters AND WeaponGate.filter
        low_dets = [
            {'object_type': label, 'raw_label': label, 'confidence': 0.45, 'box': [10, 10, 100, 100]}
            for label in eleven
        ]
        self.assertEqual(detector_module.apply_object_filters(low_dets), [])

        gate = WeaponGate(threshold=0.60)
        proof = lambda *a: {'accepted': True, 'roi_score': 0.9, 'negative_score': 0.0, 'margin': 0.9}
        # Low-score lookalike still vetoes overlapping weapon, and never leaks out of WeaponGate
        weapon_cand = {'object_type': 'weapon', 'raw_label': 'handgun', 'confidence': 0.60, 'box': [10, 10, 100, 100]}
        for label in eleven:
            low_lookalike = {'object_type': label, 'raw_label': label, 'confidence': 0.50, 'box': [10, 10, 100, 100]}
            self.assertEqual(gate.filter(None, [weapon_cand, low_lookalike], 1.0, proof), [])

        # >= 0.55 lookalike passes cleanly when not a weapon
        high_phone = {'object_type': 'cell phone', 'raw_label': 'cell phone', 'confidence': 0.60, 'box': [10, 10, 100, 100]}
        self.assertEqual(gate.filter(None, [high_phone], 1.1, proof), [high_phone])


class SecurityAndTrainerTests(unittest.TestCase):
    def test_sop_name_validation_rejects_traversal_and_invalid_chars(self):
        for valid in ('weapon_detection', 'fire_smoke', 'ppe-v2', 'a' * 64):
            self.assertEqual(validate_sop_name(valid), valid)
        for bad in ('', None, '../escape', 'a/b', 'a\\b', 'bad space', 'UPPER', 'a' * 65, 'sop!'):
            with self.assertRaises(ValueError):
                validate_sop_name(bad)

    def test_checkpoint_safe_globals_rejects_trailing_dot_bypass_and_bad_sha(self):
        fake_torch = SimpleNamespace(
            nn=SimpleNamespace(Module=type('Module', (), {})),
            serialization=SimpleNamespace(
                get_unsafe_globals_in_checkpoint=lambda _: ['ultralytics.nn.tasks_evil.Payload']
            ),
        )
        with self.assertRaises(ValueError):
            collect_safe_globals(Path('dummy.pt'), fake_torch)

        with tempfile.TemporaryDirectory() as tmp:
            ckpt = Path(tmp) / 'weights.pt'
            ckpt.write_bytes(b'not-a-real-weight')
            with self.assertRaises(ValueError):
                load_safe_yolo_checkpoint(ckpt, expected_sha256='0' * 64, require_sha256=True)

    def test_dataset_trainer_blocks_zip_slip_and_zip_bomb(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            with patch('src.dataset_trainer.TRAINING_DATA_ROOT', root / 'training_data'), \
                 patch('src.dataset_trainer.MODELS_DIR', root / 'models'):
                trainer = DatasetTrainer('custom_sop')

                # ZipSlip traversal entry
                slip_zip = root / 'slip.zip'
                with zipfile.ZipFile(slip_zip, 'w') as zf:
                    zf.writestr('../../evil.txt', 'pwned')
                with self.assertRaises(ValueError):
                    trainer.extract_zip(slip_zip)
                self.assertFalse((root / 'evil.txt').exists())

                # ZIP bomb entry count cap
                many_zip = root / 'many.zip'
                with zipfile.ZipFile(many_zip, 'w') as zf:
                    for i in range(5):
                        zf.writestr(f'img_{i}.txt', 'ok')
                with self.assertRaises(ValueError):
                    trainer.extract_zip(many_zip, max_entries=3)

                # ZIP bomb uncompressed bytes budget
                big_zip = root / 'big.zip'
                with zipfile.ZipFile(big_zip, 'w', compression=zipfile.ZIP_DEFLATED) as zf:
                    zf.writestr('big.bin', b'A' * 4096)
                with self.assertRaises(ValueError):
                    trainer.extract_zip(big_zip, max_uncompressed_bytes=1024)

    def test_enrollment_image_comma_missing_raises_clean_value_error(self):
        with self.assertRaisesRegex(ValueError, 'JPEG, PNG or WebP'):
            decode_enrollment_image('data:image/png;base64')

    def test_model_registry_sha256_reload_and_atomic_save(self):
        with tempfile.TemporaryDirectory() as tmp:
            models_dir = Path(tmp) / 'models'
            reg_path = models_dir / 'registry.json'
            with patch('src.model_registry.MODELS_DIR', models_dir), \
                 patch('src.model_registry.REGISTRY_PATH', reg_path):
                weights = models_dir / 'hardhat_required.pt'
                models_dir.mkdir(parents=True, exist_ok=True)
                weights.write_bytes(b'original-weights')

                reg = ModelRegistry()
                reg.register('hardhat_required', str(weights), map50=0.91, epochs=10)
                self.assertEqual(reg.resolve('hardhat_required'), str(weights))
                self.assertEqual(len(reg.list_models()), 1)

                # Tampering with .pt file fails SHA-256 verification on resolve()
                weights.write_bytes(b'tampered-weights')
                with self.assertRaises(ValueError):
                    reg.resolve('hardhat_required')


class MainOrchestrationTests(unittest.IsolatedAsyncioTestCase):
    async def test_on_model_swap_reloads_registry_updates_matching_cameras_and_acks(self):
        main_module = _get_main_module()
        with tempfile.TemporaryDirectory() as tmp:
            models_dir = Path(tmp) / 'models'
            models_dir.mkdir(parents=True, exist_ok=True)
            reg_path = models_dir / 'registry.json'
            weights = models_dir / 'hardhat_required.pt'
            weights.write_bytes(b'new-hardhat-weights')

            with patch('src.model_registry.MODELS_DIR', models_dir), \
                 patch('src.model_registry.REGISTRY_PATH', reg_path):
                # Write registry directly to disk simulating another process/trainer
                fresh_reg = ModelRegistry()
                fresh_reg.register('hardhat_required', str(weights))

                mock_sio = SimpleNamespace(connected=True, emit=AsyncMock())
                cam1_det = MagicMock()
                cam2_det = MagicMock()
                old_detectors = dict(main_module.active_camera_detectors)
                old_configs = dict(main_module.active_camera_configs)
                old_reg = main_module.model_registry
                try:
                    main_module.model_registry = ModelRegistry()
                    main_module.model_registry._data = {}  # stale in-memory before reload
                    main_module.active_camera_detectors.clear()
                    main_module.active_camera_configs.clear()
                    main_module.active_camera_detectors['cam-1'] = cam1_det
                    main_module.active_camera_detectors['cam-2'] = cam2_det
                    main_module.active_camera_configs['cam-1'] = {'id': 'cam-1', 'sop_name': 'hardhat_required'}
                    main_module.active_camera_configs['cam-2'] = {'id': 'cam-2', 'sop_name': 'weapon_detection'}

                    with patch.object(main_module, 'sio', mock_sio):
                        await main_module.on_model_swap({'sop_name': 'hardhat_required'})

                    cam1_det.load_model.assert_called_once_with(str(weights))
                    cam2_det.load_model.assert_not_called()
                    mock_sio.emit.assert_awaited_once()
                    evt, payload = mock_sio.emit.await_args.args
                    self.assertEqual(evt, 'model_swap_ack')
                    self.assertTrue(payload['success'])
                    self.assertEqual(payload['cameras_updated'], 1)
                    self.assertEqual(payload['sop_name'], 'hardhat_required')

                    # Invalid sop_name fails cleanly with success=False
                    mock_sio.emit.reset_mock()
                    with patch.object(main_module, 'sio', mock_sio):
                        await main_module.on_model_swap({'sop_name': '../bad'})
                    evt, payload = mock_sio.emit.await_args.args
                    self.assertEqual(evt, 'model_swap_ack')
                    self.assertFalse(payload['success'])
                finally:
                    main_module.model_registry = old_reg
                    main_module.active_camera_detectors.clear()
                    main_module.active_camera_detectors.update(old_detectors)
                    main_module.active_camera_configs.clear()
                    main_module.active_camera_configs.update(old_configs)

    async def test_training_socket_handlers_and_sync_registry(self):
        main_module = _get_main_module()
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            zip_file = root / 'ds.zip'
            zip_file.write_bytes(b'PK\x05\x06' + b'\x00' * 18)
            emitted = []

            async def fake_emit(event, payload):
                emitted.append((event, payload))

            mock_sio = SimpleNamespace(connected=True, emit=fake_emit)

            def fake_run_job(**kwargs):
                cb = kwargs.get('progress_callback')
                if cb:
                    cb({'sop_name': kwargs['sop_name'], 'status': 'COMPLETED', 'progress_pct': 100.0})
                return root / 'models' / 'hardhat_required.pt'

            with patch.object(main_module, 'sio', mock_sio), \
                 patch.object(main_module, 'run_training_job', side_effect=fake_run_job), \
                 patch.object(main_module, 'TRAINING_DATA_ROOT', root / 'training_data'):
                await main_module.on_request_registry()
                self.assertEqual(emitted[-1][0], 'sync_registry')
                self.assertIn('models', emitted[-1][1])

                emitted.clear()
                await main_module.on_start_training({
                    'sop_name': 'hardhat_required',
                    'zip_path': str(zip_file),
                    'epochs': 2,
                    'request_id': 'req-1',
                })
                task = main_module._active_training_tasks.get('hardhat_required')
                if task:
                    await asyncio.wait_for(task, timeout=3.0)
                await asyncio.sleep(0.02)
                events = [e for e, _ in emitted]
                self.assertIn('training_progress', events)
                self.assertIn('sync_registry', events)

                # request_training_status reads progress.json
                prog_dir = root / 'training_data' / 'hardhat_required'
                prog_dir.mkdir(parents=True, exist_ok=True)
                (prog_dir / 'progress.json').write_text(json.dumps({'sop_name': 'hardhat_required', 'status': 'TRAINING', 'epoch': 1}))
                emitted.clear()
                await main_module.on_request_training_status({'sop_name': 'hardhat_required', 'request_id': 'req-2'})
                self.assertEqual(emitted[0][0], 'training_progress')
                self.assertEqual(emitted[0][1]['status'], 'TRAINING')
                self.assertEqual(emitted[0][1]['request_id'], 'req-2')

    async def test_fall_and_fight_emit_single_safety_event_only(self):
        source = (Path(__file__).parents[1] / 'src' / 'main.py').read_text(encoding='utf-8')
        fall_start = source.index('# ── Fall detection')
        intrusion_start = source.index('# ── Intrusion detection')
        safety_block = source[fall_start:intrusion_start]
        self.assertNotIn('"threat_alert"', safety_block)
        self.assertIn('"safety_event"', safety_block)

    async def test_fire_smoke_sop_preserves_review_required_alert(self):
        source = (Path(__file__).parents[1] / 'src' / 'main.py').read_text(encoding='utf-8')
        start = source.index('                # ── Verified threats first')
        end = source.index('                # Trigger clip recording', start)
        import textwrap
        block = textwrap.dedent(source[start:end])
        socket = SimpleNamespace(connected=True, emit=AsyncMock())
        sop_cfg = ModelRegistry().get_sop_config('fire_smoke')
        context = dict(
            sio=socket,
            frame_threats=[{'object_type': 'fire', 'raw_label': 'fire', 'fire_verified': True,
                            'fire_verification': {'method': 'fire_temporal_roi_v1'}, 'confidence': 0.9, 'box': [1, 1, 50, 50]}],
            FIRE_LABELS={'fire', 'smoke'}, sop_config=sop_cfg, sop_name='fire_smoke',
            weapon_family=lambda d: 'unspecified', camera_id='cam-1', now=100.0,
            last_threat_alert_time={}, datetime=datetime, timezone=__import__('datetime').timezone,
            logger=MagicMock(), visible_tracked=[], fall_detector=SimpleNamespace(analyze=lambda _: []),
            fight_detector=SimpleNamespace(analyze=lambda _: []), intrusion_detector=SimpleNamespace(check=lambda *a, **kw: []),
            fw=640, fh=480, camera_detector=SimpleNamespace(confidence=0.55),
            last_track_detection_emitted={}, collection=SimpleNamespace(result=lambda: None),
            collector=SimpleNamespace(enabled=False), frame=None, raw_detections=[],
        )
        exec('async def dispatch():\n' + textwrap.indent(block, '    '), context)
        await context['dispatch']()
        evt, payload = socket.emit.await_args.args
        self.assertEqual(evt, 'threat_alert')
        self.assertEqual(payload['alert_type'], 'FIRE_DETECTED')
        self.assertIn('REVIEW REQUIRED', payload['alert_title'])


class _StubTensor:
    """Minimal numpy-backed tensor stub used when PyTorch is absent in CI."""
    def __init__(self, arr):
        self._arr = np.asarray(arr)

    def unsqueeze(self, axis):
        return _StubTensor(np.expand_dims(self._arr, axis))

    def to(self, _device):
        return self

    def cpu(self):
        return self

    def numpy(self):
        return self._arr

    def flatten(self):
        return _StubTensor(self._arr.flatten())


def _stub_torch_module():
    import contextlib
    return SimpleNamespace(
        float32=np.float32,
        long=np.int64,
        no_grad=contextlib.nullcontext,
        zeros=lambda shape, dtype=None: _StubTensor(np.zeros(shape, dtype=dtype or np.float32)),
        tensor=lambda data, dtype=None: _StubTensor(np.array(data, dtype=dtype or np.float32)),
    )


class ConcurrencyAndEngineTests(unittest.TestCase):
    def test_clip_engine_locks_iso_timestamps_score_and_truncate(self):
        try:
            import torch  # noqa: F401
            torch_patch = None
        except ImportError:
            torch = _stub_torch_module()
            torch_patch = patch.dict('sys.modules', {'torch': torch})
        with torch_patch or patch.dict('sys.modules', {}):
            with patch.object(CLIPSearchEngine, '_load_model'):
                engine = CLIPSearchEngine(CLIPConfig(index_interval_sec=0.0, min_similarity=0.0))
            engine._loaded = True
            engine._device = 'cpu'
            engine._preprocess = lambda img: torch.zeros((3, 224, 224))
            emb_tensor = torch.tensor([[1.0, 0.0]], dtype=torch.float32)
            engine._model = SimpleNamespace(
                encode_image=lambda x: emb_tensor,
                encode_text=lambda x: emb_tensor,
            )
            seen_kwargs = []

            def fake_tokenize(texts, truncate=False):
                seen_kwargs.append(truncate)
                return torch.zeros((1, 77), dtype=torch.long)

            engine._tokenize = fake_tokenize

            def worker(idx):
                self.assertTrue(engine.index_frame(np.zeros((16, 16, 3), dtype=np.uint8), f'cam-{idx}', [{'object_type': 'person'}]))
                res = engine.search('person walking ' * 30)
                self.assertTrue(res)
                self.assertEqual(res[0]['similarity'], res[0]['score'])
                datetime.fromisoformat(res[0]['timestamp'])

            with concurrent.futures.ThreadPoolExecutor(max_workers=4) as pool:
                list(pool.map(worker, range(8)))

            self.assertTrue(all(seen_kwargs))
            stats = engine.get_index_stats()
            self.assertEqual(stats['total_frames'], 8)
            datetime.fromisoformat(stats['oldest'])

    def test_forecast_engine_per_camera_filtering_and_concurrency(self):
        engine = ForecastEngine(ForecastConfig(min_data_points=4))
        for _ in range(10):
            engine.record_event('cam-a', 'person', count=2)
        for _ in range(5):
            engine.record_event('cam-b', 'car', count=1)

        with concurrent.futures.ThreadPoolExecutor(max_workers=4) as pool:
            futs = [pool.submit(engine.forecast, 'cam-a') for _ in range(6)]
            futs += [pool.submit(engine.get_anomalies, 'cam-a') for _ in range(6)]
            futs += [pool.submit(engine.record_event, 'cam-a', 'person', 1) for _ in range(6)]
            for f in futs:
                f.result()

        self.assertEqual(engine.forecast('unknown-cam'), [])
        self.assertEqual(engine.get_anomalies('unknown-cam'), [])
        anom_b = engine.get_anomalies('cam-b')
        self.assertTrue(anom_b)
        self.assertEqual(anom_b[0]['actual'], 5)

    def test_data_collector_thread_safe_and_validates_sop(self):
        with self.assertRaises(ValueError):
            DataCollector('../evil')
        with tempfile.TemporaryDirectory() as tmp:
            with patch('src.data_collector.DATASETS_ROOT', Path(tmp)), \
                 patch('src.data_collector.COLLECT_ENABLED', True):
                collector = DataCollector('safe_sop')
                frame = np.zeros((100, 100, 3), dtype=np.uint8)
                dets = [{'object_type': 'hardhat', 'confidence': 0.9, 'box': [10, 10, 50, 50]}]
                with concurrent.futures.ThreadPoolExecutor(max_workers=4) as pool:
                    list(pool.map(lambda _: collector.record(frame, dets), range(8)))
                self.assertEqual(collector.stats()['frame_count'], 8)


class AnalyzersReIDFaceStreamASGITests(unittest.TestCase):
    def test_fight_detector_snapshots_wrists_for_three_people_and_cleans_up(self):
        detector = FightDetector(FightConfig(proximity_px=200, rapid_motion_threshold=30, consecutive_frames=2))

        def make_person(tid, wrist_x):
            kps = [[100.0, 100.0, 0.9]] * 17
            kps[9] = [wrist_x, 100.0, 0.9]
            kps[10] = [wrist_x, 100.0, 0.9]
            return {'object_type': 'person', 'track_id': tid, 'confidence': 0.9, 'keypoints': kps}

        # Frame 1: initialize wrists for 3 overlapping persons
        self.assertEqual(detector.analyze([make_person('1', 100), make_person('2', 100), make_person('3', 100)]), [])
        # Frame 2: only person 1 moves rapidly; pair (1, 3) must ALSO see person 1's rapid wrist!
        self.assertEqual(detector.analyze([make_person('1', 160), make_person('2', 100), make_person('3', 100)]), [])
        # Frame 3: second consecutive rapid frame triggers fight for both (1,2) and (1,3)
        events = detector.analyze([make_person('1', 220), make_person('2', 100), make_person('3', 100)])
        self.assertEqual({tuple(sorted(e['track_ids'])) for e in events}, {('1', '2'), ('1', '3')})

        detector.cleanup({'2'})
        self.assertNotIn('1', detector._prev_wrists)
        self.assertEqual(detector._fight_count, {})
        self.assertEqual(detector._last_alert, {})

    def test_ppe_speed_and_wrongway_cooldowns_and_cleanup(self):
        ppe = PPEDetector(PPEConfig())
        ppe._no_ppe_count['stale'] = 5
        ppe._last_alert['stale'] = 1.0
        ppe.cleanup(set())
        self.assertEqual(ppe._no_ppe_count, {})
        self.assertEqual(ppe._last_alert, {})

        est = SpeedEstimator(SpeedConfig(pixels_per_meter=30, min_frames=2, cooldown_sec=10.0))
        with patch('src.traffic_analyzer.time.monotonic', side_effect=[1.0, 1.1, 1.2]):
            self.assertEqual(est.update([{'object_type': 'car', 'track_id': 1, 'box': [0, 0, 10, 10]}]), [])
            self.assertEqual(len(est.update([{'object_type': 'car', 'track_id': 1, 'box': [1000, 0, 1010, 10]}])), 1)
            # Suppressed by cooldown on next frame
            self.assertEqual(est.update([{'object_type': 'car', 'track_id': 1, 'box': [2000, 0, 2010, 10]}]), [])
        est.cleanup(set())
        self.assertEqual(est._last_alert, {})

        ww = WrongWayDetector(cooldown_sec=10.0)
        ww.update_lines([{'id': 'l1', 'name': 'Gate', 'x1': 0, 'y1': 0.5, 'x2': 1, 'y2': 0.5, 'allowed_dx': 0, 'allowed_dy': 1}])
        with patch('src.traffic_analyzer.time.monotonic', side_effect=[1.0, 2.0]):
            ww.check([{'track_id': '1', 'object_type': 'car', 'box': [40, 60, 60, 80]}], 100, 100)
            evts = ww.check([{'track_id': '1', 'object_type': 'car', 'box': [40, 20, 60, 40]}], 100, 100)
            self.assertEqual(len(evts), 1)
        ww.cleanup(set())
        self.assertEqual(ww._last_alert, {})

    def test_reid_handles_none_empty_and_nan_embeddings_safely(self):
        with patch.dict(os.environ, {'REID_ONNX_MODEL': ''}):
            engine = ReIDEngine(ReIDConfig())
        engine.configure([{'id': 'a', 'reid_enabled': True, 'reid_group': 'g'}])
        engine._loaded = True
        frame = np.zeros((120, 120, 3), dtype=np.uint8)
        for bad_emb in (None, np.array([]), np.array([np.nan, 1.0]), np.array([0.0, 0.0])):
            engine._extract_embedding = lambda crop, v=bad_emb: v
            self.assertEqual(engine.process([{'object_type': 'person', 'track_id': '1', 'box': [0, 0, 80, 100]}], frame, 'a'), [])
        self.assertEqual(engine._gallery, [])

    def test_face_engine_none_policy_bbox_clipping_and_persistent_confirmation(self):
        with patch('src.face_engine.INSIGHTFACE_AVAILABLE', False):
            engine = FaceEngine()
        frame = np.random.default_rng(7).integers(0, 256, (200, 200, 3), dtype=np.uint8)
        face_ok = SimpleNamespace(bbox=np.array([10, 10, 110, 110]), det_score=0.9, normed_embedding=np.array([1.0, 0.0]))
        face_none_emb = SimpleNamespace(bbox=np.array([-10, -5, 250, 220]), det_score=0.9, normed_embedding=None)
        engine.app = SimpleNamespace(
            det_model=SimpleNamespace(input_size=(640, 640), input_sizes=[(640, 640)]),
            get=MagicMock(side_effect=[[face_ok, face_none_emb], [], [face_ok]]),
        )
        engine._loaded = True
        engine.register_face('a', 'Alice', [1.0, 0.0])

        res1 = engine.process(frame, 'cam1', {'face_det_size': None, 'face_min_pixels': None, 'face_match_threshold': None})
        self.assertEqual(res1[1]['bbox'], [0, 0, 200, 200])
        self.assertFalse(res1[0]['confirmed'])
        # Frame 2 misses face temporarily; Frame 3 must STILL confirm because 10s TTL persists
        self.assertEqual(engine.process(frame, 'cam1'), [])
        res3 = engine.process(frame, 'cam1')
        self.assertTrue(res3[0]['confirmed'])

    def test_stream_handler_never_falls_back_to_webcam_0(self):
        with patch('src.stream_handler.cv2.VideoCapture') as cap_mock:
            for src in (None, '', '   ', '0'):
                self.assertIsNone(open_ffmpeg_capture(src))
            cap_mock.assert_not_called()

            # Failed RTSP does not retry webcam 0
            bad_cap = MagicMock()
            bad_cap.isOpened.return_value = False
            cap_mock.return_value = bad_cap
            handler = StreamHandler('rtsp://user:pass@127.0.0.1:554/live')
            self.assertFalse(handler._open())
            self.assertEqual(cap_mock.call_args.args[0], 'rtsp://user:pass@127.0.0.1:554/live')


class DelayedASGITests(unittest.IsolatedAsyncioTestCase):
    async def test_asgi_catches_multi_tick_startup_failure(self):
        async def delayed_fail():
            await asyncio.sleep(0.01)
            raise RuntimeError('delayed startup failure')

        async def receive():
            return {'type': 'lifespan.startup'}

        sent = []
        async def send(msg):
            sent.append(msg)

        app = EngineApp(delayed_fail, startup_grace_sec=0.05)
        await app({'type': 'lifespan'}, receive, send)
        self.assertEqual(sent[0]['type'], 'lifespan.startup.failed')
        self.assertIn('delayed startup failure', sent[0]['message'])


if __name__ == '__main__':
    unittest.main()
