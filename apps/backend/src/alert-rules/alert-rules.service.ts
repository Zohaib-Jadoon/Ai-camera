import {
  Inject,
  Injectable,
  NotFoundException,
  Optional,
} from '@nestjs/common';
import { CACHE_MANAGER } from '@nestjs/cache-manager';
import { Cache } from 'cache-manager';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { CreateAlertRuleDto } from './dto/create-alert-rule.dto';
import { UpdateAlertRuleDto } from './dto/update-alert-rule.dto';

export interface EvaluateAlertRuleEvent {
  camera_id?: string | null;
  zone_id?: string | null;
  object_type?: string | null;
  alert_type: string;
  severity?: string;
  timestamp?: Date | string;
}

const CAMERA_INCLUDE = {
  schedules: true,
  camera: {
    select: { id: true, name: true, location: true, status: true },
  },
} as const;

const MAX_LOCAL_COOLDOWNS = 2000;

@Injectable()
export class AlertRulesService {
  private readonly localCooldowns = new Map<string, number>();

  constructor(
    private readonly prisma: PrismaService,
    @Optional() @Inject(CACHE_MANAGER) private readonly cache?: Cache,
  ) {}

  async create(dto: CreateAlertRuleDto) {
    const { schedules, camera_id, zone_id, ...data } = dto;
    return this.prisma.alertRule.create({
      data: {
        ...data,
        camera_id: camera_id || null,
        zone_id: zone_id || null,
        schedules: schedules ? { create: schedules } : undefined,
      },
      include: CAMERA_INCLUDE,
    });
  }

  async findAll(cameraId?: string, enabled?: boolean) {
    const where: Prisma.AlertRuleWhereInput = {};
    if (cameraId !== undefined) where.camera_id = cameraId;
    if (enabled !== undefined) where.enabled = enabled;
    return this.prisma.alertRule.findMany({
      where,
      include: CAMERA_INCLUDE,
    });
  }

  async findOne(id: string) {
    const rule = await this.prisma.alertRule.findUnique({
      where: { id },
      include: CAMERA_INCLUDE,
    });
    if (!rule) throw new NotFoundException('Alert rule not found');
    return rule;
  }

  async update(id: string, dto: UpdateAlertRuleDto) {
    await this.findOne(id);
    const { schedules, camera_id, zone_id, ...data } = dto;
    return this.prisma.alertRule.update({
      where: { id },
      data: {
        ...data,
        ...(camera_id !== undefined ? { camera_id: camera_id || null } : {}),
        ...(zone_id !== undefined ? { zone_id: zone_id || null } : {}),
        schedules: schedules
          ? { deleteMany: {}, create: schedules }
          : undefined,
      },
      include: CAMERA_INCLUDE,
    });
  }

  async remove(id: string) {
    await this.findOne(id);
    return this.prisma.alertRule.delete({ where: { id } });
  }

  private async isRuleOnCooldown(key: string): Promise<boolean> {
    if (this.cache) {
      const cached = await this.cache.get<boolean>(key);
      if (cached) return true;
    }
    const expiresAt = this.localCooldowns.get(key);
    if (expiresAt !== undefined && expiresAt > Date.now()) {
      return true;
    }
    this.localCooldowns.delete(key);
    return false;
  }

  private async setRuleCooldown(
    key: string,
    cooldownSec: number,
  ): Promise<void> {
    const ttlMs = cooldownSec * 1000;
    if (this.localCooldowns.size >= MAX_LOCAL_COOLDOWNS) {
      const oldest = this.localCooldowns.keys().next();
      if (!oldest.done) this.localCooldowns.delete(oldest.value);
    }
    this.localCooldowns.set(key, Date.now() + ttlMs);
    if (this.cache) {
      await this.cache.set(key, true, ttlMs);
    }
  }

  async evaluateRules(event: EvaluateAlertRuleEvent) {
    const rules = await this.prisma.alertRule.findMany({
      where: { enabled: true },
      include: { schedules: true },
    });

    const parsedDate = event.timestamp ? new Date(event.timestamp) : new Date();
    const now = Number.isFinite(parsedDate.getTime()) ? parsedDate : new Date();
    const dayOfWeek = now.getDay();
    const minutes = now.getHours() * 60 + now.getMinutes();

    const activeMatches: typeof rules = [];
    for (const rule of rules) {
      if (rule.camera_id && rule.camera_id !== event.camera_id) continue;
      if (rule.zone_id && rule.zone_id !== event.zone_id) continue;
      if (
        rule.object_type &&
        rule.object_type.toLowerCase() !==
          (event.object_type ?? '').toLowerCase()
      ) {
        continue;
      }
      if (
        rule.alert_type !== '*' &&
        rule.alert_type.toLowerCase() !== event.alert_type.toLowerCase()
      ) {
        continue;
      }

      if (rule.schedule_mode === 'SCHEDULED') {
        if (!rule.schedules || rule.schedules.length === 0) continue;
        const inWindow = rule.schedules.some((s) => {
          if (s.day_of_week !== dayOfWeek) return false;
          const start = this.timeToMinutes(s.start_time);
          const end = this.timeToMinutes(s.end_time);
          if (start === null || end === null) return false;
          if (start <= end) return minutes >= start && minutes <= end;
          return minutes >= start || minutes <= end;
        });
        if (!inWindow) continue;
      }

      if (rule.cooldown_sec > 0) {
        const cooldownKey = `alert_rule:cooldown:${rule.id}:${event.camera_id || 'global'}:${event.zone_id || 'all'}`;
        if (await this.isRuleOnCooldown(cooldownKey)) {
          continue;
        }
        await this.setRuleCooldown(cooldownKey, rule.cooldown_sec);
      }

      activeMatches.push(rule);
    }

    return activeMatches.length > 0 ? activeMatches : null;
  }

  private timeToMinutes(time: string): number | null {
    const match = /^(\d{1,2}):(\d{2})$/.exec(time);
    if (!match) return null;
    const h = Number(match[1]);
    const m = Number(match[2]);
    if (h < 0 || h > 23 || m < 0 || m > 59) return null;
    return h * 60 + m;
  }
}
