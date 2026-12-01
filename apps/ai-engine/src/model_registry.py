"""
Model Registry for Madad Vision AI Engine.

Manages multiple fine-tuned YOLO models indexed by SOP name.
At runtime the detector can be hot-swapped to use a custom-trained model
without restarting the engine.

Directory layout:
    models/
        registry.json          ← maps sop_name → model_path + metadata
        yolov8n.pt             ← base model (already present)
        hardhat_required.pt    ← custom fine-tuned model for that SOP
        ...

Socket.IO events handled by the engine (backend can trigger these):
    request_model_swap  { sop_name: str }   → swap active model
    request_registry    {}                  → return registry snapshot
"""

import json
import logging
import os
import re
import tempfile
import threading
from pathlib import Path
from datetime import datetime, timezone

from .weapon_specialist import compute_file_sha256, verify_checkpoint_sha256

logger = logging.getLogger(__name__)

MODELS_DIR = Path(os.getenv("MODELS_DIR", "./models"))
REGISTRY_PATH = MODELS_DIR / "registry.json"
SOP_NAME_RE = re.compile(r"^[a-z0-9_-]{1,64}$")
_REGISTRY_LOCK = threading.RLock()


def validate_sop_name(sop_name: str | None) -> str:
    """Strictly validate an SOP identifier against ^[a-z0-9_-]{1,64}$."""
    if not isinstance(sop_name, str) or not SOP_NAME_RE.fullmatch(sop_name):
        raise ValueError(
            "Invalid sop_name: must match ^[a-z0-9_-]{1,64}$"
        )
    return sop_name


