import { hasFireEvidence, isFireLabel } from './fire-evidence';
import { EventsGateway } from './events.gateway';

describe('fire alert evidence boundary', () => {
  const payload = () => ({
    camera_id: 'cam',
    object_type: 'FIRE',
    alert_type: 'FIRE_DETECTED',
    confidence: 0.8,
    timestamp: new Date().toISOString(),
    fire_verified: true,
    fire_verification: {
      method: 'fire_temporal_roi_v1',
      frames: 4,
      duration_ms: 650,
      changes: 2,
      roi_score: 0.85,
      negative_score: 0.2,
    },
  });
  it('requires fresh model, crop and temporal evidence', () => {
    expect(hasFireEvidence(payload())).toBe(true);
    for (const change of [
      { fire_verified: false },
      { fire_verification: null },
      { confidence: 0.15 },
      { timestamp: 'bad' },
      { timestamp: new Date(Date.now() - 61000).toISOString() },
    ]) {
      expect(hasFireEvidence({ ...payload(), ...change })).toBe(false);
    }
    for (const change of [
      { frames: 1 },
      { duration_ms: 300 },
      { roi_score: 0.5 },
      { negative_score: 0.8 },
      { changes: 0 },
      { changes: 4 },
    ]) {
      expect(
        hasFireEvidence({
          ...payload(),
          fire_verification: { ...payload().fire_verification, ...change },
        }),
      ).toBe(false);
    }
  });
  it('classifies legacy fire labels but not unrelated words', () => {
    for (const value of [
      'fire',
      'FIRE_DETECTED',
      'lighter',
      'Lighter Flame',
      'SMOKE',
    ])
      expect(isFireLabel(value)).toBe(true);
    for (const value of ['firearm', 'fire truck', 'red clothing', undefined])
      expect(isFireLabel(value)).toBe(false);
  });
  it('blocks legacy and generic fire events before persistence or broadcasting', async () => {
    const gateway = Object.create(EventsGateway.prototype) as {
      verifyAiEngine: () => boolean;
      logger: { debug: jest.Mock; warn: jest.Mock };
      server: { emit: jest.Mock };
      alertsService: { create: jest.Mock };
      handleDetection: (client: unknown, data: unknown) => Promise<void>;
      handleThreatAlert: (client: unknown, data: unknown) => void;
    };
    gateway.verifyAiEngine = () => true;
    gateway.logger = { debug: jest.fn(), warn: jest.fn() };
    gateway.server = { emit: jest.fn() };
    gateway.alertsService = { create: jest.fn().mockResolvedValue({}) };
    for (const object_type of [
      'fire',
      'flame',
      'smoke',
      'lighter',
      'Lighter Flame',
    ]) {
      await gateway.handleDetection({}, { object_type });
      gateway.handleThreatAlert({}, { object_type });
    }
    gateway.handleThreatAlert(
      {},
      { object_type: 'red object', alert_type: 'FIRE_DETECTED' },
    );
    expect(gateway.server.emit).not.toHaveBeenCalled();
    expect(gateway.alertsService.create).not.toHaveBeenCalled();
    gateway.handleThreatAlert({}, payload());
    expect(gateway.server.emit).toHaveBeenCalledTimes(1);
    expect(gateway.alertsService.create).toHaveBeenCalledTimes(1);
  });
  it('broadcasts verified danger without waiting for slow persistence', () => {
    const gateway = Object.create(EventsGateway.prototype) as {
      verifyAiEngine: () => boolean;
      logger: { debug: jest.Mock; warn: jest.Mock };
      server: { emit: jest.Mock };
      alertsService: { create: jest.Mock };
      handleThreatAlert: (client: unknown, data: unknown) => void;
    };
    gateway.verifyAiEngine = () => true;
    gateway.logger = { debug: jest.fn(), warn: jest.fn() };
    gateway.server = { emit: jest.fn() };
    let finish!: () => void;
    gateway.alertsService = {
      create: jest.fn(
        () =>
          new Promise<void>((resolve) => {
            finish = resolve;
          }),
      ),
    };
    try {
      gateway.handleThreatAlert({}, payload());
      expect(gateway.server.emit).toHaveBeenCalledWith(
        'threat_alert',
        expect.objectContaining({ fire_verified: true }),
      );
      expect(gateway.alertsService.create).toHaveBeenCalledTimes(1);
    } finally {
      finish?.();
    }
  });
});
