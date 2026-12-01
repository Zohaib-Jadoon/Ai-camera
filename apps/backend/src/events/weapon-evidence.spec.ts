import { hasWeaponEvidence, isWeaponLabel } from './weapon-evidence';
import { EventsGateway } from './events.gateway';

describe('weapon alert boundary', () => {
  const payload = () => ({
    camera_id: 'cam',
    object_type: 'WEAPON',
    alert_type: 'WEAPON_DETECTED',
    confidence: 0.8,
    timestamp: new Date().toISOString(),
    weapon_verified: true,
    verification: {
      method: 'temporal_roi_v1',
      frames: 3,
      duration_ms: 300,
      roi_score: 0.8,
      negative_score: 0.2,
    },
  });
  it('requires current multi-frame and competing-object evidence', () => {
    expect(hasWeaponEvidence(payload())).toBe(true);
    for (const change of [
      { weapon_verified: false },
      { verification: null },
      { confidence: 0.15 },
      { timestamp: 'bad' },
      { timestamp: new Date(Date.now() - 61000).toISOString() },
    ]) {
      expect(hasWeaponEvidence({ ...payload(), ...change })).toBe(false);
    }
    for (const change of [
      { frames: 1 },
      { duration_ms: 10 },
      { roi_score: 0.3 },
      { negative_score: 0.75 },
      { roi_score: NaN },
    ]) {
      expect(
        hasWeaponEvidence({
          ...payload(),
          verification: { ...payload().verification, ...change },
        }),
      ).toBe(false);
    }
  });
  it('does not classify toys or everyday tools by substring', () => {
    for (const value of [
      'bat',
      'battery',
      'toy gun',
      'scissors',
      'axe',
      'remote control',
    ])
      expect(isWeaponLabel(value)).toBe(false);
  });
  it('rejects legacy weapon events in both gateway paths before broadcasting', async () => {
    const gateway = Object.create(EventsGateway.prototype) as {
      verifyAiEngine: () => boolean;
      logger: { debug: jest.Mock; warn: jest.Mock; log: jest.Mock };
      server: { emit: jest.Mock };
      alertsService: { create: jest.Mock };
      handleDetection: (client: unknown, data: unknown) => Promise<void>;
      handleThreatAlert: (client: unknown, data: unknown) => void;
    };
    gateway.verifyAiEngine = () => true;
    gateway.logger = { debug: jest.fn(), warn: jest.fn(), log: jest.fn() };
    gateway.server = { emit: jest.fn() };
    gateway.alertsService = { create: jest.fn().mockResolvedValue({}) };
    await gateway.handleDetection({}, { ...payload(), object_type: 'gun' });
    gateway.handleThreatAlert({}, { ...payload(), weapon_verified: false });
    gateway.handleThreatAlert(
      {},
      { object_type: 'toy gun', alert_type: 'WEAPON_DETECTED' },
    );
    expect(gateway.server.emit).not.toHaveBeenCalled();
    expect(gateway.alertsService.create).not.toHaveBeenCalled();
    gateway.handleThreatAlert({}, payload());
    expect(gateway.server.emit).toHaveBeenCalledTimes(1);
    expect(gateway.alertsService.create).toHaveBeenCalledTimes(1);
  });
});
