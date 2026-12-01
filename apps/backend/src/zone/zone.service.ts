import {
  Injectable,
  NotFoundException,
  Optional,
  Inject,
  forwardRef,
} from '@nestjs/common';
import { Prisma, Zone } from '@prisma/client';
import { EventsGateway, IBroadcastGateway } from '../events/events.gateway';
import { PrismaService } from '../prisma/prisma.service';
import { CreateZoneDto } from './dto/create-zone.dto';
import { UpdateZoneDto } from './dto/update-zone.dto';

export interface ZoneCreateInput {
  camera_id: string;
  polygon_points: Prisma.InputJsonValue;
  rule_type: string;
  name?: string;
}

export interface ZoneUpdateInput {
  camera_id?: string;
  polygon_points?: Prisma.InputJsonValue;
  rule_type?: string;
  name?: string;
}

const ZONE_CAMERA_SELECT = {
  id: true,
  name: true,
  location: true,
  status: true,
} as const;

@Injectable()
export class ZoneService {
  constructor(
    private readonly prisma: PrismaService,
    @Optional()
    @Inject(forwardRef(() => EventsGateway))
    private readonly gateway?: IBroadcastGateway,
  ) {}

  async findAll(): Promise<Zone[]> {
    return this.prisma.zone.findMany({
      include: { camera: { select: ZONE_CAMERA_SELECT } },
    });
  }

  async findOne(id: string): Promise<Zone | null> {
    return this.prisma.zone.findUnique({
      where: { id },
      include: { camera: { select: ZONE_CAMERA_SELECT } },
    });
  }

  async create(data: CreateZoneDto | ZoneCreateInput): Promise<Zone> {
    const zone = await this.prisma.zone.create({
      data: {
        camera_id: data.camera_id,
        polygon_points: data.polygon_points,
        rule_type: data.rule_type,
        ...(data.name ? { name: data.name } : {}),
      },
    });
    this.gateway?.broadcastZoneSync(data.camera_id).catch(() => {});
    return zone;
  }

  async update(
    id: string,
    data: UpdateZoneDto | ZoneUpdateInput,
  ): Promise<Zone> {
    const existing = await this.prisma.zone.findUnique({
      where: { id },
      select: { id: true, camera_id: true },
    });
    if (!existing) {
      throw new NotFoundException('Zone not found');
    }

    const zone = await this.prisma.zone.update({
      where: { id },
      data: {
        ...(data.camera_id !== undefined ? { camera_id: data.camera_id } : {}),
        ...(data.name !== undefined ? { name: data.name } : {}),
        ...(data.rule_type !== undefined ? { rule_type: data.rule_type } : {}),
        ...(data.polygon_points !== undefined
          ? { polygon_points: data.polygon_points }
          : {}),
      },
    });

    this.gateway?.broadcastZoneSync(zone.camera_id).catch(() => {});
    if (existing.camera_id !== zone.camera_id) {
      // Moving a zone between cameras must also clear the zone from the previous camera.
      this.gateway?.broadcastZoneSync(existing.camera_id).catch(() => {});
    }
    return zone;
  }

  async remove(id: string): Promise<Zone> {
    const zone = await this.prisma.zone.delete({ where: { id } });
    this.gateway?.broadcastZoneSync(zone.camera_id).catch(() => {});
    return zone;
  }
}
