"""Model-free regressions for conservative recognition and camera handoffs."""
import os
import unittest
from unittest.mock import patch
import numpy as np
from src.face_quality import match_identity, normalize, quality
from src.reid_engine import ReIDEngine, ReIDConfig
from types import SimpleNamespace
from src.face_engine import FaceEngine


def person(tid):
    return {'object_type': 'person', 'track_id': tid, 'box': [0, 0, 60, 100]}


class FaceQualityTests(unittest.TestCase):
    def test_multiple_enrollment_photos_are_compared_by_identity(self):
        gallery = {'a': ('A', [np.array([1., 0.]), np.array([0., 1.])], None, False)}
        self.assertEqual(match_identity([1., 0.], gallery)[0], 'a')
        self.assertEqual(match_identity([0., 1.], gallery)[0], 'a')

    def test_ambiguous_people_and_invalid_embeddings_stay_unknown(self):
        gallery = {key: (key, [normalize([1., .01 * i])], None, False) for i, key in enumerate(['a', 'b'])}
        self.assertIsNone(match_identity([1., 0.], gallery)[0])
        self.assertIsNone(match_identity([float('nan'), 0.], gallery)[0])
        self.assertIsNone(match_identity([0., 0.], gallery)[0])
        self.assertIsNone(match_identity([1., 0., 0.], gallery)[0])

    def test_small_blurred_and_partial_faces_rejected(self):
        frame = np.zeros((200, 200, 3), dtype=np.uint8)
        self.assertEqual(quality(frame, [0, 0, 20, 20], .9)[1], 'FACE_TOO_SMALL')
        self.assertEqual(quality(frame, [0, 0, 100, 100], .9)[1], 'BLURRED_FACE')
        self.assertEqual(quality(frame, [-5, 0, 100, 100], .9)[1], 'PARTIAL_FACE')
        frame = np.random.default_rng(1).integers(0, 256, frame.shape, dtype=np.uint8)
        self.assertTrue(quality(frame, [0, 0, 100, 100], .9)[0])


class ReIDTests(unittest.TestCase):
    def setUp(self):
        with patch.dict(os.environ, {'REID_ONNX_MODEL': ''}):
            self.engine = ReIDEngine(ReIDConfig())
        self.engine.configure([{'id': c, 'reid_enabled': True, 'reid_group': 'site'} for c in ['a', 'b', 'c']])
        self.engine._loaded = True
        self.engine._extract_embedding = lambda crop: np.array([1., 0.])
        self.frame = np.zeros((100, 100, 3), np.uint8)
        self.time = patch('src.reid_engine.time.time', return_value=100).start()
        self.addCleanup(patch.stopall)

    def test_tracks_handoff_a_b_c_and_removes_old_camera_mappings(self):
        self.engine.process([person('1')], self.frame, 'a')
        gid = self.engine._gallery[0].global_id
        self.time.return_value = 103
        event = self.engine.process([person('2')], self.frame, 'b')[0]
        self.assertEqual(event['matched_camera'], 'a')
        self.assertEqual(event['global_id'], gid)
        self.assertNotIn(('1', 'a'), self.engine._track_map)
        self.time.return_value = 106
        event = self.engine.process([person('3')], self.frame, 'c')[0]
        self.assertEqual(event['matched_camera'], 'b')
        self.assertEqual(event['global_id'], gid)

    def test_one_identity_cannot_be_given_to_two_people_in_same_frame(self):
        self.engine.process([person('1')], self.frame, 'a')
        self.time.return_value = 103
        events = self.engine.process([person('2'), person('3')], self.frame, 'b')
        self.assertEqual(len(events), 1)
        self.assertNotEqual(self.engine._track_map[('2', 'b')], self.engine._track_map[('3', 'b')])

    def test_ambiguous_candidates_and_impossible_travel_do_not_match(self):
        self.engine.process([person('1')], self.frame, 'a')
        self.assertEqual(self.engine.process([person('2')], self.frame, 'b'), [])
        self.time.return_value = 103
        self.assertEqual(self.engine.process([person('3')], self.frame, 'c'), [])

    def test_expiry_cleans_maps_and_scope_changes_clear_gallery(self):
        self.engine.process([person('1')], self.frame, 'a')
        self.time.return_value = 500
        self.engine._evict_stale()
        self.assertEqual(self.engine._track_map, {})
        self.engine.process([person('1')], self.frame, 'a')
        self.engine.configure([])
        self.assertEqual(self.engine._gallery, [])
        self.assertEqual(self.engine.process([person('1')], self.frame, 'a'), [])

    def test_no_model_means_no_fallback_identity(self):
        self.engine._loaded = False
        self.assertEqual(self.engine.process([person('1')], self.frame, 'a'), [])

    def test_sampling_counters_are_per_camera(self):
        self.engine.config.frame_skip = 2
        for camera in ['a', 'b']:
            self.engine.process([person('1')], self.frame, camera)
        self.assertEqual(self.engine._gallery, [])
        self.engine.process([person('1')], self.frame, 'a')
        self.assertEqual(len(self.engine._gallery), 1)
        self.assertEqual(self.engine._frame_counter, {'a': 2, 'b': 1})


