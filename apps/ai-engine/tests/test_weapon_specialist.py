"""Specialist integration boundaries without model downloads or camera access."""
import threading
import unittest
from unittest.mock import MagicMock
import numpy as np
from src.weapon_specialist import WeaponSpecialist, detect_candidates, load_restricted_model


class WeaponSpecialistTests(unittest.TestCase):
    def test_no_specialist_preserves_existing_pipeline(self):
        general = MagicMock()
        general.detect.return_value = [{'object_type': 'weapon'}]
        self.assertEqual(detect_candidates(general, None, None), general.detect.return_value)

    def test_specialist_replaces_only_weapon_proposals(self):
        general, specialist = MagicMock(), MagicMock()
        general.last_error = None
        general.detect.return_value = [{'object_type': label} for label in ('person', 'weapon', 'fire', 'hair dryer')]
        specialist.detect.return_value = [{'object_type': 'weapon', 'source': 'weapon_specialist'}]
        result = detect_candidates(general, specialist, None)
        self.assertEqual([d['object_type'] for d in result], ['person', 'fire', 'hair dryer', 'weapon'])
        self.assertEqual(result[-1]['source'], 'weapon_specialist')

    def test_general_model_failure_cannot_bypass_negative_checks(self):
        general, specialist = MagicMock(), MagicMock()
        general.last_error = 'INFERENCE_FAILED'
        self.assertEqual(detect_candidates(general, specialist, None), [])
        specialist.detect.assert_not_called()

    def test_hash_is_required_before_loading_checkpoint(self):
        with self.assertRaises(ValueError):
            load_restricted_model('absent.pt', '')

    def test_inference_failure_is_visible_and_not_a_successful_empty_result(self):
        specialist = object.__new__(WeaponSpecialist)
        specialist.lock, specialist.device = threading.RLock(), 'cpu'
        specialist.model = MagicMock()
        specialist.model.predict.side_effect = RuntimeError('GPU failed')
        with self.assertRaises(RuntimeError):
            specialist.detect(None)
        self.assertEqual(specialist.last_error, 'WEAPON_INFERENCE_FAILED')

    def check_scale_view(self, negative_score=0):
        specialist = object.__new__(WeaponSpecialist)
        candidate = {'object_type': 'weapon', 'raw_label': 'gun', 'box': [450, 300, 550, 400], 'confidence': .8}
        specialist.detect = MagicMock(side_effect=[[], [candidate]])
        general = MagicMock()
        general.last_error = None
        general.detect.return_value = ([] if not negative_score else [
            {'object_type': 'hair dryer', 'confidence': negative_score, 'box': [75, 75, 175, 175]}])
        frame = np.full((800, 1200, 3), 200, dtype=np.uint8)
        proof = specialist.crosscheck(frame, candidate, general)
        isolated = specialist.detect.call_args_list[1].args[0]
        self.assertEqual(isolated.shape, frame.shape)
        self.assertTrue(np.all(isolated[0:100] == 0))
        self.assertTrue(np.all(isolated[300:400, 450:550] == 200))
        self.assertTrue(np.all(frame == 200))  # original privacy-masked frame is never changed
        return proof

    def test_scale_preserving_view_can_confirm_without_changing_thresholds(self):
        self.assertTrue(self.check_scale_view()['accepted'])

    def test_scale_preserving_view_cannot_bypass_lookalike_veto(self):
        self.assertFalse(self.check_scale_view(.75)['accepted'])

    def test_crop_model_failure_rejects_even_when_specialist_is_confident(self):
        specialist = object.__new__(WeaponSpecialist)
        specialist.detect = MagicMock(return_value=[])
        general = MagicMock(last_error='INFERENCE_FAILED')
        result = specialist.crosscheck(np.ones((100, 100, 3)), {'box': [20, 20, 60, 60]}, general)
        self.assertFalse(result['accepted'])