class ModelRegistry:
    """
    Lightweight on-disk registry that tracks:
    - Which .pt files are available
    - Which SOP each was trained for
    - When it was registered, its mAP50, training epochs, etc.
    - Custom SOP metadata: title, description, alert_title, alert_message, alert_severity, target_class
    - The currently active model path per SOP
    """

    def __init__(self):
        self._lock = threading.RLock()
        MODELS_DIR.mkdir(parents=True, exist_ok=True)
        self._data = self._load()

    def _get_lock(self) -> threading.RLock:
        lock = getattr(self, "_lock", None)
        if lock is None:
            lock = _REGISTRY_LOCK
        return lock

    # ------------------------------------------------------------------ #
    #  Public API                                                          #
    # ------------------------------------------------------------------ #

    def register(
        self,
        sop_name: str,
        model_path: str,
        map50: float | None = None,
        epochs: int | None = None,
        notes: str = "",
        title: str | None = None,
        description: str | None = None,
        alert_title: str | None = None,
        alert_message: str | None = None,
        alert_severity: str | None = None,
        target_class: str | None = None,
        sha256: str | None = None,
    ) -> None:
        """Add or update a model entry in the registry with custom SOP metadata and SHA-256."""
        clean_sop = validate_sop_name(sop_name)
        resolved_path = Path(model_path)
        digest = sha256.strip().lower() if isinstance(sha256, str) and sha256.strip() else None
        if resolved_path.is_file():
            if digest is not None:
                verify_checkpoint_sha256(resolved_path, digest)
            else:
                digest = compute_file_sha256(resolved_path)

        with self._get_lock():
            self._data[clean_sop] = {
                "sop_name": clean_sop,
                "model_path": str(model_path),
                "sha256": digest,
                "title": title or clean_sop.replace("_", " ").title(),
                "description": description or f"Specialized vision model for {clean_sop}",
                "alert_title": alert_title or f"⚠️ {clean_sop.replace('_', ' ').upper()} DETECTED",
                "alert_message": alert_message or f"{clean_sop.replace('_', ' ').title()} breach detected on camera {{camera_id}}",
                "alert_severity": alert_severity or "HIGH",
                "target_class": target_class or clean_sop,
                "map50": map50,
                "epochs": epochs,
                "notes": notes,
                "registered_at": datetime.now(timezone.utc).isoformat(),
            }
            self._save()
            alert_title_val = self._data[clean_sop]["alert_title"]
        logger.info(f"ModelRegistry: registered '{clean_sop}' → {model_path} (alert='{alert_title_val}')")

    def get_sop_config(self, sop_name: str | None) -> dict | None:
        """Retrieve SOP configuration including alert title, message, and target class."""
        if sop_name is None or sop_name == "":
            return None
        clean_sop = validate_sop_name(sop_name)
        if clean_sop == "weapon":
            clean_sop = "weapon_detection"

        with self._get_lock():
            if clean_sop in self._data:
                return dict(self._data[clean_sop])

        # Built-in fallback SOP profiles
        if clean_sop == "weapon_detection":
            return {
                "sop_name": "weapon_detection",
                "title": "General Weapon Detection",
                "description": "Unifies knife, bat, gun, blade, and rifle into single Weapon Detected alert",
                "alert_title": "⚠️ WEAPON DETECTED",
                "alert_message": "Weapon detected on camera {camera_id}. Immediate response required.",
                "alert_severity": "CRITICAL",
                "target_class": "weapon",
            }
        if clean_sop in ("hardhat_required", "ppe"):
            return {
                "sop_name": "hardhat_required",
                "title": "PPE & Hardhat Compliance",
                "description": "Enforces PPE safety protocols requiring hard hats and high-vis vests",
                "alert_title": "⚠️ PPE SAFETY VIOLATION",
                "alert_message": "Personnel missing required safety equipment on camera {camera_id}",
                "alert_severity": "MEDIUM",
                "target_class": "hardhat",
            }
        if clean_sop in ("fire_smoke", "fire"):
            return {
                "sop_name": "fire_smoke",
                "title": "Fire & Smoke Early Hazard Warning",
                "description": "Identifies early smoke plumes, embers, and open flames",
                "alert_title": "🔥 FIRE / HAZARD DETECTED",
                "alert_message": "Fire or smoke hazard detected on camera {camera_id}. Evacuate area.",
                "alert_severity": "CRITICAL",
                "target_class": "fire",
            }
        return None

    def get_sha256(self, sop_name: str | None = None) -> str | None:
        """Return pinned SHA-256 digest for a registered SOP model, if present."""
        if sop_name is None or sop_name == "":
            return os.getenv("YOLO_MODEL_SHA256") or None
        clean_sop = validate_sop_name(sop_name)
        if clean_sop == "weapon":
            clean_sop = "weapon_detection"
        with self._get_lock():
            entry = self._data.get(clean_sop)
            if isinstance(entry, dict) and entry.get("sha256"):
                return str(entry["sha256"])
        if clean_sop == "weapon_detection":
            return os.getenv("WEAPON_MODEL_SHA256") or None
        return os.getenv("YOLO_MODEL_SHA256") or None

    def resolve(self, sop_name: str | None = None) -> str:
        """
        Return the model path for a given SOP.
        - 'weapon_detection': maps to yolov8s-worldv2.pt (Open-vocabulary gun/handgun/pistol/rifle model)
        - Registered custom models in registry.json (SHA-256 verified when pinned)
        - Base fallback to yolov8n.pt or yolov8s-worldv2.pt
        """
        clean_sop: str | None = None
        if sop_name is not None and sop_name != "":
            clean_sop = validate_sop_name(sop_name)
            if clean_sop == "weapon":
                clean_sop = "weapon_detection"
        with self._get_lock():
            if clean_sop and clean_sop in self._data:
                entry = self._data[clean_sop]
                path = entry["model_path"]
                if not Path(path).exists():
                    raise FileNotFoundError(f"Registered model missing for '{clean_sop}'")
                expected_sha = entry.get("sha256")
                if expected_sha:
                    verify_checkpoint_sha256(path, expected_sha)
                return path
        if clean_sop == "weapon_detection":
            return os.getenv("WEAPON_MODEL", "yolov8s-worldv2.pt")
        if clean_sop in ("fire_smoke", "fire"):
            fire_model = MODELS_DIR / "fire_smoke.pt"
            if fire_model.exists():
                return str(fire_model)
        return os.getenv("YOLO_MODEL", "yolov8s-worldv2.pt")

    def reload(self) -> dict:
        """Reload registry.json from disk atomically under lock."""
        with self._get_lock():
            self._data = self._load()
            return dict(self._data)

    def list_models(self) -> list[dict]:
        """Return all registered models as a list."""
        with self._get_lock():
            return [dict(v) for v in self._data.values()]

    def snapshot(self) -> dict:
        with self._get_lock():
            return dict(self._data)

    # ------------------------------------------------------------------ #
    #  Internals                                                           #
    # ------------------------------------------------------------------ #

    def _load(self) -> dict:
        with self._get_lock():
            if REGISTRY_PATH.exists():
                try:
                    with open(REGISTRY_PATH, "r", encoding="utf-8") as f:
                        data = json.load(f)
                        return data if isinstance(data, dict) else {}
                except Exception as e:
                    logger.warning(f"Failed to load registry: {e}")
            return {}

    def _save(self) -> None:
        with self._get_lock():
            MODELS_DIR.mkdir(parents=True, exist_ok=True)
            REGISTRY_PATH.parent.mkdir(parents=True, exist_ok=True)
            fd, tmp_name = tempfile.mkstemp(
                dir=str(REGISTRY_PATH.parent),
                prefix=".registry_",
                suffix=".tmp",
            )
            tmp_path = Path(tmp_name)
            try:
                with os.fdopen(fd, "w", encoding="utf-8") as f:
                    json.dump(self._data, f, indent=2)
                    f.flush()
                    os.fsync(f.fileno())
                os.replace(tmp_path, REGISTRY_PATH)
            except Exception as e:
                logger.error(f"Failed to save registry: {e}")
                tmp_path.unlink(missing_ok=True)