class FaceEngineTests(unittest.TestCase):
    def setUp(self):
        with patch('src.face_engine.INSIGHTFACE_AVAILABLE', False):
            self.engine = FaceEngine()
        self.face = SimpleNamespace(bbox=np.array([0, 0, 100, 100]), det_score=.9, normed_embedding=np.array([1., 0.]))
        self.engine.app = SimpleNamespace(det_model=SimpleNamespace(input_size=(640, 640), input_sizes=[(640, 640)]), get=lambda frame: [self.face])
        self.engine._loaded = True
        self.engine.register_face('a', 'A', [1., 0.])
        self.frame = np.random.default_rng(2).integers(0, 256, (200, 200, 3), dtype=np.uint8)

    def test_photo_sync_preserves_multiple_examples_and_caps_gallery(self):
        self.engine.load_embeddings([{'person_id': 'a', 'person': {'name': 'A'}, 'embedding_vector': [1., 0.]}, {'person_id': 'a', 'person': {'name': 'A'}, 'embedding_vector': [0., 1.]}])
        self.assertEqual(len(self.engine.known_faces['a'][1]), 2)
        for _ in range(30):
            self.engine.register_face('a', 'A', [1., 0.])
        self.assertEqual(len(self.engine.known_faces['a'][1]), 20)

    def test_camera_size_affects_new_insightface_input_sizes_api(self):
        self.engine.process(self.frame, 'camera', {'face_det_size': 960})
        self.assertEqual(self.engine.app.det_model.input_size, (960, 960))
        self.assertEqual(self.engine.app.det_model.input_sizes, [(960, 960)])

    def test_requires_two_frames_from_same_camera_and_resets_on_cleanup(self):
        self.assertFalse(self.engine.process(self.frame, 'a')[0]['confirmed'])
        self.assertFalse(self.engine.process(self.frame, 'b')[0]['confirmed'])
        self.assertTrue(self.engine.process(self.frame, 'a')[0]['confirmed'])
        self.engine.cleanup_camera('a')
        self.assertFalse(self.engine.process(self.frame, 'a')[0]['confirmed'])

    def test_group_enrollment_and_duplicate_identity_faces_are_rejected(self):
        self.engine.app.get = lambda frame: [self.face, self.face]
        with self.assertRaisesRegex(ValueError, 'exactly one'):
            self.engine.extract_embedding(self.frame)
        results = self.engine.process(self.frame, 'camera')
        self.assertTrue(all(not face['is_known'] and not face['confirmed'] for face in results))
        self.assertEqual(self.engine._confirmations, {})
