"""Exercise the actual alert dispatch block without loading live AI models."""
import asyncio
import ast
import logging
from pathlib import Path
import textwrap
import threading
import unittest
from datetime import datetime, timezone
from types import SimpleNamespace
from unittest.mock import AsyncMock

from src.background_analysis import BackgroundAnalysis
from src.weapon_verification import family as weapon_family

SOURCE = (Path(__file__).parents[1] / 'src' / 'main.py').read_text(encoding='utf-8')


class AlertPriorityTests(unittest.IsolatedAsyncioTestCase):
    async def test_verified_threat_dispatch_precedes_routine_and_disk_work(self):
        start = SOURCE.index('                # ── Verified threats first')
        end = SOURCE.index('                # Trigger clip recording', start)
        block = textwrap.dedent(SOURCE[start:end])
        # Compile the real processing block, not a duplicate test implementation.
        ast.parse(SOURCE)
        worker = BackgroundAnalysis()
        release = threading.Event()
        def blocked_disk(*args):
            release.wait(3)
        socket = SimpleNamespace(connected=True, emit=AsyncMock())
        base = {'confidence': .9, 'box': [1, 1, 40, 40]}
        context = dict(
            sio=socket, frame_threats=[
                {**base, 'object_type': 'weapon', 'raw_label': 'gun', 'weapon_verified': True},
                {**base, 'object_type': 'weapon', 'raw_label': 'knife', 'weapon_verified': True},
                {**base, 'object_type': 'fire', 'fire_verified': True},
                {**base, 'object_type': 'smoke', 'fire_verified': False},
            ], FIRE_LABELS={'fire', 'smoke'}, sop_config=None, sop_name='default', weapon_family=weapon_family,
            camera_id='cam', now=100, last_threat_alert_time={}, datetime=datetime,
            timezone=timezone, logger=logging.getLogger(__name__),
            visible_tracked=[{**base, 'object_type': 'person', 'track_id': 'p'},
                             {**base, 'object_type': 'hand', 'confidence': .18, 'track_id': 'h'}],
            fall_detector=SimpleNamespace(analyze=lambda _: []),
            fight_detector=SimpleNamespace(analyze=lambda _: []),
            intrusion_detector=SimpleNamespace(check=lambda *args, **kwargs: []),
            fw=640, fh=480, camera_detector=SimpleNamespace(confidence=.55),
            last_track_detection_emitted={}, collection=worker,
            collector=SimpleNamespace(enabled=True, record=blocked_disk), frame=None, raw_detections=[],
        )
        exec('async def dispatch():\n' + textwrap.indent(block, '    '), context)
        try:
            # A previous sample is still writing: critical delivery must not wait.
            worker.submit(blocked_disk)
            pending = worker.task
            await asyncio.wait_for(context['dispatch'](), .5)
            calls = socket.emit.await_args_list
            self.assertEqual([c.args[0] for c in calls], ['threat_alert', 'threat_alert', 'threat_alert', 'detection'])
            self.assertEqual(calls[0].args[1]['raw_threat'], 'gun')
            self.assertEqual(calls[1].args[1]['raw_threat'], 'knife')
            self.assertEqual(calls[2].args[1]['object_type'], 'FIRE')
            self.assertEqual(calls[3].args[1]['object_type'], 'person')
            self.assertIs(worker.task, pending)  # no unbounded disk queue
            self.assertFalse(pending.done())
            self.assertLess(SOURCE.index('# ── Fall detection', start), SOURCE.index('# ── Emit detections', start))
            self.assertLess(SOURCE.index('# ── Fight detection', start), SOURCE.index('# ── Traffic congestion', start))
        finally:
            release.set()
            await worker.close()
