import { PrismaService } from '../prisma/prisma.service';
import { AlertRulesService } from './alert-rules.service';

describe('AlertRulesService.evaluateRules', () => {
  it('matches camera, zone, object_type, alert_type, schedule window, and cooldowns', async () => {
    const now = new Date('2026-09-14T10:30:00');
    const ruleBase = {
      id: 'rule-1',
      name: 'Lobby Intrusion',
      enabled: true,
      camera_id: 'cam-1',
      zone_id: 'zone-1',
      object_type: 'person',
      alert_type: 'INTRUSION',
      severity: 'HIGH',
      schedule_mode: 'SCHEDULED',
      cooldown_sec: 60,
      actions: { webhook: true },
      schedules: [
        {
          day_of_week: now.getDay(),
          start_time: '09:00',
          end_time: '18:00',
        },
      ],
    };

    const prisma = {
      alertRule: {
        findMany: jest.fn().mockResolvedValue([ruleBase]),
      },
    };
    const service = new AlertRulesService(prisma as unknown as PrismaService);

    // Wrong zone -> null
    expect(
      await service.evaluateRules({
        camera_id: 'cam-1',
        zone_id: 'zone-other',
        object_type: 'person',
        alert_type: 'INTRUSION',
        timestamp: now,
      }),
    ).toBeNull();

    // Out of schedule window -> null
    expect(
      await service.evaluateRules({
        camera_id: 'cam-1',
        zone_id: 'zone-1',
        object_type: 'person',
        alert_type: 'INTRUSION',
        timestamp: new Date('2026-09-14T22:00:00'),
      }),
    ).toBeNull();

    // Exact match -> returns rule
    const firstMatch = await service.evaluateRules({
      camera_id: 'cam-1',
      zone_id: 'zone-1',
      object_type: 'PERSON',
      alert_type: 'intrusion',
      timestamp: now,
    });
    expect(firstMatch).toHaveLength(1);

    // Within cooldown -> suppressed
    expect(
      await service.evaluateRules({
        camera_id: 'cam-1',
        zone_id: 'zone-1',
        object_type: 'person',
        alert_type: 'INTRUSION',
        timestamp: now,
      }),
    ).toBeNull();
  });
});
