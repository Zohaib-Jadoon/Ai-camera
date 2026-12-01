import 'reflect-metadata';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { EmailService } from '../email/email.service';
import { PrismaService } from '../prisma/prisma.service';
import { WebhooksService } from '../webhooks/webhooks.service';
import { CreateEscalationPolicyDto } from './dto/create-escalation-policy.dto';
import { EscalationService } from './escalation.service';

describe('Escalation policy validation & cron runner', () => {
  it('accepts email and webhook channels and rejects sms/push channels', async () => {
    const valid = plainToInstance(CreateEscalationPolicyDto, {
      name: 'Critical SOC Escalation',
      steps: [
        {
          step_number: 1,
          delay_min: 0,
          channel: 'email',
          target: 'soc@example.com',
        },
        {
          step_number: 2,
          delay_min: 5,
          channel: 'webhook',
          target: 'PagerDuty',
        },
      ],
    });
    expect(await validate(valid)).toHaveLength(0);

    for (const channel of ['sms', 'push']) {
      const invalid = plainToInstance(CreateEscalationPolicyDto, {
        name: 'Unsupported Channel',
        steps: [{ step_number: 1, delay_min: 5, channel, target: '+1234567' }],
      });
      const errors = await validate(invalid);
      expect(errors.length).toBeGreaterThan(0);
    }
  });

  it('guards @Cron against overlapping executions and dispatches each step once', async () => {
    let releaseFirst!: () => void;
    const firstLookupBlocked = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });

    const prisma = {
      escalationPolicy: {
        findMany: jest
          .fn()
          .mockImplementationOnce(async () => {
            await firstLookupBlocked;
            return [
              {
                id: 'pol-1',
                name: 'Critical',
                enabled: true,
                alert_type: null,
                min_severity: 'HIGH',
                steps: [
                  {
                    id: 'step-1',
                    step_number: 1,
                    delay_min: 1,
                    channel: 'email',
                    target: 'ops@example.com',
                  },
                  {
                    id: 'step-2',
                    step_number: 2,
                    delay_min: 2,
                    channel: 'webhook',
                    target: 'PagerDuty',
                  },
                ],
              },
            ];
          })
          .mockResolvedValue([
            {
              id: 'pol-1',
              name: 'Critical',
              enabled: true,
              alert_type: null,
              min_severity: 'HIGH',
              steps: [
                {
                  id: 'step-1',
                  step_number: 1,
                  delay_min: 1,
                  channel: 'email',
                  target: 'ops@example.com',
                },
                {
                  id: 'step-2',
                  step_number: 2,
                  delay_min: 2,
                  channel: 'webhook',
                  target: 'PagerDuty',
                },
              ],
            },
          ]),
      },
      alert: {
        findMany: jest.fn().mockResolvedValue([
          {
            id: 'alert-1',
            alert_type: 'WEAPON_DETECTED',
            severity: 'CRITICAL',
            camera_id: 'cam-1',
            message: 'Weapon detected',
            status: 'PENDING',
            sent_at: new Date(Date.now() - 5 * 60_000),
          },
        ]),
      },
    };
    const emailService = {
      sendAlertNotification: jest.fn().mockResolvedValue(undefined),
    };
    const webhooksService = {
      dispatchEscalation: jest.fn().mockResolvedValue(true),
    };

    const service = new EscalationService(
      prisma as unknown as PrismaService,
      emailService as unknown as EmailService,
      webhooksService as unknown as WebhooksService,
    );

    const firstRun = service.processEscalations();
    // Overlapping tick must return immediately without querying DB a second time
    await service.processEscalations();
    expect(prisma.escalationPolicy.findMany).toHaveBeenCalledTimes(1);

    releaseFirst();
    await firstRun;

    expect(emailService.sendAlertNotification).toHaveBeenCalledTimes(1);
    expect(webhooksService.dispatchEscalation).toHaveBeenCalledTimes(1);

    // Subsequent tick must deduplicate already-dispatched steps
    await service.processEscalations();
    expect(emailService.sendAlertNotification).toHaveBeenCalledTimes(1);
    expect(webhooksService.dispatchEscalation).toHaveBeenCalledTimes(1);
  });
});
