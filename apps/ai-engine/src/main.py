"""
Multi-camera processing manager for Madad Vision AI Engine.
Runs purely as an asyncio background service connected via Socket.IO.
No REST API or FastAPI; authenticates to the backend with a shared service key.
"""
# Load .env BEFORE any os.getenv() calls so all variables are available
# when uvicorn starts the process (uvicorn does not auto-load .env files).
try:
    from dotenv import load_dotenv as _load_dotenv
    import pathlib as _pathlib
    _load_dotenv(_pathlib.Path(__file__).parent.parent / ".env")
except ImportError:
    pass  # python-dotenv not installed — fall back to environment variables

import asyncio
import logging
import socketio
import os
import time
import threading
import concurrent.futures
import json
from typing import Any, Callable, TypeVar, cast
from pathlib import Path
from datetime import datetime, timezone
from .detector import Detector
from .weapon_verification import WeaponGate, family as weapon_family
from .weapon_specialist import WeaponSpecialist, detect_candidates
from .fire_specialist import FireSpecialist, add_fire_candidates
from .fire_verification import FireGate, FIRE_LABELS, FIRE_NEGATIVES
from .tracker import ObjectTracker
from .intrusion import IntrusionDetector
from .face_engine import FaceEngine
from .stream_handler import StreamHandler, open_ffmpeg_capture
from .privacy import apply_privacy_masks
from .data_collector import DataCollector
from .dataset_trainer import TRAINING_DATA_ROOT, run_training_job
from .model_registry import ModelRegistry, validate_sop_name
from .camera_manager import CameraManager
from .inference_schedule import InferenceSchedule
from .background_analysis import BackgroundAnalysis
from .client_cleanup import close_client
from .motion import MotionDetector  # Frigate-inspired motion gating
from .stationary_classifier import (  # Frigate Phase-3: stationary persistence
    StationaryMotionClassifier,
)
# ── Advanced AI modules ─────────────────────────────────────────────────────
from .traffic_analyzer import CongestionDetector, SpeedConfig, SpeedEstimator, WrongWayDetector
from .safety_analyzer import FallDetector, FightDetector, PPEDetector
from .lpr_engine import LPREngine
from .reid_engine import ReIDEngine
from .clip_engine import CLIPSearchEngine
from .forecast_engine import ForecastEngine

logging.basicConfig(
    level=logging.INFO,
    format="%(asctime)s [%(levelname)s] %(name)s: %(message)s",
)
logger = logging.getLogger(__name__)
weapon_specialist = None
fire_specialist = None

BACKEND_WS_URL = os.getenv("BACKEND_WS_URL", "http://localhost:3001")
CONFIDENCE_THRESHOLD = float(os.getenv("MODEL_CONFIDENCE_THRESHOLD", "0.55"))
AI_ENGINE_KEY = os.getenv("AI_ENGINE_KEY", "")
if os.getenv("AI_ENGINE_KEY_FILE"):
    AI_ENGINE_KEY = Path(os.environ["AI_ENGINE_KEY_FILE"]).read_text().strip()
if not AI_ENGINE_KEY:
    raise RuntimeError("AI_ENGINE_KEY must be configured")

# Shared infrastructure
model_registry = ModelRegistry()
detector = Detector(model_name=os.getenv("YOLO_MODEL", "yolov8s-worldv2.pt"), confidence=CONFIDENCE_THRESHOLD, enable_tracking=False)
detectors_by_path = {os.getenv("YOLO_MODEL", "yolov8s-worldv2.pt"): detector}
detector_load_lock = asyncio.Lock()
active_camera_detectors: dict[str, Detector] = {}

_BUILTIN_SOPS = frozenset({"weapon", "weapon_detection", "fire", "fire_smoke", "general_detection", "default"})


def _normalize_sop_alias(sop_name: str | None) -> str:
    if not sop_name:
        return ""
    clean = str(sop_name).strip().lower()
    if clean == "weapon":
        return "weapon_detection"
    if clean == "fire":
        return "fire_smoke"
    if clean == "ppe":
        return "hardhat_required"
    return clean


def _is_fire_sop(sop_name: str | None) -> bool:
    return _normalize_sop_alias(sop_name) == "fire_smoke"


def _is_custom_sop_name(sop_name: str | None, model_path: str) -> bool:
    clean = _normalize_sop_alias(sop_name)
    return bool(clean and clean not in ("weapon_detection", "general_detection", "default") and "world" not in str(model_path).lower())


async def get_camera_detector(sop_name, camera_id=None):
    """Allocate an independent detector per camera to prevent mutex serialization across streams."""
    if sop_name is not None and sop_name != "":
        validate_sop_name(sop_name)
    model_path = model_registry.resolve(sop_name)
    expected_sha256 = model_registry.get_sha256(sop_name)
    custom_sop = _is_custom_sop_name(sop_name, model_path)
    async with detector_load_lock:
        if camera_id and camera_id in active_camera_detectors:
            selected = active_camera_detectors[camera_id]
            if selected.is_loaded():
                return selected, model_path

        selected = await asyncio.to_thread(
            Detector,
            model_name=model_path,
            confidence=CONFIDENCE_THRESHOLD,
            enable_tracking=False,
            sha256=expected_sha256,
            custom_sop=custom_sop,
        )
        if not selected.is_loaded():
            raise RuntimeError(f"Camera model unavailable: {model_path}")
        selected.sop_name = sop_name
        if camera_id:
            active_camera_detectors[camera_id] = selected
    return selected, model_path


face_engine = FaceEngine()

# ── Advanced AI modules (shared across all cameras) ─────────────────────────
lpr_engine = LPREngine()
reid_engine = ReIDEngine()
clip_search = CLIPSearchEngine()
forecast_engine = ForecastEngine()
enrichment_lock = threading.Lock()
enrichment_tracks: dict[str, set] = {}

# Dedicated thread pool for YOLO model inference (isolated from JPEG encoding & disk I/O)
inference_executor = concurrent.futures.ThreadPoolExecutor(max_workers=6, thread_name_prefix="yolo_infer")

# Dedicated thread pool for preview video encoding
stream_executor = concurrent.futures.ThreadPoolExecutor(max_workers=4, thread_name_prefix="stream_enc")

# Dedicated single-worker pool for background DatasetTrainer jobs
training_executor = concurrent.futures.ThreadPoolExecutor(max_workers=1, thread_name_prefix="yolo_train")
_active_training_tasks: dict[str, asyncio.Task] = {}
_training_lock = asyncio.Lock()


def _ensure_executors() -> None:
    """Recreate shared executors if a previous shutdown closed them."""
    global inference_executor, stream_executor, training_executor
    if getattr(inference_executor, "_shutdown", False):
        inference_executor = concurrent.futures.ThreadPoolExecutor(max_workers=6, thread_name_prefix="yolo_infer")
    if getattr(stream_executor, "_shutdown", False):
        stream_executor = concurrent.futures.ThreadPoolExecutor(max_workers=4, thread_name_prefix="stream_enc")
    if getattr(training_executor, "_shutdown", False):
        training_executor = concurrent.futures.ThreadPoolExecutor(max_workers=1, thread_name_prefix="yolo_train")


def _shutdown_executors() -> None:
    """Shut down all background thread pools cleanly without blocking on stalled workers."""
    for pool in (inference_executor, stream_executor, training_executor):
        try:
            pool.shutdown(wait=False, cancel_futures=True)
        except Exception as exc:
            logger.debug(f"Executor shutdown note: {exc}")


def analyze_enrichment(frame, detections, camera_id, masks, timestamp, index_clip, policy=None):
    """Serialize shared enrichment state, independently of the YOLO detection loop."""
    if frame is None or getattr(frame, "size", 0) == 0:
        return masks, timestamp, [], [], []

    with enrichment_lock:
        # Optimization: Only run heavy face recognition if a person was actually detected in the frame!
        has_person = any(d.get('object_type') == 'person' for d in detections) if detections else False
        policy = policy or {}
        if policy.get('face_enabled', True) is not False:
            # Keep source pixels; SCRFD handles its own per-camera inference size.
            # Do not gate faces on YOLO: partial body views can still contain a clear face.
            faces = face_engine.process(frame, camera_id, policy)
        else:
            faces = []

        plates = lpr_engine.process(detections, frame) if detections else []
        identities = reid_engine.process(detections, frame, camera_id) if (detections and has_person) else []
        if index_clip:
            clip_search.index_frame(frame, camera_id, detections)
        enrichment_tracks[camera_id] = {d['track_id'] for d in detections if d.get('track_id')}
        lpr_engine.cleanup(set().union(*enrichment_tracks.values()))
        reid_engine.cleanup(enrichment_tracks[camera_id], camera_id)
        return masks, timestamp, faces, plates, identities


