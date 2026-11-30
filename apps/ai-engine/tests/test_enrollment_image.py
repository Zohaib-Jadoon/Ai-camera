import base64
from io import BytesIO
import unittest
from PIL import Image
from src.enrollment_image import decode_enrollment_image


class EnrollmentImageTests(unittest.TestCase):
    def photo(self, size=(100, 100), format='PNG'):
        out = BytesIO()
        Image.new('RGB', size, (255, 0, 0)).save(out, format=format)
        return base64.b64encode(out.getvalue()).decode()

    def test_decodes_bgr_without_resizing_away_face_detail(self):
        image = decode_enrollment_image('data:image/png;base64,' + self.photo((1000, 800)))
        self.assertEqual(image.shape, (800, 1000, 3))
        self.assertEqual(image[0, 0].tolist(), [0, 0, 255])

    def test_rejects_empty_corrupt_unsupported_and_tiny_images(self):
        for value in ['', 'not-base64!', 'dGVzdA==', 'data:image/svg+xml;base64,eA==', self.photo((20, 20)), self.photo(format='GIF')]:
            with self.assertRaises(ValueError): decode_enrollment_image(value)

    def test_rejects_payload_limit_before_decoding(self):
        with self.assertRaises(ValueError): decode_enrollment_image('x' * 4_000_001)
