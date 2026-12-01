"""
Traffic Analyzer — congestion detection, speed estimation, and wrong-way detection.

Features:
  1. Congestion Detection: counts vehicles per zone, emits alert when density exceeds threshold.
  2. Speed Estimation: tracks centroid displacement between frames, converts px→m/s using
     a configurable pixels-per-meter calibration factor.
  3. Wrong-way Detection: defines directional line-crossing vectors; triggers alert when
     an object's trajectory opposes the allowed direction.
"""
import logging
import math
import time
from dataclasses import dataclass
from typing import Optional

logger = logging.getLogger(__name__)

# ── Vehicle classes tracked for traffic analytics ────────────────────────────
VEHICLE_CLASSES = {'car', 'truck', 'bus', 'motorcycle', 'bicycle'}


# ─────────────────────────────────────────────────────────────────────────────
# 1. Congestion Detection
# ─────────────────────────────────────────────────────────────────────────────

@dataclass
class CongestionConfig:
    """Per-zone congestion thresholds."""
    warning_count: int = 5      # vehicles in zone → WARNING
    critical_count: int = 10    # vehicles in zone → CRITICAL congestion
    cooldown_sec: float = 30.0  # minimum seconds between consecutive alerts


class CongestionDetector:
    """Counts vehicles inside each intrusion zone and fires congestion events."""

    def __init__(self, config: Optional[CongestionConfig] = None):
        self.config = config or CongestionConfig()
        # zone_id → last alert monotonic timestamp
        self._last_alert: dict[str, float] = {}

    def analyze(
        self,
        detections: list[dict],
        zones: list[dict],
        frame_width: int,
        frame_height: int,
    ) -> list[dict]:
        """
        Returns list of congestion events:
        [{ zone_id, zone_name, vehicle_count, level: 'WARNING'|'CRITICAL' }]
        """
        import cv2
        import numpy as np
        if not zones or not detections or frame_width <= 0 or frame_height <= 0:
            return []

        events: list[dict] = []
        now = time.monotonic()

        for zone in zones:
            zone_id = str(zone.get("id", ""))
            zone_name = zone.get("name", zone_id)
            points = zone.get("polygon_points") or zone.get("points") or []
            if not points or len(points) < 3:
                continue

            # Scale normalised polygon to pixel space
            scaled_pts = []
            for p in points:
                if isinstance(p, (list, tuple)) and len(p) >= 2:
                    scaled_pts.append([int(float(p[0]) * frame_width), int(float(p[1]) * frame_height)])
                elif isinstance(p, dict):
                    scaled_pts.append([int(float(p.get("x", 0)) * frame_width), int(float(p.get("y", 0)) * frame_height)])
            if len(scaled_pts) < 3:
                continue
            polygon = np.array(scaled_pts, dtype=np.int32)

            # Count vehicles whose centroid falls inside the polygon
            count = 0
            for det in detections:
                if det.get("object_type") not in VEHICLE_CLASSES:
                    continue
                box = det.get("box") or det.get("smooth_box")
                if not box or len(box) != 4 or not all(math.isfinite(float(v)) for v in box):
                    continue
                cx = (float(box[0]) + float(box[2])) / 2
                cy = (float(box[1]) + float(box[3])) / 2
                if cv2.pointPolygonTest(polygon, (cx, cy), False) >= 0:
                    count += 1

            if count < self.config.warning_count:
                continue

            # Cooldown check
            last = self._last_alert.get(zone_id, float("-inf"))
            if (now - last) < self.config.cooldown_sec:
                continue

            level = "CRITICAL" if count >= self.config.critical_count else "WARNING"
            events.append({
                "zone_id": zone_id,
                "zone_name": zone_name,
                "vehicle_count": count,
                "level": level,
            })
            self._last_alert[zone_id] = now
            logger.info(
                "Congestion %s in zone %s: %d vehicles", level, zone_name, count
            )

        return events


# ─────────────────────────────────────────────────────────────────────────────
# 2. Speed Estimation
# ─────────────────────────────────────────────────────────────────────────────

@dataclass
class SpeedConfig:
    """Calibration parameters for speed estimation."""
    pixels_per_meter: Optional[float] = None  # No physical-speed claim without calibration.
    speed_limit_kmh: float = 50.0    # threshold for over-speed alert
    min_frames: int = 5              # minimum track history before estimating
    cooldown_sec: float = 10.0       # minimum seconds between violations for same track


