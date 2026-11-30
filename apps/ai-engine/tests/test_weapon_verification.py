import unittest
from unittest.mock import Mock, patch
from src.weapon_verification import WeaponGate, crop_evidence, family
from src.tracker import ObjectTracker


def weapon(box=None, score=.8, label='handgun'):
    return {'object_type': 'weapon', 'raw_label': label, 'confidence': score, 'box': box or [20, 20, 90, 90]}


def proof(*args):
    return {'accepted': True, 'roi_score': .85, 'negative_score': .2, 'margin': .65}


class WeaponVerificationTests(unittest.TestCase):
    def setUp(self):
        self.gate = WeaponGate(threshold=.6)

    def test_requires_three_distinct_frames_and_minimum_duration(self):
        self.assertEqual(self.gate.filter(None, [weapon()], 0, proof), [])
        self.assertEqual(self.gate.filter(None, [weapon()], .1, proof), [])
        result = self.gate.filter(None, [weapon()], .3, proof)
        self.assertTrue(result[0]['weapon_verified'])
        self.assertEqual(result[0]['verification']['frames'], 3)

    def test_high_confidence_does_not_skip_verification(self):
        check = Mock(return_value={'accepted': False})
        for t in [0, .2, .4]:
            self.assertEqual(self.gate.filter(None, [weapon(score=.99)], t, check), [])
        self.assertEqual(check.call_count, 3)

    def test_low_confidence_and_tiny_boxes_never_trigger(self):
        check = Mock(side_effect=AssertionError('should not run'))
        for det in [weapon(score=.15), weapon(score=float('nan')), weapon(box=[0, 0, 2, 20])]:
            self.assertEqual(self.gate.filter(None, [det], 0, check), [])
        check.assert_not_called()

    def test_phone_conflict_vetoes_weapon(self):
        phone = {**weapon(score=.79), 'object_type': 'cell phone'}
        for t in [0, .2, .4]:
            self.assertEqual(self.gate.filter(None, [weapon(), phone], t, proof), [phone])

    def test_failure_and_empty_frame_reset_streak(self):
        self.gate.filter(None, [weapon()], 0, proof)
        self.gate.filter(None, [weapon()], .2, proof)
        self.gate.filter(None, [], .3, proof)
        self.assertEqual(self.gate.filter(None, [weapon()], .4, proof), [])
        fail = Mock(side_effect=RuntimeError('GPU unavailable'))
        self.assertEqual(self.gate.filter(None, [weapon()], .6, fail), [])
        self.assertEqual(self.gate.stats['verification_errors'], 1)

    def test_objects_cameras_and_families_cannot_share_evidence(self):
        self.gate.filter(None, [weapon()], 0, proof)
        self.gate.filter(None, [weapon()], .2, proof)
        self.assertEqual(self.gate.filter(None, [weapon(box=[200, 200, 290, 290])], .4, proof), [])
        self.assertEqual(WeaponGate().filter(None, [weapon()], .4, proof), [])
        self.assertEqual(self.gate.filter(None, [weapon(label='knife')], .6, proof), [])

    def test_duplicate_boxes_in_one_frame_are_not_multiple_votes(self):
        for t in [0, .2]:
            self.assertEqual(self.gate.filter(None, [weapon(), weapon(), weapon()], t, proof), [])

    def test_multiple_distinct_weapons_are_supported(self):
        objects = [weapon(), weapon(box=[200, 200, 290, 290])]
        for t in [0, .2]: self.gate.filter(None, objects, t, proof)
        self.assertEqual(len(self.gate.filter(None, objects, .4, proof)), 2)

    def test_old_and_repeated_frame_timestamps_do_not_confirm(self):
        for t in [0, 0, 1, 2]:
            self.assertEqual(self.gate.filter(None, [weapon()], t, proof), [])

    def test_roi_must_agree_and_beat_lookalikes(self):
        candidate = weapon()
        self.assertTrue(crop_evidence(candidate, [weapon()])['accepted'])
        self.assertFalse(crop_evidence(candidate, [weapon(), {**weapon(score=.75), 'object_type': 'remote control'}])['accepted'])
        self.assertFalse(crop_evidence(candidate, [weapon(label='knife')])['accepted'])
        self.assertFalse(crop_evidence(candidate, [weapon(box=[200, 200, 290, 290])])['accepted'])
        self.assertFalse(crop_evidence(candidate, [])['accepted'])

    def test_tools_are_not_promoted_to_weapons(self):
        with patch.dict('sys.modules', {'ultralytics': None}):
            from src.detector import WEAPON_CLASSES, WORLD_PROMPT_CLASSES
        for label in ['scissors', 'baseball bat', 'axe', 'toy gun', 'remote control']:
            self.assertNotIn(label, WEAPON_CLASSES)
        self.assertIn('remote control', WORLD_PROMPT_CLASSES)
        self.assertIn('power drill', WORLD_PROMPT_CLASSES)

    def test_tracker_preserves_proof_only_for_fresh_matches(self):
        tracker = ObjectTracker()
        result = tracker.update([{**weapon(), 'weapon_verified': True, 'verification': {'method': 'temporal_roi_v1'}}])
        self.assertTrue(result[0]['weapon_verified'])
        self.assertEqual(tracker.update([]), [])
        self.assertNotIn('weapon_verified', tracker.update([weapon()])[0])

    def test_crop_work_is_bounded(self):
        check = Mock(side_effect=proof)
        objects = [weapon(box=[i*100, 0, i*100+70, 70]) for i in range(10)]
        self.gate.filter(None, objects, 0, check)
        self.assertEqual(check.call_count, 4)

    def test_unsafe_thresholds_rejected(self):
        for value in [.15, float('nan'), 1.1]:
            with self.assertRaises(ValueError): WeaponGate(threshold=value)
