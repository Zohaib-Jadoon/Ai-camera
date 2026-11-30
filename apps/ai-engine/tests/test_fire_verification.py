import unittest
from unittest.mock import Mock, patch
import numpy as np
from src.fire_verification import FireGate, fire_crop_evidence
from src.fire_detector import FireDetector
from src.tracker import ObjectTracker


def candidate(**extra):
    return {'object_type': 'fire', 'source': 'yolo', 'confidence': .85, 'box': [20, 20, 90, 90], **extra}


def proof(*args):
    return {'accepted': True, 'roi_score': .85, 'negative_score': .2}


def frame(index=0):
    return np.full((200, 200, 3), 50+index*10, dtype=np.uint8)


class FireVerificationTests(unittest.TestCase):
    def test_color_heuristic_reproduction_is_not_an_alert_source(self):
        image = np.zeros((200, 200, 3), np.uint8)
        image[60:120, 70:110] = (80, 180, 255)
        legacy = FireDetector().detect(image)
        self.assertTrue(legacy)  # Original failure: ordinary orange rectangle reported as fire.
        gate = FireGate()
        check = Mock(side_effect=AssertionError('color must not reach the verifier'))
        for t in [0, .2, .4, .7]:
            self.assertEqual(gate.filter(image, legacy, t, check), [])
        check.assert_not_called()

    def test_detector_no_longer_calls_color_shortcut(self):
        with patch.dict('sys.modules', {'ultralytics': None}):
            from src.detector import Detector
        detector = Detector()
        detector._loaded, detector.model = True, object()
        detector._yolo_detect = Mock(return_value=[])
        detector.fire_detector = Mock()
        self.assertEqual(detector.detect(frame()), [])
        detector.fire_detector.detect.assert_not_called()

    def test_requires_model_crop_and_four_frames_over_600ms(self):
        gate = FireGate()
        for index, t in enumerate([0, .2, .4]):
            self.assertEqual(gate.filter(frame(index), [candidate()], t, proof), [])
        result = gate.filter(frame(3), [candidate()], .65, proof)
        self.assertTrue(result[0]['fire_verified'])
        self.assertEqual(result[0]['fire_verification']['frames'], 4)

    def test_static_scene_cannot_confirm_even_with_high_model_scores(self):
        gate = FireGate()
        for t in np.arange(0, 3, .2):
            self.assertEqual(gate.filter(frame(), [candidate(confidence=.99)], float(t), proof), [])

    def test_lighter_is_an_object_not_a_flame(self):
        lighter = candidate(object_type='lighter')
        self.assertEqual(FireGate().filter(frame(), [lighter], 0, proof), [lighter])
        self.assertFalse(fire_crop_evidence(candidate(), [lighter])['accepted'])
        self.assertEqual(FireGate().filter(frame(), [candidate(object_type='reflection', confidence=.2)], 0, proof), [])

    def test_nonfire_competitors_and_rejected_crops_veto(self):
        for label in ['red object', 'orange clothing', 'LED light', 'human skin', 'reflection']:
            negative = candidate(object_type=label, confidence=.80)
            self.assertEqual(FireGate().filter(frame(), [candidate(), negative], 0, proof), [negative])
            self.assertFalse(fire_crop_evidence(candidate(), [candidate(), negative])['accepted'])
        gate = FireGate()
        for t in [0, .2, .4, .7]:
            self.assertEqual(gate.filter(frame(), [candidate()], t, lambda *a: {'accepted': False}), [])

    def test_crop_requires_same_family_and_overlapping_model_evidence(self):
        self.assertTrue(fire_crop_evidence(candidate(), [candidate()])['accepted'])
        for det in [candidate(source='color'), candidate(object_type='smoke'), candidate(box=[110, 110, 150, 150]), candidate(confidence=.69)]:
            self.assertFalse(fire_crop_evidence(candidate(), [det])['accepted'])

    def test_stale_absent_duplicate_and_cross_camera_evidence_does_not_confirm(self):
        gate = FireGate()
        for index, t in enumerate([0, 0, 1, 2]):
            self.assertEqual(gate.filter(frame(index), [candidate(), candidate()], t, proof), [])
        gate.filter(frame(5), [], 2.2, proof)
        self.assertEqual(gate.filter(frame(6), [candidate()], 2.4, proof), [])
        self.assertEqual(FireGate().filter(frame(7), [candidate()], 2.6, proof), [])

    def test_verifier_errors_and_malformed_boxes_fail_closed(self):
        check = Mock(side_effect=RuntimeError('GPU failed'))
        gate = FireGate()
        for det in [candidate(), candidate(box=[0, 0, 2, 2]), candidate(confidence=float('nan'))]:
            self.assertEqual(gate.filter(frame(), [det], 0, check), [])
        self.assertEqual(gate.stats['verification_errors'], 1)

    def test_multiple_regions_bounded_work_and_tracker_metadata(self):
        gate, check = FireGate(), Mock(side_effect=proof)
        objects = [candidate(box=[i*40, 20, i*40+25, 90]) for i in range(5)]
        for index, t in enumerate([0, .2, .4, .7]):
            result = gate.filter(frame(index), objects, t, check)
        self.assertEqual(len(result), 4)
        self.assertEqual(check.call_count, 16)
        tracker = ObjectTracker()
        self.assertTrue(tracker.update([result[0]])[0]['fire_verified'])
        self.assertNotIn('fire_verified', tracker.update([objects[0]])[0])