class SpeedEstimator:
    """Estimates object speed from centroid displacement across frames."""

    def __init__(self, config: Optional[SpeedConfig] = None, fps: float = 25.0):
        self.config = config or SpeedConfig()
        self.fps = fps
        # track_id → list of (cx, cy, timestamp)
        self._history: dict[str, list[tuple[float, float, float]]] = {}
        self._last_alert: dict[str, float] = {}
        self._max_history = 30  # sliding window

    def update(self, detections: list[dict]) -> list[dict]:
        """
        Call once per frame with tracked detections.
        Returns list of speed events for objects exceeding the speed limit:
        [{ track_id, object_type, speed_kmh, speed_mph }]
        """
        events: list[dict] = []
        ppm = self.config.pixels_per_meter
        if ppm is None or not math.isfinite(ppm) or ppm <= 0:
            self._history.clear()
            self._last_alert.clear()
            return events
        now = time.monotonic()

        for det in detections:
            tid = det.get("track_id")
            if det.get('object_type') not in VEHICLE_CLASSES:
                if tid is not None:
                    self._history.pop(str(tid), None)
                    self._last_alert.pop(str(tid), None)
                continue
            if tid is None:
                continue
            tid = str(tid)
            box = det.get("smooth_box") or det.get("box")
            if not box or len(box) != 4 or not all(math.isfinite(v) for v in box):
                continue

            cx = (box[0] + box[2]) / 2
            cy = (box[1] + box[3]) / 2

            history = self._history.setdefault(tid, [])
            history.append((cx, cy, now))
            if len(history) > self._max_history:
                history.pop(0)

            if len(history) < self.config.min_frames:
                continue

            # Calculate speed from oldest to newest point
            x0, y0, t0 = history[0]
            x1, y1, t1 = history[-1]
            dt = t1 - t0
            if dt <= 0:
                continue

            px_dist = math.sqrt((x1 - x0) ** 2 + (y1 - y0) ** 2)
            meters = px_dist / ppm
            speed_ms = meters / dt
            speed_kmh = speed_ms * 3.6
            if not math.isfinite(speed_kmh):
                continue
            speed_mph = speed_kmh * 0.621371

            det["speed_kmh"] = round(speed_kmh, 1)
            det["speed_mph"] = round(speed_mph, 1)

            if speed_kmh > self.config.speed_limit_kmh:
                if (now - self._last_alert.get(tid, float("-inf"))) < self.config.cooldown_sec:
                    continue
                self._last_alert[tid] = now
                events.append({
                    "track_id": tid,
                    "object_type": det.get("object_type", "unknown"),
                    "speed_kmh": round(speed_kmh, 1),
                    "speed_mph": round(speed_mph, 1),
                    "confidence": det.get("confidence", 0),
                })

        return events

    def cleanup(self, active_ids: set[str]) -> None:
        """Remove history and cooldowns for tracks no longer active."""
        stale = [k for k in self._history if k not in active_ids]
        for k in stale:
            del self._history[k]
        for k in [k for k in self._last_alert if k not in active_ids]:
            del self._last_alert[k]


# ─────────────────────────────────────────────────────────────────────────────
# 3. Wrong-way / Directional Line-crossing Detection
# ─────────────────────────────────────────────────────────────────────────────

@dataclass
class LineCrossConfig:
    """A directional line defined by two endpoints and an allowed direction vector."""
    line_id: str = ""
    name: str = ""
    # Line endpoints (normalised 0–1)
    x1: float = 0.0
    y1: float = 0.5
    x2: float = 1.0
    y2: float = 0.5
    # Allowed direction unit-vector (objects crossing against this → wrong-way)
    allowed_dx: float = 0.0
    allowed_dy: float = 1.0   # default: allowed direction is top-to-bottom


