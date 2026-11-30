"""Native fire proposals must not weaken evidence requirements or leak crop coordinates."""
import threading
import ast
from pathlib import Path
from types import SimpleNamespace
import unittest
from unittest.mock import MagicMock
import numpy as np

from src.fire_specialist import FireSpecialist, add_fire_candidates, fire_windows
from src.fire_verification import FireGate


class FireSpecialistTests(unittest.TestCase):
    def test_windows_cover_native_frame_with_fixed_work(self):
        for h, w in [(1080, 1920), (281, 487), (2000, 400), (32, 32)]:
            windows = fire_windows(h, w)
            self.assertLessEqual(len(windows), 7)
            self.assertEqual(windows[0], (0, 0, w, h))
            coverage = np.zeros((h, w), dtype=bool)
            for x1, y1, x2, y2 in windows[1:]:
                self.assertTrue(0 <= x1 < x2 <= w and 0 <= y1 < y2 <= h)
                coverage[y1:y2, x1:x2] = True
            self.assertTrue(coverage.all())
        self.assertEqual(fire_windows(10, 20), [])

    def test_original_pixels_and_offsets_are_preserved(self):
        engine = object.__new__(FireSpecialist)
        engine.model, engine.lock = MagicMock(), threading.RLock()
        engine.device, engine.sha256 = 'cpu', 'test-model'
        box = SimpleNamespace(cls=[0], conf=[.8], xyxy=[[1, 2, 11, 12]])
        engine.model.predict.return_value = [MagicMock(names={0: 'fire'}, boxes=[box])]
        frame = np.arange(100*200*3, dtype=np.uint8).reshape(100, 200, 3)
        original = frame.copy()
        result = engine._predict(frame, [(50, 30, 150, 90)])[0]
        self.assertEqual(result['box'], [51, 32, 61, 42])
        self.assertTrue(np.array_equal(engine.model.predict.call_args.args[0][0], frame[30:90, 50:150]))
        self.assertTrue(np.array_equal(frame, original))
        self.assertNotIn('fire_verified', result)

    def test_deduplicates_tile_hits_and_bounds_verification_work(self):
        engine = object.__new__(FireSpecialist)
        engine._predict = MagicMock(return_value=[
            {'box': [x, 0, x+20, 20], 'confidence': score}
            for x, score in [(0, .9), (1, .8), (40, .7), (80, .6), (120, .5), (160, .4)]])
        result = engine.detect(np.zeros((100, 200, 3), dtype=np.uint8))
        self.assertEqual(len(result), 4)
        self.assertEqual(result[0]['confidence'], .9)

    def test_preserves_smoke_and_weapon_and_supports_disabled_model(self):
        data = [{'object_type': label} for label in ['fire', 'smoke', 'weapon', 'person']]
        general, specialist = MagicMock(last_error=None), MagicMock()
        specialist.detect.return_value = [{'object_type': 'fire', 'fire_specialist': 'model'}]
        self.assertIs(add_fire_candidates(None, data, None, general), data)
        result = add_fire_candidates(None, data, specialist, general)
        self.assertEqual([d['object_type'] for d in result], ['smoke', 'weapon', 'person', 'fire'])

    def test_general_error_cannot_skip_negative_checks(self):
        specialist = MagicMock()
        self.assertEqual(add_fire_candidates(None, [{'object_type': 'fire'}], specialist, MagicMock(last_error='failed')), [])
        specialist.detect.assert_not_called()

    def test_crop_cannot_bypass_negative_veto(self):
        engine = object.__new__(FireSpecialist)
        candidate = {'object_type': 'fire', 'source': 'yolo', 'confidence': .9, 'box': [40, 40, 60, 60]}
        engine._predict = MagicMock(return_value=[candidate])
        general = MagicMock(last_error=None)
        general.detect.return_value = [{**candidate, 'object_type': 'LED light', 'confidence': .85}]
        self.assertFalse(engine.crosscheck(np.zeros((100, 100, 3), dtype=np.uint8), candidate, general)['accepted'])
        general.detect.return_value = []
        self.assertTrue(engine.crosscheck(np.zeros((100, 100, 3), dtype=np.uint8), candidate, general)['accepted'])

    def test_inference_failure_visible_and_raises(self):
        engine = object.__new__(FireSpecialist)
        engine.model, engine.lock, engine.device = MagicMock(), threading.RLock(), 'cpu'
        engine.model.predict.side_effect = RuntimeError('GPU failed')
        with self.assertRaises(RuntimeError):
            engine._predict(np.zeros((50, 50, 3)), [(0, 0, 50, 50)])
        self.assertEqual(engine.last_error, 'FIRE_INFERENCE_FAILED')

    def test_weak_specialist_still_rejected_with_diagnostic_reason(self):
        candidate = {'object_type': 'fire', 'source': 'yolo', 'fire_specialist': 'model', 'confidence': .55, 'box': [20, 20, 80, 80]}
        gate, check = FireGate(), MagicMock()
        self.assertEqual(gate.filter(np.zeros((100, 100, 3), dtype=np.uint8), [candidate], 0, check), [])
        self.assertEqual(gate.stats['low_model_score'], 1)
        check.assert_not_called()

    def test_native_fire_pass_is_offloaded_before_verification(self):
        tree = ast.parse((Path(__file__).parents[1] / 'src' / 'main.py').read_text(encoding='utf8'))
        calls = [node for node in ast.walk(tree) if isinstance(node, ast.Call)]
        native_calls = [node for node in calls if isinstance(node.func, ast.Attribute)
                        and node.func.attr == 'run_in_executor' and len(node.args) >= 3
                        and isinstance(node.args[1], ast.Name) and node.args[1].id == 'add_fire_candidates']
        self.assertEqual(len(native_calls), 1)
        self.assertEqual(ast.unparse(native_calls[0].args[2]), 'frame')
        gates = [node for node in calls if isinstance(node.func, ast.Attribute)
                 and node.func.attr == 'run_in_executor' and len(node.args) >= 3
                 and ast.unparse(node.args[1]) == 'fire_gate.filter']
        self.assertEqual(len(gates), 1)
        self.assertLess(native_calls[0].lineno, gates[0].lineno)


if __name__ == '__main__':
    unittest.main()
