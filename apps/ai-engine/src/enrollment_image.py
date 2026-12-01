"""Bounded, orientation-correct enrollment image decoding."""
import base64
from io import BytesIO
import numpy as np
from PIL import Image, ImageOps


def decode_enrollment_image(value):
    """Decode supported photo bytes into a BGR frame, rejecting malformed or oversized images."""
    if not isinstance(value, str) or not value or len(value) > 4_000_000:
        raise ValueError('Face photo is missing or too large')
    if value.startswith('data:'):
        if ',' not in value:
            raise ValueError('Use a JPEG, PNG or WebP photo')
        header, value = value.split(',', 1)
        if header not in ('data:image/jpeg;base64', 'data:image/png;base64', 'data:image/webp;base64'):
            raise ValueError('Use a JPEG, PNG or WebP photo')
    if not value:
        raise ValueError('Face photo is missing or too large')
    try:
        data = base64.b64decode(value, validate=True)
        with Image.open(BytesIO(data)) as photo:
            if photo.format not in ('JPEG', 'PNG', 'WEBP') or getattr(photo, 'n_frames', 1) != 1:
                raise ValueError('Use a single JPEG, PNG or WebP photo')
            if photo.width * photo.height > 16_000_000 or min(photo.size) < 80:
                raise ValueError('Photo must be at least 80 pixels wide/high and at most 16 megapixels')
            photo = ImageOps.exif_transpose(photo).convert('RGB')
            return np.asarray(photo)[:, :, ::-1].copy()
    except ValueError:
        raise
    except Exception as error:
        raise ValueError('Photo could not be decoded; choose another image') from error
