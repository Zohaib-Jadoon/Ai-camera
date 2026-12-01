import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { PrismaService } from '../prisma/prisma.service';
import { UpdateSettingsDto } from './dto/update-settings.dto';
import { SettingsService } from './settings.service';

describe('Settings HTTP DTO contract', () => {
  const check = (body: object) =>
    validate(plainToInstance(UpdateSettingsDto, body), {
      whitelist: true,
      forbidNonWhitelisted: true,
    });

  it('accepts normalized thresholds and false notification preferences', async () => {
    expect(
      await check({
        confidence_threshold: 0.8,
        ai_enabled: true,
        notification_email: false,
        notification_push: true,
        notification_sms: false,
      }),
    ).toEqual([]);
  });

  it('rejects percentages and UI-only fields', async () => {
    expect((await check({ confidence_threshold: 80 })).length).toBeGreaterThan(
      0,
    );
    expect(
      (await check({ confidenceThreshold: 80, id: 'metadata' })).length,
    ).toBeGreaterThan(0);
  });

  it('upserts user settings on update when no row exists yet', async () => {
    const upsert = jest
      .fn()
      .mockResolvedValue({ id: 's1', user_id: 'u1', ai_enabled: false });
    const service = new SettingsService({
      userSettings: { upsert },
    } as unknown as PrismaService);

    await service.update('u1', { ai_enabled: false });
    expect(upsert).toHaveBeenCalledWith({
      where: { user_id: 'u1' },
      update: { ai_enabled: false },
      create: { user_id: 'u1', ai_enabled: false },
    });
  });
});