def cleanup_enrichment(camera_id):
    """Release per-camera enrichment caches after its native work has finished."""
    with enrichment_lock:
        enrichment_tracks.pop(camera_id, None)
        lpr_engine.cleanup(set().union(*enrichment_tracks.values()) if enrichment_tracks else set())
        reid_engine.cleanup(set(), camera_id)
        face_engine.cleanup_camera(camera_id)


def configure_reid(cameras):
    """Synchronize shared matching state outside the asyncio event loop."""
    with enrichment_lock:
        reid_engine.configure(cameras)


# Socket.IO client — AI Engine connects TO the backend gateway.
# engineio_options: raise pingTimeout to 60s so brief GIL holds from OpenCV
# background threads don't cause the server to drop the connection.
sio = socketio.AsyncClient(
    reconnection=True,
    reconnection_attempts=0,        # 0 = unlimited retries
    reconnection_delay=2,           # start at 2s
    reconnection_delay_max=15,      # cap at 15s
    engineio_logger=False,
)

F = TypeVar('F', bound=Callable[..., Any])


def sio_on(event: str, namespace: str | None = None) -> Callable[[F], F]:
    """Type-safe decorator wrapper for sio.on."""
    dec = sio.on(event, namespace=namespace)
    if dec is None:
        def dummy_decorator(fn: F) -> F:
            return fn
        return dummy_decorator
    return cast(Callable[[F], F], dec)


camera_manager = CameraManager()
active_streams: dict[str, StreamHandler] = {}
active_camera_configs: dict[str, dict] = {}
# Map camera_id -> IntrusionDetector / WrongWayDetector so zone updates can be pushed to live tasks
active_intrusion_detectors: dict[str, "IntrusionDetector"] = {}
active_wrongway_detectors: dict[str, "WrongWayDetector"] = {}

# Tracks whether the first sync since (re)connect has happened.
# On the first sync we wipe ALL active tasks to clear any stale IDs
# from a previous session — subsequent syncs do a normal diff.
_first_sync_after_connect = True
_heartbeat_task: asyncio.Task | None = None
_camera_sync_lock = asyncio.Lock()


@sio.event
async def connect():
    global _first_sync_after_connect, _heartbeat_task
    logger.info(f"Connected to backend WebSocket at {BACKEND_WS_URL}")
    _first_sync_after_connect = True   # next sync_cameras is a clean slate
    await sio.emit('request_cameras')
    await sio.emit('request_embeddings')
    await asyncio.to_thread(model_registry.reload)
    await sio.emit('sync_registry', {'models': model_registry.list_models()})
    if _heartbeat_task is None or _heartbeat_task.done():
        _heartbeat_task = asyncio.create_task(health_heartbeat())


@sio.event
async def disconnect():
    logger.warning("Disconnected from backend WebSocket — will reconnect automatically")


@sio_on('sync_cameras')
async def on_sync_cameras(cameras):
    async with _camera_sync_lock:
        await _sync_cameras(cameras)


async def _sync_cameras(cameras):
    global _first_sync_after_connect
    logger.info(f"Received {len(cameras)} cameras from backend")

    new_ids = {c["id"] for c in cameras}

    if _first_sync_after_connect:
        # ── First sync after connect: stop EVERYTHING ─────────────────────
        # This clears any stale camera IDs that were active in a previous
        # AI Engine session so they don't keep sending camera_status events
        # for IDs that no longer exist in the database.
        logger.info("First sync — clearing all stale camera tasks")
        for old_id in camera_manager.ids():
            await camera_manager.remove_and_wait(old_id)
            if old_id in active_streams:
                await asyncio.to_thread(active_streams[old_id].stop)
                del active_streams[old_id]
            active_intrusion_detectors.pop(old_id, None)
            active_wrongway_detectors.pop(old_id, None)
            active_camera_detectors.pop(old_id, None)
        _first_sync_after_connect = False
        active_camera_configs.clear()
    else:
        # ── Subsequent syncs: diff-based add/remove ────────────────────────
        for old_id in camera_manager.ids():
            if old_id not in new_ids:
                logger.info(f"Stopping task for removed camera {old_id}")
                await camera_manager.remove_and_wait(old_id)
                if old_id in active_streams:
                    await asyncio.to_thread(active_streams[old_id].stop)
                    del active_streams[old_id]
                active_intrusion_detectors.pop(old_id, None)
                active_wrongway_detectors.pop(old_id, None)
                active_camera_configs.pop(old_id, None)
                active_camera_detectors.pop(old_id, None)

    # Start tasks for new cameras; restart tasks when configuration changed
    for camera in cameras:
        cid = camera["id"]
        existing = camera_manager.get(cid)
        new_rtsp = camera.get("rtsp_url", "")

        old_config = dict(active_camera_configs.get(cid, {}))
        if existing and any(old_config.get(key) != camera.get(key) for key in (
            "rtsp_url", "detect_url", "record_url", "sop_name", "face_enabled",
            "face_det_size", "face_min_pixels", "face_match_threshold",
            "attendance_role", "reid_enabled", "reid_group", "count_enabled",
            "pixels_per_meter", "speed_limit_kmh",
        )):
            # Stream or AI policy changed — cancel old task and stream, then respawn
            logger.info(
                f"Camera {cid} stream configuration changed — restarting task"
            )
            await camera_manager.remove_and_wait(cid)
            if cid in active_streams:
                await asyncio.to_thread(active_streams[cid].stop)
                del active_streams[cid]
            active_intrusion_detectors.pop(cid, None)
            active_wrongway_detectors.pop(cid, None)
            active_camera_detectors.pop(cid, None)
            existing = None  # fall through to spawn below

        active_camera_configs[cid] = dict(camera)

        if not existing:
            task = asyncio.create_task(process_camera(camera))
            camera_manager.register(cid, camera.get("name", cid), new_rtsp, task)
            logger.info(f"Spawned task for camera: {camera.get('name', cid)}")

    await asyncio.to_thread(configure_reid, cameras)


@sio_on('sync_embeddings')
async def on_sync_embeddings(embeddings):
    await asyncio.to_thread(face_engine.load_embeddings, embeddings)


@sio_on('request_model_swap')
async def on_model_swap(data):
    """Hot-swap the active YOLO model for matching running cameras.

    Payload: { "sop_name": "hardhat_required", "camera_id"?: str, "camera_ids"?: list[str] }
    Reloads registry.json from disk, verifies model weights/SHA-256, updates matching
    entries in active_camera_detectors, and emits model_swap_ack.
    """
    raw_sop = data.get("sop_name") if isinstance(data, dict) else None
    target_cam_id = data.get("camera_id") if isinstance(data, dict) else None
    target_cam_ids = data.get("camera_ids") if isinstance(data, dict) else None
    try:
        clean_sop = validate_sop_name(raw_sop)
        await asyncio.to_thread(model_registry.reload)
        snapshot = model_registry.snapshot()
        normalized_target = _normalize_sop_alias(clean_sop)
        if clean_sop not in _BUILTIN_SOPS and normalized_target not in _BUILTIN_SOPS and clean_sop not in snapshot and normalized_target not in snapshot:
            raise FileNotFoundError(f"Model not registered for SOP '{clean_sop}'")

        model_path = model_registry.resolve(clean_sop)
        expected_sha256 = model_registry.get_sha256(clean_sop)
        custom_sop = _is_custom_sop_name(clean_sop, model_path)

        async with detector_load_lock:
            candidates = list(active_camera_detectors.items())

        matching_ids: list[str] = []
        for cid, det in candidates:
            if target_cam_id and cid != target_cam_id:
                continue
            if target_cam_ids and cid not in target_cam_ids:
                continue
            if not target_cam_id and not target_cam_ids:
                cfg = active_camera_configs.get(cid)
                cam_sop = cfg.get("sop_name") if cfg is not None else getattr(det, "sop_name", None)
                if _normalize_sop_alias(cam_sop) != normalized_target:
                    continue
            matching_ids.append(cid)

        cameras_updated = 0
        for cid in matching_ids:
            async with detector_load_lock:
                det = active_camera_detectors.get(cid)
            if det is None:
                continue
            if isinstance(det, Detector):
                await asyncio.to_thread(
                    det.load_model,
                    model_path,
                    sha256=expected_sha256,
                    custom_sop=custom_sop,
                )
            else:
                await asyncio.to_thread(det.load_model, model_path)
            det.sop_name = clean_sop
            cameras_updated += 1

        logger.info(
            f"Model hot-swapped to '{clean_sop}' ({model_path}), cameras_updated={cameras_updated}"
        )
        if sio.connected:
            await sio.emit("model_swap_ack", {
                "sop_name": clean_sop,
                "success": True,
                "cameras_updated": cameras_updated,
                "model_path": model_path,
            })
    except Exception as e:
        logger.error(f"Model swap failed: {e}")
        if sio.connected:
            await sio.emit("model_swap_ack", {
                "sop_name": raw_sop,
                "success": False,
                "cameras_updated": 0,
                "error": str(e),
            })


