import { Injectable } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import { UpdateSettingsDto } from './dto/update-settings.dto';

@Injectable()
export class SettingsService {
  constructor(private readonly prisma: PrismaService) {}

  async findByUserId(userId: string) {
    return this.prisma.userSettings.upsert({
      where: { user_id: userId },
      update: {},
      create: { user_id: userId },
    });
  }

  async update(userId: string, data: UpdateSettingsDto) {
    return this.prisma.userSettings.upsert({
      where: { user_id: userId },
      update: data,
      create: { user_id: userId, ...data },
    });
  }
}
