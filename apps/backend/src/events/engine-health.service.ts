import { Injectable } from '@nestjs/common';

type ModelState = 'READY' | 'UNAVAILABLE' | 'ERROR' | 'UNKNOWN';
interface EngineReport {
  lastSeen: number | null;
  objectDetection: ModelState;
  faceRecognition: ModelState;
  personReid?: ModelState;
  objectError?: string | null;
}

const ALLOWED_MODEL_ERRORS = new Set([
  'MODEL_UNAVAILABLE',
  'INFERENCE_FAILED',
  'WEAPON_INFERENCE_FAILED',
  'FIRE_INFERENCE_FAILED',
  'REID_MODEL_NOT_CONFIGURED',
  'REID_MODEL_LOAD_FAILED',
  'REID_INFERENCE_FAILED',
]);

@Injectable()
export class EngineHealthService {
  private readonly engines = new Map<string, EngineReport>();

  connect(id: string): void {
    this.engines.set(id, {
      lastSeen: null,
      objectDetection: 'UNKNOWN',
      faceRecognition: 'UNKNOWN',
      objectError: null,
    });
  }

  disconnect(id: string): void {
    this.engines.delete(id);
  }

  report(id: string, payload: unknown): boolean {
    if (!this.engines.has(id) || !payload || typeof payload !== 'object') {
      return false;
    }
    const input = payload as Record<string, unknown>;
    const parse = (
      value: unknown,
    ): { state: ModelState; error: string | null } | null => {
      if (!value || typeof value !== 'object') return null;
      const model = value as Record<string, unknown>;
      if (typeof model.loaded !== 'boolean') return null;
      if (
        model.error !== null &&
        model.error !== undefined &&
        (typeof model.error !== 'string' ||
          !ALLOWED_MODEL_ERRORS.has(model.error))
      ) {
        return null;
      }
      const error = typeof model.error === 'string' ? model.error : null;
      const state: ModelState = !model.loaded
        ? 'UNAVAILABLE'
        : error
          ? 'ERROR'
          : 'READY';
      return { state, error };
    };

    const objectDetection = parse(input.object_detection);
    const faceRecognition = parse(input.face_recognition);
    if (!objectDetection || !faceRecognition) return false;
    const personReid = parse(input.person_reid)?.state ?? 'UNKNOWN';

    this.engines.set(id, {
      lastSeen: Date.now(),
      objectDetection: objectDetection.state,
      faceRecognition: faceRecognition.state,
      personReid,
      objectError: objectDetection.error,
    });
    return true;
  }

  snapshot() {
    const engines = [...this.engines].map(([id, report]) => {
      const stale =
        report.lastSeen === null || Date.now() - report.lastSeen > 65_000;
      return {
        id,
        lastSeen: report.lastSeen,
        stale,
        objectDetection: stale ? 'UNKNOWN' : report.objectDetection,
        faceRecognition: stale ? 'UNKNOWN' : report.faceRecognition,
        personReid: stale ? 'UNKNOWN' : (report.personReid ?? 'UNKNOWN'),
        ...(stale ? {} : { objectError: report.objectError ?? null }),
      };
    });
    const status =
      engines.length === 0
        ? 'OFFLINE'
        : engines.some((engine) => engine.stale)
          ? 'UNKNOWN'
          : engines.every(
                (engine) =>
                  engine.objectDetection === 'READY' &&
                  engine.faceRecognition === 'READY',
              )
            ? 'READY'
            : 'DEGRADED';
    return { status, engines };
  }
}