@sio_on('request_registry')
async def on_request_registry(_data=None):
    """Return the full model registry snapshot to the backend."""
    await asyncio.to_thread(model_registry.reload)
    if sio.connected:
        await sio.emit("sync_registry", {"models": model_registry.list_models()})


@sio_on('request_models')
async def on_request_models(_data=None):
    """Return list of all registered models."""
    await asyncio.to_thread(model_registry.reload)
    if sio.connected:
        await sio.emit("sync_models", model_registry.list_models())


def _parse_bool(value: Any, default: bool = False) -> bool:
    if value is None:
        return default
    if isinstance(value, bool):
        return value
    return str(value).strip().lower() in ("true", "1", "yes", "on")


def _read_training_status(clean_sop: str) -> dict:
    """Read persisted training progress and log tail synchronously (called in executor)."""
    sop_dir = (TRAINING_DATA_ROOT / clean_sop).resolve()
    if not sop_dir.is_relative_to(TRAINING_DATA_ROOT.resolve()):
        raise ValueError("Invalid sop_name path")

    progress_file = sop_dir / "progress.json"
    log_file = sop_dir / "training.log"
    status_data: dict[str, Any] = {
        "sop_name": clean_sop,
        "status": "QUEUED",
        "epoch": 0,
        "total_epochs": 30,
        "progress_pct": 0.0,
        "box_loss": 0.0,
        "cls_loss": 0.0,
        "map50": 0.0,
        "message": "Waiting for training to start...",
        "error": None,
    }
    if progress_file.is_file():
        try:
            loaded = json.loads(progress_file.read_text(encoding="utf-8"))
            if isinstance(loaded, dict):
                status_data.update(loaded)
        except Exception as exc:
            logger.warning(f"Failed to parse progress.json for {clean_sop}: {exc}")

    if log_file.is_file():
        try:
            lines = [ln for ln in log_file.read_text(encoding="utf-8", errors="ignore").splitlines() if ln]
            status_data["logs"] = lines[-60:]
        except Exception:
            status_data["logs"] = []
    return status_data


@sio_on('start_training')
@sio_on('training_start')
async def on_start_training(data: dict):
    """Execute DatasetTrainer in a background executor while streaming training_progress."""
    raw_sop = data.get("sop_name") if isinstance(data, dict) else None
    request_id = data.get("request_id") if isinstance(data, dict) else None
    try:
        clean_sop = validate_sop_name(raw_sop)
        zip_path_raw = (data.get("zip_path") or data.get("zip") or data.get("dataset_path") or "") if isinstance(data, dict) else ""
        if not isinstance(zip_path_raw, str) or not zip_path_raw.strip():
            raise ValueError("zip_path is required")
        zip_file = Path(zip_path_raw)
        if not zip_file.is_file() or zip_file.suffix.lower() != ".zip":
            raise FileNotFoundError(f"Dataset ZIP not found: {zip_path_raw}")

        epochs = max(1, min(int(data.get("epochs", 30) or 30), 500))
        batch_size = max(1, min(int(data.get("batch_size", 16) or 16), 256))
        base_model = str(data.get("base_model") or "yolov8n.pt")
        generalize_weapon = _parse_bool(data.get("generalize_weapon"), default=False)
        target_class = data.get("target_class") or ("weapon" if generalize_weapon else clean_sop)

        async with _training_lock:
            existing_task = _active_training_tasks.get(clean_sop)
            if existing_task is not None and not existing_task.done():
                raise RuntimeError(f"Training job already running for '{clean_sop}'")

            loop = asyncio.get_running_loop()
            _ensure_executors()

            def _emit_progress_from_worker(payload: dict) -> None:
                if request_id:
                    payload = {**payload, "request_id": request_id}

                async def _send():
                    if sio.connected:
                        await sio.emit("training_progress", payload)

                try:
                    loop.call_soon_threadsafe(lambda: asyncio.create_task(_send()))
                except RuntimeError:
                    pass

            async def _run_job():
                try:
                    await loop.run_in_executor(
                        training_executor,
                        lambda: run_training_job(
                            zip_path=str(zip_file),
                            sop_name=clean_sop,
                            generalize_weapon=generalize_weapon,
                            target_class=target_class,
                            title=data.get("sop_title") or data.get("title"),
                            description=data.get("sop_description") or data.get("description"),
                            alert_title=data.get("alert_title"),
                            alert_message=data.get("alert_message"),
                            alert_severity=data.get("alert_severity") or "HIGH",
                            epochs=epochs,
                            batch_size=batch_size,
                            base_model=base_model,
                            base_model_sha256=data.get("base_model_sha256"),
                            progress_callback=_emit_progress_from_worker,
                        ),
                    )
                    await asyncio.to_thread(model_registry.reload)
                    if sio.connected:
                        await sio.emit("sync_registry", {"models": model_registry.list_models()})
                except asyncio.CancelledError:
                    raise
                except Exception as exc:
                    logger.error(f"Background training job failed for {clean_sop}: {exc}")
                    if sio.connected:
                        err_payload = {
                            "sop_name": clean_sop,
                            "status": "FAILED",
                            "epoch": 0,
                            "total_epochs": epochs,
                            "progress_pct": 0.0,
                            "box_loss": 0.0,
                            "cls_loss": 0.0,
                            "map50": 0.0,
                            "message": "Training job failed.",
                            "error": str(exc),
                        }
                        if request_id:
                            err_payload["request_id"] = request_id
                        await sio.emit("training_progress", err_payload)
                finally:
                    async with _training_lock:
                        if _active_training_tasks.get(clean_sop) is asyncio.current_task():
                            _active_training_tasks.pop(clean_sop, None)

            if sio.connected:
                queued_payload: dict[str, Any] = {
                    "sop_name": clean_sop,
                    "status": "QUEUED",
                    "epoch": 0,
                    "total_epochs": epochs,
                    "progress_pct": 0.0,
                    "box_loss": 0.0,
                    "cls_loss": 0.0,
                    "map50": 0.0,
                    "message": "Training job queued.",
                    "error": None,
                }
                if request_id:
                    queued_payload["request_id"] = request_id
                await sio.emit("training_progress", queued_payload)

            _active_training_tasks[clean_sop] = asyncio.create_task(_run_job())
    except Exception as exc:
        logger.error(f"start_training rejected: {exc}")
        if sio.connected:
            fail_payload: dict[str, Any] = {
                "sop_name": raw_sop,
                "status": "FAILED",
                "epoch": 0,
                "total_epochs": 0,
                "progress_pct": 0.0,
                "box_loss": 0.0,
                "cls_loss": 0.0,
                "map50": 0.0,
                "message": "Training job rejected.",
                "error": str(exc),
            }
            if request_id:
                fail_payload["request_id"] = request_id
            await sio.emit("training_progress", fail_payload)


@sio_on('request_training_status')
@sio_on('training_status')
async def on_request_training_status(data: dict):
    """Return latest persisted training progress and log tail for an SOP."""
    raw_sop = data.get("sop_name") if isinstance(data, dict) else None
    request_id = data.get("request_id") if isinstance(data, dict) else None
    try:
        clean_sop = validate_sop_name(raw_sop)
        status_data = await asyncio.to_thread(_read_training_status, clean_sop)
        if request_id:
            status_data["request_id"] = request_id
        if sio.connected:
            await sio.emit("training_progress", status_data)
    except Exception as exc:
        logger.error(f"request_training_status failed: {exc}")
        if sio.connected:
            err_payload: dict[str, Any] = {
                "sop_name": raw_sop,
                "status": "FAILED",
                "error": str(exc),
                "message": "Invalid training status request.",
            }
            if request_id:
                err_payload["request_id"] = request_id
            await sio.emit("training_progress", err_payload)


@sio_on('extract_face')
async def on_extract_face(data: dict):
    """
    Extract face embedding from an uploaded image.
    Payload: { "request_id": str, "image_b64": str }
    Response: { "request_id": str, "embedding": list[float] | None, "error": str | None }
    """
    request_id = data.get("request_id", "")
    image_b64 = data.get("image_b64", "")

    if not image_b64:
        if sio.connected:
            await sio.emit("extract_face_result", {
                "request_id": request_id,
                "embedding": None,
                "error": "No image provided"
            })
        return

    loop = asyncio.get_running_loop()

    def _process_image(b64: str):
        from .enrollment_image import decode_enrollment_image
        if not face_engine.is_loaded():
            raise RuntimeError('Face model unavailable; check AI engine health')
        return face_engine.extract_embedding(decode_enrollment_image(b64))

    try:
        embedding = await loop.run_in_executor(None, _process_image, image_b64)
        if sio.connected:
            await sio.emit("extract_face_result", {
                "request_id": request_id,
                "embedding": embedding,
                "error": None if embedding else "No face detected or extraction failed"
            })
    except Exception as e:
        logger.error(f"Extract face error: {e}")
        if sio.connected:
            await sio.emit("extract_face_result", {
                "request_id": request_id,
                "embedding": None,
                "error": str(e)
            })