class WrongWayDetector:
    """Detects objects crossing a line in the wrong direction."""

    def __init__(self, cooldown_sec: float = 10.0):
        self._lines: list[LineCrossConfig] = []
        # track_id → last side (-1 or +1) relative to each line
        self._sides: dict[str, dict[str, int]] = {}
        # track_id → centroid history for direction vector
        self._prev_pos: dict[str, tuple[float, float]] = {}
        # Cooldown: track_id:line_id → last monotonic alert timestamp
        self._last_alert: dict[str, float] = {}
        self._cooldown = cooldown_sec  # seconds

    def update_lines(self, lines: list[dict]) -> None:
        """Load/refresh directional lines from backend config or directional zones."""
        self._lines = []
        for l in lines or []:
            if not isinstance(l, dict):
                continue
            pts = l.get("polygon_points") or l.get("points")
            if pts and isinstance(pts, (list, tuple)) and len(pts) >= 2:
                if "allowed_dx" not in l and "allowed_dy" not in l:
                    continue  # Undirected polygon/line_crossing zones have no wrong-way direction vector.
                p0, p1 = pts[0], pts[1]
                x1 = float(p0["x"] if isinstance(p0, dict) else p0[0])
                y1 = float(p0["y"] if isinstance(p0, dict) else p0[1])
                x2 = float(p1["x"] if isinstance(p1, dict) else p1[0])
                y2 = float(p1["y"] if isinstance(p1, dict) else p1[1])
            elif "x1" in l and "y1" in l and "x2" in l and "y2" in l:
                x1, y1, x2, y2 = float(l["x1"]), float(l["y1"]), float(l["x2"]), float(l["y2"])
            else:
                continue
            self._lines.append(LineCrossConfig(
                line_id=str(l.get("id") or l.get("line_id") or ""),
                name=str(l.get("name") or ""),
                x1=x1, y1=y1,
                x2=x2, y2=y2,
                allowed_dx=float(l.get("allowed_dx", 0.0)),
                allowed_dy=float(l.get("allowed_dy", 1.0)),
            ))
        logger.info("WrongWayDetector: loaded %d directional line(s)", len(self._lines))

    def _side_of_line(self, px: float, py: float, lx1: float, ly1: float, lx2: float, ly2: float) -> int:
        """Returns +1 or -1 depending on which side of the line the point is."""
        cross = (lx2 - lx1) * (py - ly1) - (ly2 - ly1) * (px - lx1)
        return 1 if cross >= 0 else -1

    def check(
        self,
        detections: list[dict],
        frame_width: int,
        frame_height: int,
    ) -> list[dict]:
        """
        Returns wrong-way events:
        [{ track_id, object_type, line_id, line_name, direction }]
        """
        if not self._lines or frame_width <= 0 or frame_height <= 0:
            return []

        events: list[dict] = []
        now = time.monotonic()

        for det in detections:
            tid = det.get("track_id")
            if tid is None:
                continue
            tid = str(tid)
            box = det.get("smooth_box") or det.get("box")
            if not box or len(box) != 4 or not all(math.isfinite(float(v)) for v in box):
                continue

            cx = (float(box[0]) + float(box[2])) / 2 / frame_width   # normalise to 0–1
            cy = (float(box[1]) + float(box[3])) / 2 / frame_height

            prev = self._prev_pos.get(tid)
            self._prev_pos[tid] = (cx, cy)
            if prev is None:
                sides = self._sides.setdefault(tid, {})
                for line in self._lines:
                    sides[line.line_id] = self._side_of_line(cx, cy, line.x1, line.y1, line.x2, line.y2)
                continue

            # Direction vector of movement
            dx = cx - prev[0]
            dy = cy - prev[1]
            if abs(dx) < 1e-6 and abs(dy) < 1e-6:
                continue  # no movement

            for line in self._lines:
                side_now = self._side_of_line(cx, cy, line.x1, line.y1, line.x2, line.y2)
                sides = self._sides.setdefault(tid, {})
                prev_side = sides.get(line.line_id)
                sides[line.line_id] = side_now

                if prev_side is None or prev_side == side_now:
                    continue  # hasn't crossed

                # Object crossed the line — check if direction is wrong
                dot = dx * line.allowed_dx + dy * line.allowed_dy
                if dot >= 0:
                    continue  # correct direction

                key = f"{tid}:{line.line_id}"
                if (now - self._last_alert.get(key, float("-inf"))) < self._cooldown:
                    continue

                self._last_alert[key] = now
                events.append({
                    "track_id": tid,
                    "object_type": det.get("object_type", "unknown"),
                    "line_id": line.line_id,
                    "line_name": line.name,
                    "direction": "WRONG_WAY",
                })
                logger.warning(
                    "Wrong-way detected: track %s crossed %s against allowed direction",
                    tid, line.name,
                )

        return events

    def cleanup(self, active_ids: set[str]) -> None:
        stale = [k for k in self._sides if k not in active_ids]
        for k in stale:
            del self._sides[k]
            self._prev_pos.pop(k, None)
        for k in [k for k in self._prev_pos if k not in active_ids]:
            del self._prev_pos[k]
        for key in list(self._last_alert):
            tid, _, _ = key.partition(":")
            if tid not in active_ids:
                del self._last_alert[key]
