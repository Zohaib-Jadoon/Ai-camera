"""Room occupants must not generate uncalibrated road-speed violations."""
import unittest
from unittest.mock import patch
from src.traffic_analyzer import SpeedEstimator, SpeedConfig


class SpeedSafetyTests(unittest.TestCase):
    def test_uncalibrated_cameras_never_report_physical_speed(self):
        for calibration in (None, 0, -1, float('nan'), float('inf')):
            estimator = SpeedEstimator(SpeedConfig(pixels_per_meter=calibration, min_frames=2))
            for x in (0, 1000):
                det = {'object_type': 'car', 'track_id': 1, 'box': [x, 0, x+10, 10]}
                self.assertEqual(estimator.update([det]), [])
                self.assertNotIn('speed_kmh', det)

    def test_people_hands_and_weapons_never_generate_traffic_speed_alerts(self):
        for label in ('person', 'hand', 'weapon', 'hair dryer'):
            estimator = SpeedEstimator(SpeedConfig(pixels_per_meter=30, min_frames=2))
            with patch('src.traffic_analyzer.time.monotonic', side_effect=[1, 1.1]):
                for x in (0, 1000):
                    self.assertEqual(estimator.update([{'object_type': label, 'track_id': 1, 'box': [x, 0, x+10, 10]}]), [])

    def test_explicitly_calibrated_vehicle_speed_still_works(self):
        estimator = SpeedEstimator(SpeedConfig(pixels_per_meter=30, min_frames=2))
        with patch('src.traffic_analyzer.time.monotonic', side_effect=[1, 1.1]):
            self.assertEqual(estimator.update([{'object_type': 'car', 'track_id': 1, 'box': [0, 0, 10, 10]}]), [])
            events = estimator.update([{'object_type': 'car', 'track_id': 1, 'box': [1000, 0, 1010, 10]}])
            self.assertEqual(len(events), 1)