@sio_on('test_stream')
async def on_test_stream(data: dict):
    """
    Quick RTSP reachability test — called by backend when the user clicks
    'Test Connection' in the camera calibration UI.

    Payload:  { "request_id": str, "rtsp_url": str }
    Response: { "request_id": str, "ok": bool, "message": str,
                "resolution": [w, h] | null, "fps": float | null }
    """
    request_id = data.get("request_id", "") if isinstance(data, dict) else ""
    rtsp_url = data.get("rtsp_url", "") if isinstance(data, dict) else ""

    if not rtsp_url or not isinstance(rtsp_url, str) or not rtsp_url.strip():
        if sio.connected:
            await sio.emit("stream_test_result", {
                "request_id": request_id,
                "ok": False,
                "message": "No RTSP URL provided.",
                "resolution": None,
                "fps": None,
            })
        return

    loop = asyncio.get_running_loop()

    def _probe(url: str):
        import cv2 as _cv2
        cap = open_ffmpeg_capture(url, timeout_ms=3000)
        if cap is None or not cap.isOpened():
            if cap is not None:
                cap.release()
            return False, "Cannot open stream — check URL, credentials, and network.", None, None
        try:
            ret, frame = cap.read()
            if not ret or frame is None:
                return False, "Connected but no frame received — camera may be offline.", None, None
            h, w = frame.shape[:2]
            fps = cap.get(_cv2.CAP_PROP_FPS)
            return True, "Connection successful.", [w, h], round(fps, 1)
        finally:
            cap.release()

    try:
        ok, message, resolution, fps = await asyncio.wait_for(
            loop.run_in_executor(None, _probe, rtsp_url),
            timeout=8.0,
        )
    except asyncio.TimeoutError:
        ok, message, resolution, fps = False, "Connection timed out (>8s). Verify the IP and RTSP path.", None, None
    except Exception:
        ok, message, resolution, fps = False, 'Stream verification failed.', None, None

    if sio.connected:
        await sio.emit("stream_test_result", {
            "request_id": request_id,
            "ok": ok,
            "message": message,
            "resolution": resolution,
            "fps": fps,
        })
    logger.info("Stream test completed: ok=%s", ok)


@sio_on('sync_zones')
async def on_sync_zones(data: dict):
    """Push updated zone list to a running camera task without restarting it.

    Payload: { "camera_id": str, "zones": list }
    """
    camera_id = data.get("camera_id") if isinstance(data, dict) else None
    zones = data.get("zones", []) if isinstance(data, dict) else []
    if camera_id and camera_id in active_camera_configs:
        active_camera_configs[camera_id]["zones"] = list(zones)
    if camera_id and camera_id in active_wrongway_detectors:
        active_wrongway_detectors[camera_id].update_lines(zones)
    if camera_id and camera_id in active_intrusion_detectors:
        active_intrusion_detectors[camera_id].update_zones(zones)
        logger.info(f"Camera {camera_id}: zones live-updated ({len(zones)} zone(s))")
    else:
        logger.warning(f"sync_zones: camera {camera_id} not found in active tasks")


@sio_on('clip_search')
async def on_clip_search(data: dict):
    """Natural language video search.

    Payload: { "request_id": str, "query": str }
    Response: { "request_id": str, "results": [...] }
    """
    request_id = data.get("request_id", "")
    query = data.get("query", "")
    if not query:
        if sio.connected:
            await sio.emit("clip_search_result", {
                "request_id": request_id, "results": [], "error": "No query provided"
            })
        return

    loop = asyncio.get_running_loop()
    results = await loop.run_in_executor(None, clip_search.search, query)
    stats = await loop.run_in_executor(None, clip_search.get_index_stats)
    if sio.connected:
        await sio.emit("clip_search_result", {
            "request_id": request_id,
            "results": results,
            "stats": stats,
        })
    logger.info(f"CLIP search '{query}': {len(results)} results")


@sio_on('request_forecast')
async def on_request_forecast(data: dict):
    """Generate predictive forecasts.

    Payload: { "request_id": str, "camera_id"?: str }
    Response: { "request_id": str, "forecast": [...], "anomalies": [...], "stats": {...} }
    """
    request_id = data.get("request_id", "")
    camera_id = data.get("camera_id")

    loop = asyncio.get_running_loop()
    forecast = await loop.run_in_executor(None, forecast_engine.forecast, camera_id)
    anomalies = await loop.run_in_executor(None, forecast_engine.get_anomalies, camera_id)
    stats = await loop.run_in_executor(None, forecast_engine.get_stats, camera_id)

    if sio.connected:
        await sio.emit("forecast_result", {
            "request_id": request_id,
            "forecast": forecast,
            "anomalies": anomalies,
            "stats": stats,
        })
    logger.info(f"Forecast generated: {len(forecast)} predictions, {len(anomalies)} anomalies")


async def health_heartbeat():
    """Emit periodic camera_status heartbeat for all active streams."""
    while True:
        for cam_id in list(active_streams.keys()):
            if sio.connected and not cam_id.endswith(":record"):
                stream = active_streams.get(cam_id)
                await sio.emit('camera_status', {'camera_id': cam_id, 'status': 'ONLINE' if stream and stream.is_online else 'OFFLINE'})
        if sio.connected:
            selected_models = [m for cid in camera_manager.ids() if (m := active_camera_detectors.get(cid)) is not None] or [detector]
            object_loaded = bool(selected_models) and all(getattr(model, "is_loaded", lambda: False)() for model in selected_models)
            object_error = ('MODEL_UNAVAILABLE' if not object_loaded else
                            next((getattr(model, 'last_error', None) for model in selected_models if getattr(model, 'last_error', None)), None))
            if weapon_specialist is not None and weapon_specialist.last_error:
                object_error = weapon_specialist.last_error
            if fire_specialist is not None and fire_specialist.last_error:
                object_error = fire_specialist.last_error
            await sio.emit('engine_health', {
                'object_detection': {'loaded': object_loaded, 'error': object_error},
                'face_recognition': {'loaded': face_engine.is_loaded(), 'error': face_engine.last_error, 'model': face_engine.model_name},
                'person_reid': {'loaded': reid_engine.is_loaded(), 'error': reid_engine.last_error, 'model': reid_engine.model_name},
            })
            if object_loaded and not object_error and os.getenv('ENGINE_HEALTH_FILE'):
                try:
                    await asyncio.to_thread(Path(os.environ['ENGINE_HEALTH_FILE']).touch)
                except OSError:
                    logger.warning('Engine health marker unavailable')
        await asyncio.sleep(30)


async def ensure_connected():
    """Initial connection to the backend Socket.IO gateway.

    Built-in reconnection handles drops automatically after the first connect.
    This coroutine just establishes the initial connection with a retry loop.
    """
    while True:
        if sio.connected:
            # Already connected — built-in reconnection handles any drops.
            await asyncio.sleep(10)
            continue
        try:
            await asyncio.wait_for(
                sio.connect(
                    BACKEND_WS_URL,
                    socketio_path="/socket.io",
                    transports=["websocket"],
                    headers={"x-ai-engine-key": AI_ENGINE_KEY},
                ),
                timeout=10,
            )
            # Successfully connected — sleep; reconnection library takes over on drop
            await asyncio.sleep(10)
        except asyncio.TimeoutError:
            logger.error("WebSocket connect timed out — retrying in 5s")
            await asyncio.sleep(5)
        except Exception as e:
            logger.error(f"WebSocket connect failed: {e} ─ retrying in 5s")
            await asyncio.sleep(5)


async def process_camera(camera: dict):
    """
    Dedicated processing loop for a single camera.
    Runs detection, tracking, intrusion, and face recognition.
    """
    _ensure_executors()
    camera_id = camera["id"]
    rtsp_url = camera.get("rtsp_url", "")
    # 🐦 Frigate dual-stream: use low-res stream for AI, high-res for recording
    detect_url = camera.get("detect_url") or rtsp_url
    record_url = camera.get("record_url") or rtsp_url
    sop_name = camera.get("sop_name")
    camera_detector = None
    camera_weapon_specialist = None
    camera_fire_specialist = None
    fire_negative_detector = None
    model_path = None
    last_loaded_model_name = None
    # Continuous bounded scanning. Actual latency depends on capture, inference and verification.
    continuous_scan = True
    active_cam_count = max(len(camera_manager.ids()), 1)
    target_active_fps = 16.0 if active_cam_count == 1 else (14.0 if active_cam_count <= 3 else 10.0)
    idle_scan_interval = 0.08

    schedule = InferenceSchedule(
        fps=float(os.getenv("PROCESS_FPS", str(target_active_fps))),
        idle_interval=float(os.getenv("IDLE_SCAN_INTERVAL", str(idle_scan_interval))),
        continuous=continuous_scan,
    )
    metrics_started = time.monotonic()
    metrics_count = 0
    metrics_inference_ms = 0.0
    last_auxiliary_run = float('-inf')
    last_person_count = float('-inf')
    last_ppe_run = float('-inf')
    last_recording_triggered = float('-inf')
    last_track_detection_emitted: dict[str, float] = {}
    last_threat_alert_time: dict[str, float] = {}
    recent_threat_boxes: dict[str, tuple[dict, float]] = {}
    enrichment = BackgroundAnalysis()
    collection = BackgroundAnalysis()
    # 🐦 Privacy masks: normalised rectangles blacked-out before inference
    tracker = ObjectTracker()
    weapon_gate = WeaponGate()
    fire_gate = FireGate()
    intrusion_detector = IntrusionDetector()
    collector = DataCollector(sop_name=sop_name or "default")
    # 🐦 Frigate Phase-3: prevents stationary objects (parked car, package)
    # from being re-detected as new events on every frame.
    stationary_classifier = StationaryMotionClassifier()
    # ── Per-camera advanced AI analyzers ──────────────────────────────────
    congestion_detector = CongestionDetector()
    ppm_val = camera.get("pixels_per_meter")
    speed_limit_val = camera.get("speed_limit_kmh")
    speed_estimator = SpeedEstimator(SpeedConfig(
        pixels_per_meter=float(ppm_val) if ppm_val is not None else None,
        speed_limit_kmh=float(speed_limit_val) if speed_limit_val is not None else 50.0,
    ))
    wrongway_detector = WrongWayDetector()
    fall_detector = FallDetector()
    fight_detector = FightDetector()
    ppe_detector = PPEDetector()
    sop_config = model_registry.get_sop_config(sop_name)
    # Tracks whether last inference frame contained threat-class objects.
    # When True we bypass motion gating so threats are never missed.
    _last_frame_had_threat: bool = False
    # Number of frames with zero centroid movement before a track is
    # considered "stationary" and handed off to the motion classifier.
    STATIONARY_FRAMES = int(os.getenv("STATIONARY_FRAMES", "50"))
    # Weapon & threat COCO/YOLO-World classes — includes weapons, fire, and blades
    THREAT_CLASSES = frozenset([
        'knife', 'weapon', 'handgun', 'gun',
        'pistol', 'rifle', 'firearm', 'sword',
        'blade', 'dagger', 'machete',
        'fire', 'flame', 'smoke',
    ])

    # Sync zones and directional lines from the camera payload received from backend
    zones = active_camera_configs.get(camera_id, camera).get("zones", [])
    if zones:
        intrusion_detector.update_zones(zones)
        logger.info(f"Camera {camera_id}: loaded {len(zones)} intrusion zone(s)")
    wrongway_lines = camera.get("wrong_way_lines") or camera.get("lines") or zones
    if wrongway_lines:
        wrongway_detector.update_lines(wrongway_lines)

    # Register so live zone updates can be pushed without restarting this task
    active_intrusion_detectors[camera_id] = intrusion_detector
    active_wrongway_detectors[camera_id] = wrongway_detector

    logger.info(f"Starting processing for camera {camera_id} SOP={sop_name or 'default'}")

    # 🐦 Frigate dual-stream: detect on low-res, keep record stream separate; never fall back to host webcam 0.
    stream = StreamHandler(source=detect_url)
    active_streams[camera_id] = stream
    motion = MotionDetector()   # Frigate-style: skip YOLO when nothing moves (disabled while continuous_scan=True)

    try:
        stream.start()
    except Exception:
        logger.error(f"Camera {camera_id}: stream start failed; capture unavailable")

    # The processing loop reports offline until real frames arrive.

    consecutive_errors = 0
    max_errors = 10
    last_status: str | None = None  # track last emitted status to avoid spamming
    status_report_interval = 5     # emit status every N seconds (5s for responsive UI)
    last_status_report = float('-inf')
    last_tracked_for_display: list = []  # latest detections for annotation
    last_detection_masks = None
    last_inference_sequence = -1
    prev_masks = [dict(m) for m in active_camera_configs.get(camera_id, camera).get("privacy_masks", [])]

    loop = asyncio.get_running_loop()

    async def _drain_background_workers():
        """Consume completed background collection/enrichment results even during stalls."""
        collection.result()
        completed = enrichment.result()
        if completed is None:
            return
        current_masks = active_camera_configs.get(camera_id, camera).get('privacy_masks', [])
        if stream.is_online and completed[0] == current_masks and sio.connected:
            _, source_time, faces, plates, identities = completed
            for face in faces:
                await sio.emit("face_event", {
                    "camera_id": camera_id, "person_id": face.get("person_id"),
                    "person_name": face.get("person_name"), "is_known": face["is_known"],
                    "confidence": float(face["confidence"]),
                    "quality_ok": face.get('quality_ok', False),
                    "confirmed": face.get('confirmed', False),
                    "alert_enabled": face.get('alert_enabled', False),
                    "alert_message": face.get('alert_message'),
                    "timestamp": source_time,
                })
            for evt in plates:
                await sio.emit('plate_detected', {**evt, 'camera_id': camera_id, 'timestamp': source_time})
            for evt in identities:
                await sio.emit('reid_match', {**evt, 'camera_id': camera_id, 'timestamp': source_time})

    def _reset_privacy_state():
        nonlocal weapon_gate, fire_gate, last_tracked_for_display
        weapon_gate = WeaponGate()
        fire_gate = FireGate()
        tracker.reset()
        recent_threat_boxes.clear()
        last_tracked_for_display = []

    # Shared JPEG encoder — runs in executor, decoupled from detection loop
    def _encode_and_emit_frame(f, dets, masks):
        if f is None or f.size == 0:
            return None
        import base64 as _b64
        import cv2 as _cv2e
        annotated = f.copy()

        for d in dets:
            bbox = d.get("smooth_box", d.get("box", d.get("bbox")))
            if bbox and len(bbox) == 4:
                x1, y1, x2, y2 = [int(v) for v in bbox]
                obj_type = str(d.get('object_type', '?')).lower()
                person_name = d.get('person_name') or d.get('name')
                conf = float(d.get('confidence', 0))

                is_fire = obj_type in FIRE_LABELS and d.get('fire_verified') is True
                is_weapon = obj_type == 'weapon' and d.get('weapon_verified') is True
                is_threat = is_fire or is_weapon or any(w in obj_type for w in ['fight', 'fall', 'intrusion'])

                if is_fire:
                    color = (0, 69, 255)  # Fiery Orange-Red (BGR)
                    thickness = 3
                    display_text = d.get('display_name') or d.get('object_type', '?').title()
                    label = f"🔥 {display_text.upper()}: {conf:.0%}"
                elif is_weapon:
                    color = (0, 0, 255)  # Bright Red
                    thickness = 3
                    label = f"POSSIBLE WEAPON - REVIEW {conf:.0%}"
                elif is_threat:
                    color = (0, 0, 255)  # Bright Red
                    thickness = 3
                    label = f"ALERT: {d.get('object_type', '?').upper()} {conf:.0%}"
                elif person_name:
                    color = (0, 255, 255)  # Bright Yellow/Cyan
                    thickness = 3
                    label = f"★ {person_name.upper()} ({conf:.0%})"
                else:
                    color = (0, 255, 80)  # Emerald Green default
                    thickness = 2
                    label = f"{d.get('object_type', '?')} {conf:.0%}"

                _cv2e.rectangle(annotated, (x1, y1), (x2, y2), color, thickness)

                # Draw high-visibility filled label banner background directly above box
                font_scale = 0.6 if person_name or is_threat else 0.5
                font_thick = 2 if person_name or is_threat else 1
                (tw, th), baseline = _cv2e.getTextSize(label, _cv2e.FONT_HERSHEY_SIMPLEX, font_scale, font_thick)
                banner_y1 = max(y1 - th - 12, 0)
                banner_y2 = max(y1, th + 12)
                _cv2e.rectangle(annotated, (x1, banner_y1), (x1 + tw + 14, banner_y2), color, -1)
                text_color = (255, 255, 255) if (is_threat or is_fire or is_weapon) else (0, 0, 0)
                _cv2e.putText(annotated, label, (x1 + 6, banner_y2 - 6),
                              _cv2e.FONT_HERSHEY_SIMPLEX, font_scale, text_color, font_thick, _cv2e.LINE_AA)

        annotated = apply_privacy_masks(annotated, masks)
        if annotated is None or getattr(annotated, "size", 0) == 0:
            return None
        # Resize to 640px wide for preview encoding.
        h, w = annotated.shape[:2]
        if w > 640:
            scale = 640 / w
            annotated = _cv2e.resize(annotated, (640, max(1, int(h * scale))))
        ok, buf = _cv2e.imencode('.jpg', annotated, [_cv2e.IMWRITE_JPEG_QUALITY, 45])
        if not ok or buf is None:
            return None
        return _b64.b64encode(buf).decode('utf-8')

    # Dedicated Live Stream Publisher Task (runs on stream_executor, decoupled from YOLO)
    async def _stream_publisher():
        last_sequence = -1
        while True:
            try:
                if stream.is_online and sio.connected:
                    f, sequence = stream.get_frame_with_sequence()
                    if f is not None and f.size > 0 and sequence != last_sequence:
                        masks = active_camera_configs.get(camera_id, camera).get("privacy_masks", [])
                        _f_snap = f
                        _d_snap = list(last_tracked_for_display) if masks == last_detection_masks else []
                        jpeg_b64 = await loop.run_in_executor(
                            stream_executor, _encode_and_emit_frame, _f_snap, _d_snap, masks
                        )
                        if jpeg_b64 and masks == active_camera_configs.get(camera_id, camera).get("privacy_masks", []):
                            await sio.emit("frame", {"camera_id": camera_id, "data": jpeg_b64})
                            last_sequence = sequence
                await asyncio.sleep(0.05)  # Fluid 20 FPS streaming
            except asyncio.CancelledError:
                break
            except Exception as pub_err:
                logger.error(f"Stream publisher error: {pub_err}")
                await asyncio.sleep(0.1)

    publisher_task = asyncio.create_task(_stream_publisher())

    try:
        while True:
            try:
                await _drain_background_workers()

                # ── Camera status heartbeat ──────────────────────────────────────
                now = time.monotonic()
                current_status = "ONLINE" if stream.is_online else "OFFLINE"
                if current_status != last_status or (now - last_status_report) >= status_report_interval:
                    if sio.connected:
                        await sio.emit("camera_status", {
                            "camera_id": camera_id,
                            "status": current_status,
                        })
                    last_status = current_status
                    last_status_report = now

                # ── Skip inference when stream is offline ────────────────────────
                if not stream.is_online:
                    motion.calibrating = True
                    await asyncio.sleep(1)
                    continue

                if camera_detector is None:
                    camera_detector, model_path = await get_camera_detector(sop_name, camera_id=camera_id)
                    # Respect explicitly selected custom detectors; keep FireSpecialist active on fire_smoke SOP.
                    camera_weapon_specialist = weapon_specialist if 'world' in str(model_path).lower() else None
                    camera_fire_specialist = fire_specialist if (
                        fire_specialist is not None and ('world' in str(model_path).lower() or _is_fire_sop(sop_name))
                    ) else None
                    fire_negative_detector = camera_detector if ('world' in str(model_path).lower() or not detector.is_loaded()) else detector
                    active_camera_detectors[camera_id] = camera_detector
                    last_loaded_model_name = camera_detector.model_name
                    logger.info("Camera %s model=%s continuous_scan=%s", camera_id, model_path, continuous_scan)
                elif getattr(camera_detector, "model_name", None) != last_loaded_model_name:
                    model_path = camera_detector.model_name
                    last_loaded_model_name = model_path
                    sop_config = model_registry.get_sop_config(sop_name)
                    camera_weapon_specialist = weapon_specialist if 'world' in str(model_path).lower() else None
                    camera_fire_specialist = fire_specialist if (
                        fire_specialist is not None and ('world' in str(model_path).lower() or _is_fire_sop(sop_name))
                    ) else None
                    fire_negative_detector = camera_detector if ('world' in str(model_path).lower() or not detector.is_loaded()) else detector

                frame, sequence = stream.get_frame_with_sequence()
                if frame is None or sequence == last_inference_sequence:
                    await asyncio.sleep(0.01)
                    continue
                last_inference_sequence = sequence

                zones = active_camera_configs.get(camera_id, camera).get("zones", [])
                masks = [dict(m) for m in active_camera_configs.get(camera_id, camera).get("privacy_masks", [])]
                if masks != prev_masks:
                    _reset_privacy_state()
                    prev_masks = masks

                frame = await asyncio.to_thread(apply_privacy_masks, frame, masks)
                if frame is None or getattr(frame, "size", 0) == 0:
                    await asyncio.sleep(0.01)
                    continue

                # ── Motion gating (skipped while continuous_scan=True) ───────────
                if continuous_scan:
                    has_active_activity = True
                else:
                    motion_boxes = await loop.run_in_executor(inference_executor, motion.detect_from_bgr, frame)
                    has_human_or_hand = any(d.get('object_type') in ('person', 'hand') for d in last_tracked_for_display)
                    has_active_activity = bool(motion_boxes) or _last_frame_had_threat or bool(last_tracked_for_display) or has_human_or_hand
                    if not schedule.due(time.monotonic(), has_active_activity, _last_frame_had_threat):
                        await asyncio.sleep(0.005)
                        continue
                if continuous_scan and not schedule.due(time.monotonic(), True, _last_frame_had_threat):
                    await asyncio.sleep(0.005)
                    continue

                # ── YOLO inference at 640px ──────────────────────────────────────
                fh, fw = frame.shape[:2]
                yolo_w = 640
                yolo_h = max(1, int(fh * (yolo_w / max(fw, 1))))
                import cv2 as _cv2_yolo
                resized_frame = await loop.run_in_executor(inference_executor, _cv2_yolo.resize, frame, (yolo_w, yolo_h))

                inference_started = time.monotonic()
                schedule.started(inference_started)
                raw_detections = await loop.run_in_executor(
                    inference_executor, detect_candidates, camera_detector, camera_weapon_specialist, resized_frame
                )
                metrics_count += 1
                metrics_inference_ms += (time.monotonic() - inference_started) * 1000
                metrics_elapsed = time.monotonic() - metrics_started
                if metrics_elapsed >= 10:
                    logger.info("Camera %s model=%s inference_fps=%.2f mean_inference_ms=%.1f error=%s",
                                camera_id, model_path, metrics_count / metrics_elapsed,
                                metrics_inference_ms / metrics_count, camera_detector.last_error)
                    metrics_started = time.monotonic()
                    metrics_count = 0
                    metrics_inference_ms = 0.0
                if masks != active_camera_configs.get(camera_id, camera).get("privacy_masks", []):
                    _reset_privacy_state()
                    continue

                # Map boxes back to original resolution with 1px minimum size clamp
                scale_x = fw / yolo_w
                scale_y = fh / yolo_h
                for d in raw_detections:
                    if 'box' in d:
                        x1, y1, x2, y2 = d['box']
                        sx1 = max(0, min(fw - 1, int(x1 * scale_x)))
                        sy1 = max(0, min(fh - 1, int(y1 * scale_y)))
                        sx2 = max(sx1 + 1, min(fw, int(x2 * scale_x)))
                        sy2 = max(sy1 + 1, min(fh, int(y2 * scale_y)))
                        d['box'] = [sx1, sy1, sx2, sy2]

                # Verify fresh native-resolution crops BEFORE tracking, UI, rules or persistence.
                raw_detections = await loop.run_in_executor(
                    inference_executor, add_fire_candidates, frame, raw_detections, camera_fire_specialist, fire_negative_detector
                )
                if (
                    _is_fire_sop(sop_name)
                    and fire_negative_detector is not None
                    and fire_negative_detector is not camera_detector
                    and any(d.get('object_type') in FIRE_LABELS for d in raw_detections)
                ):
                    neg_full = await loop.run_in_executor(inference_executor, fire_negative_detector.detect, resized_frame)
                    for nd in neg_full:
                        if str(nd.get('object_type', '')).lower() in {n.lower() for n in FIRE_NEGATIVES} and 'box' in nd:
                            x1, y1, x2, y2 = nd['box']
                            sx1 = max(0, min(fw - 1, int(x1 * scale_x)))
                            sy1 = max(0, min(fh - 1, int(y1 * scale_y)))
                            sx2 = max(sx1 + 1, min(fw, int(x2 * scale_x)))
                            sy2 = max(sy1 + 1, min(fh, int(y2 * scale_y)))
                            raw_detections.append({**nd, 'box': [sx1, sy1, sx2, sy2]})

                raw_detections = await loop.run_in_executor(
                    inference_executor, weapon_gate.filter, frame, raw_detections, time.monotonic(),
                    (lambda image, det: camera_weapon_specialist.crosscheck(image, det, camera_detector))
                    if camera_weapon_specialist is not None else camera_detector.crosscheck_weapon
                )
                raw_detections = await loop.run_in_executor(
                    inference_executor, fire_gate.filter, frame, raw_detections, time.monotonic(),
                    (lambda image, det: camera_fire_specialist.crosscheck(image, det, fire_negative_detector)
                     if det.get('fire_specialist') and camera_fire_specialist is not None
                     else camera_detector.crosscheck_fire(image, det, negative_detector=fire_negative_detector))
                )
                if metrics_elapsed >= 10:
                    logger.info('Camera %s fire verification=%s', camera_id, fire_gate.stats)
                    logger.info('Camera %s weapon verification=%s checked_pipeline_ms=%.1f', camera_id,
                                weapon_gate.stats, (time.monotonic()-inference_started)*1000)
                if masks != active_camera_configs.get(camera_id, camera).get("privacy_masks", []):
                    _reset_privacy_state()
                    continue
                tracked = tracker.update(raw_detections)

                if camera.get('count_enabled', True) and sio.connected and not camera_detector.last_error and time.monotonic() - last_person_count >= 5:
                    await sio.emit('person_count', {
                        'camera_id': camera_id,
                        'count': sum(1 for d in raw_detections if d.get('object_type') == 'person'),
                        'timestamp': datetime.now(timezone.utc).isoformat(),
                    })
                    last_person_count = time.monotonic()

                # ── Stationary motion classification (offloaded off event loop) ──
                visible_tracked, active_track_ids = await loop.run_in_executor(
                    inference_executor,
                    lambda: stationary_classifier.update(
                        tracked,
                        frame,
                        zones=zones,
                        stationary_frames=STATIONARY_FRAMES,
                        threat_classes=THREAT_CLASSES,
                    ),
                )

                # ── Threat detection & persistence buffer ────────────────────────
                custom_target = (sop_config.get('target_class') or '').lower() if sop_config else ''
                frame_threats = [
                    d for d in visible_tracked
                    if d.get('object_type', '').lower() in THREAT_CLASSES or (
                        custom_target and (
                            d.get('object_type', '').lower() == custom_target or
                            custom_target in d.get('raw_label', '').lower()
                        )
                    )
                ]
                _last_frame_had_threat = bool(frame_threats)

                now = time.monotonic()
                for td in frame_threats:
                    t_name = td.get('object_type', '').lower()
                    if t_name in FIRE_LABELS:
                        continue  # Fire overlays require fresh corroboration, not a cached box.
                    recent_threat_boxes[t_name] = (dict(td), now + 2.0)

                active_persistent_threats = []
                expired_threat_keys = []
                for tk, (box_det, expiry) in list(recent_threat_boxes.items()):
                    if now < expiry:
                        if not any(d.get('object_type', '').lower() == tk for d in visible_tracked):
                            active_persistent_threats.append(box_det)
                    else:
                        expired_threat_keys.append(tk)
                for tk in expired_threat_keys:
                    recent_threat_boxes.pop(tk, None)

                # Instantly update display overlay for stream publisher with zero flicker
                last_tracked_for_display = list(visible_tracked) + active_persistent_threats
                last_detection_masks = masks

                # ── Verified threats first; the 2s cooldown only deduplicates repeats
                if sio.connected:
                    for threat_det in frame_threats:
                        threat_type = threat_det.get('object_type', 'weapon').upper()
                        is_fire_threat = threat_type.lower() in FIRE_LABELS
                        is_weapon_threat = threat_type in ('WEAPON', 'KNIFE', 'GUN', 'BAT', 'PISTOL', 'RIFLE') or threat_det.get('object_type') == 'weapon'

                        is_custom_sop = bool(
                            sop_config and sop_config.get('sop_name') not in ('weapon_detection', 'fire_smoke', 'fire', 'general_detection', 'default', None)
                            and not is_fire_threat
                            and not is_weapon_threat
                            and (
                                (sop_config.get('target_class') or '').lower() in threat_det.get('object_type', '').lower()
                                or (sop_config.get('target_class') or '').lower() in threat_det.get('raw_label', '').lower()
                            )
                        )

                        if is_custom_sop and sop_config:
                            alert_type = f"{sop_config.get('sop_name', 'CUSTOM').upper()}_ALERT"
                            obj_type = (sop_config.get('target_class') or threat_det.get('object_type', 'CUSTOM')).upper()
                            alert_title = sop_config.get('alert_title') or f"⚠️ {sop_config.get('title', 'SOP').upper()} DETECTED"
                            raw_msg = sop_config.get('alert_message') or f"SOP Violation detected on camera {camera_id}"
                            msg = raw_msg.replace('{camera_id}', str(camera_id))
                            severity = sop_config.get('alert_severity', 'HIGH')
                        elif is_fire_threat and threat_det.get('fire_verified') is True:
                            alert_type = 'FIRE_DETECTED'
                            obj_type = threat_type
                            alert_title = f"POSSIBLE {threat_type} — REVIEW REQUIRED"
                            msg = f"Possible {threat_type.lower()} on camera {camera_id}; model, crop and temporal checks passed. Human review required."
                            severity = 'CRITICAL'
                        elif is_weapon_threat and threat_det.get('weapon_verified') is True:
                            alert_type = 'WEAPON_DETECTED'
                            obj_type = 'WEAPON'
                            alert_title = 'POSSIBLE WEAPON — REVIEW REQUIRED'
                            msg = f"Possible weapon on camera {camera_id}; repeated-frame and crop checks passed. Human review required."
                            severity = 'CRITICAL'
                        else:
                            continue

                        threat_family = weapon_family(threat_det) if is_weapon_threat else obj_type
                        threat_key = f"{camera_id}:{alert_type}:{threat_family}"
                        if (now - last_threat_alert_time.get(threat_key, float('-inf'))) >= 2.0:
                            last_threat_alert_time[threat_key] = now
                            await sio.emit("threat_alert", {
                                "camera_id": camera_id,
                                "alert_type": alert_type,
                                "alert_title": alert_title,
                                "object_type": obj_type,
                                "raw_threat": threat_det.get("raw_label", threat_type.lower()),
                                "threat_family": threat_family,
                                "confidence": float(threat_det.get('confidence', 0)),
                                "box": threat_det.get('smooth_box', threat_det.get('box')),
                                "timestamp": datetime.now(timezone.utc).isoformat(),
                                "severity": severity,
                                "message": msg,
                                "sop_name": sop_name,
                                "weapon_verified": threat_det.get('weapon_verified', False),
                                "fire_verified": threat_det.get('fire_verified', False),
                                "fire_verification": threat_det.get('fire_verification'),
                                "verification": threat_det.get('verification'),
                            })
                            logger.warning(f"THREAT ALERT: {obj_type} ({alert_type}) on camera {camera_id}: {msg}")

                # ── Fall detection ───────────────────────────────────────────────
                if visible_tracked:
                    for evt in fall_detector.analyze(visible_tracked):
                        if sio.connected:
                            fp = {
                                "camera_id": camera_id,
                                "track_id": evt["track_id"],
                                "event_type": "FALL_DETECTED",
                                "object_type": "FALL_DETECTED",
                                "severity": "HIGH",
                                "message": f"⚠️ PERSON FALLEN on camera {camera_id}",
                                "confidence": float(evt.get("confidence", 0)),
                                "angle_from_vertical": evt.get("angle_from_vertical"),
                                "timestamp": datetime.now(timezone.utc).isoformat(),
                            }
                            await sio.emit("safety_event", fp)
                            logger.warning(f"FALL DETECTED on camera {camera_id}")

                # ── Fight detection ──────────────────────────────────────────────
                if visible_tracked:
                    for evt in fight_detector.analyze(visible_tracked):
                        if sio.connected:
                            fgt = {
                                "camera_id": camera_id,
                                "track_ids": evt["track_ids"],
                                "event_type": "FIGHT_DETECTED",
                                "object_type": "FIGHT_DETECTED",
                                "severity": "CRITICAL",
                                "message": f"⚠️ FIGHT DETECTED on camera {camera_id}",
                                "confidence": float(evt.get("confidence", 0)),
                                "proximity_px": evt.get("proximity_px"),
                                "timestamp": datetime.now(timezone.utc).isoformat(),
                            }
                            await sio.emit("safety_event", fgt)
                            logger.warning(f"FIGHT DETECTED on camera {camera_id}")

                # ── Intrusion detection ──────────────────────────────────────────
                # Use raw instantaneous box and include keypoints/attributes so reach-in/hand intrusions alert immediately
                tracked_for_intrusion = [
                    {**d, "box": d.get("box", d.get("smooth_box"))} for d in visible_tracked
                ]
                intrusions = intrusion_detector.check(tracked_for_intrusion, frame_width=fw, frame_height=fh)
                for intr in intrusions:
                    if sio.connected:
                        await sio.emit("intrusion", {
                            "camera_id":   camera_id, "zone_id": intr.get("zone_id"),
                            "zone_name":   intr.get("zone_name"), "rule_type": intr.get("rule_type"),
                            "object_type": intr["object_type"], "confidence": float(intr.get("confidence", 0)),
                            "timestamp":   datetime.now(timezone.utc).isoformat(),
                        })

                # ── Emit detections (debounced to once every 10s per track) ──────
                if sio.connected:
                    for det in visible_tracked:
                        if det.get('object_type') == 'weapon' or det.get('object_type') in FIRE_LABELS:
                            continue  # One verified alert path, not a second generic-detection siren.
                        if float(det.get("confidence", 0)) < camera_detector.confidence:
                            continue  # Weak verification candidates are not routine alerts.
                        tid = str(det.get("track_id") or det["object_type"])
                        if (now - last_track_detection_emitted.get(tid, float('-inf'))) >= 10.0:
                            last_track_detection_emitted[tid] = now
                            await sio.emit("detection", {
                                "camera_id": camera_id,
                                "object_type": det["object_type"],
                                "confidence": float(det["confidence"]),
                                "track_id": det.get("track_id"),
                                "box": det.get("smooth_box", det.get("box")),
                                "timestamp": datetime.now(timezone.utc).isoformat(),
                            })

                # Keep disk I/O off the current and next critical inference pass.
                # Single-flight workers drop excess samples instead of queuing frames.
                collection.result()
                if collector.enabled:
                    collection.submit(collector.record, frame, raw_detections)

                # Trigger clip recording (debounced to at most once per 30s)
                if visible_tracked and sio.connected and (now - last_recording_triggered >= 30.0):
                    last_recording_triggered = now
                    await sio.emit("start_recording", {
                        "camera_id": camera_id,
                        "duration_sec": 30,
                        "trigger": visible_tracked[0]["object_type"],
                        "record_url": record_url,
                    })

                # Consume completed enrichment work without awaiting a slow model.
                await _drain_background_workers()
                if time.monotonic() - last_auxiliary_run >= (1.0 if camera.get('attendance_role', 'OFF') != 'OFF' else 2.5):
                    if enrichment.submit(analyze_enrichment, frame, [dict(d) for d in visible_tracked],
                                         camera_id, [dict(m) for m in masks], datetime.now(timezone.utc).isoformat(),
                                         stream.frame_count % 6 == 0, dict(active_camera_configs.get(camera_id, camera))):
                        last_auxiliary_run = time.monotonic()

                # ── Traffic congestion ───────────────────────────────────────────
                if zones and visible_tracked:
                    for evt in congestion_detector.analyze(visible_tracked, zones, fw, fh):
                        if sio.connected:
                            await sio.emit("congestion", {
                                "camera_id": camera_id, "zone_id": evt["zone_id"],
                                "zone_name": evt["zone_name"], "vehicle_count": evt["vehicle_count"],
                                "level": evt["level"], "timestamp": datetime.now(timezone.utc).isoformat(),
                            })

                # ── Speed estimation ─────────────────────────────────────────────
                if visible_tracked:
                    for evt in speed_estimator.update(visible_tracked):
                        if sio.connected:
                            await sio.emit("speed_violation", {
                                "camera_id": camera_id, "track_id": evt["track_id"],
                                "object_type": evt["object_type"], "speed_kmh": evt["speed_kmh"],
                                "speed_mph": evt["speed_mph"], "timestamp": datetime.now(timezone.utc).isoformat(),
                            })

                # ── Wrong-way detection ──────────────────────────────────────────
                if visible_tracked:
                    for evt in wrongway_detector.check(visible_tracked, fw, fh):
                        if sio.connected:
                            await sio.emit("wrong_way", {
                                "camera_id": camera_id, "track_id": evt["track_id"],
                                "object_type": evt["object_type"], "line_id": evt["line_id"],
                                "line_name": evt["line_name"], "timestamp": datetime.now(timezone.utc).isoformat(),
                            })

                # ── PPE compliance (throttled to 1Hz) ─────────────────────────────
                if visible_tracked and (time.monotonic() - last_ppe_run >= 1.0):
                    last_ppe_run = time.monotonic()
                    for evt in await loop.run_in_executor(None, ppe_detector.analyze, visible_tracked, frame):
                        if sio.connected:
                            await sio.emit("safety_event", {
                                "camera_id": camera_id, "track_id": evt["track_id"],
                                "event_type": "PPE_VIOLATION", "violations": evt.get("violations", []),
                                "confidence": float(evt.get("confidence", 0)),
                                "timestamp": datetime.now(timezone.utc).isoformat(),
                            })

                # ── Predictive forecasting ───────────────────────────────────────
                for det in visible_tracked:
                    forecast_engine.record_event(
                        camera_id=camera_id,
                        object_type=det.get("object_type", "unknown"),
                    )

                speed_estimator.cleanup(active_track_ids)
                wrongway_detector.cleanup(active_track_ids)
                fall_detector.cleanup(active_track_ids)
                fight_detector.cleanup(active_track_ids)
                ppe_detector.cleanup(active_track_ids)
                for tid in [k for k in last_track_detection_emitted if k not in active_track_ids]:
                    del last_track_detection_emitted[tid]

                consecutive_errors = 0
                # Yield 1ms so stream publisher + socket IO can fire between inferences
                await asyncio.sleep(0.001)

            except asyncio.CancelledError:
                logger.info(f"Camera {camera_id}: processing cancelled")
                break
            except Exception as e:
                consecutive_errors += 1
                logger.error(f"Camera {camera_id}: processing error #{consecutive_errors}: {e}")
                if consecutive_errors >= max_errors:
                    logger.critical(f"Camera {camera_id}: too many errors, pausing 30s")
                    await asyncio.sleep(30)
                    consecutive_errors = 0
                else:
                    await asyncio.sleep(1)
    finally:
        publisher_task.cancel()
        await asyncio.gather(publisher_task, return_exceptions=True)
        await enrichment.close()
        await collection.close()
        await asyncio.to_thread(cleanup_enrichment, camera_id)
        await asyncio.to_thread(stream.stop)
        if active_streams.get(camera_id) is stream:
            active_streams.pop(camera_id, None)
            active_intrusion_detectors.pop(camera_id, None)
            active_wrongway_detectors.pop(camera_id, None)
            active_camera_detectors.pop(camera_id, None)


async def main():
    global weapon_specialist, fire_specialist
    _ensure_executors()
    logger.info("Starting Madad Vision AI Engine...")
    specialist_path = os.getenv('WEAPON_MODEL_PATH')
    if specialist_path:
        # Fail startup clearly if explicitly configured weights are missing/tampered.
        weapon_specialist = await asyncio.to_thread(
            WeaponSpecialist, specialist_path, os.getenv('WEAPON_MODEL_SHA256'), detector.device)
        logger.info('Weapon specialist loaded on %s; temporal and lookalike verification enabled', detector.device)
    fire_path = os.getenv('FIRE_MODEL_PATH')
    if fire_path:
        fire_specialist = await asyncio.to_thread(
            FireSpecialist, fire_path, os.getenv('FIRE_MODEL_SHA256'), detector.device)
        logger.info('Fire specialist loaded on %s; native crops and unchanged evidence gate enabled', detector.device)
    connect_task = asyncio.create_task(ensure_connected())

    try:
        # Run forever — yield control so tasks and socket events can execute
        while True:
            await asyncio.sleep(3600)
    except (KeyboardInterrupt, asyncio.CancelledError):
        # asyncio.run() converts Ctrl+C → CancelledError injected into this coroutine.
        # KeyboardInterrupt is caught here only as a safety net.
        logger.info("Shutting down AI Engine...")
    finally:
        connect_task.cancel()
        if _heartbeat_task is not None:
            _heartbeat_task.cancel()
            await asyncio.gather(_heartbeat_task, return_exceptions=True)
        await asyncio.gather(connect_task, return_exceptions=True)
        async with _training_lock:
            training_tasks = list(_active_training_tasks.values())
            for task in training_tasks:
                task.cancel()
            if training_tasks:
                await asyncio.gather(*training_tasks, return_exceptions=True)
            _active_training_tasks.clear()
        await camera_manager.shutdown_all()
        for stream in active_streams.values():
            await asyncio.to_thread(stream.stop)
        active_intrusion_detectors.clear()
        active_wrongway_detectors.clear()
        await close_client(sio)
        _shutdown_executors()
        logger.info("AI engine stopped")


from .asgi import EngineApp

app = EngineApp(main)

if __name__ == "__main__":
    try:
        asyncio.run(main())
    except KeyboardInterrupt:
        # asyncio.run() itself forwards KeyboardInterrupt after cancelling the main task.
        # The finally block inside main() handles all cleanup — nothing extra needed here.
        pass
