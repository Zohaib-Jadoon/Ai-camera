import {
  BadRequestException,
  Inject,
  Injectable,
  NotFoundException,
  Optional,
  forwardRef,
} from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { EventsGateway, IBroadcastGateway } from '../events/events.gateway';
import { PrismaService } from '../prisma/prisma.service';
import { CreateCameraGroupDto } from './dto/create-camera-group.dto';
import { UpdateCameraGroupDto } from './dto/update-camera-group.dto';

const GROUP_INCLUDE = {
  cameras: { select: { id: true, name: true, status: true } },
} as const;

@Injectable()
export class CameraGroupsService {
  constructor(
    private readonly prisma: PrismaService,
    @Optional()
    @Inject(forwardRef(() => EventsGateway))
    private readonly gateway?: IBroadcastGateway,
  ) {}

  private async verifyCamerasExist(
    tx: Prisma.TransactionClient,
    cameraIds: string[],
  ): Promise<string[]> {
    const uniqueIds = Array.from(new Set(cameraIds));
    if (uniqueIds.length === 0) return [];
    const found = await tx.camera.findMany({
      where: { id: { in: uniqueIds } },
      select: { id: true },
    });
    if (found.length !== uniqueIds.length) {
      throw new BadRequestException('One or more cameras do not exist');
    }
    return uniqueIds;
  }

  async create(dto: CreateCameraGroupDto) {
    const { cameraIds, ...data } = dto;
    const group = await this.prisma.$transaction(async (tx) => {
      const created = await tx.cameraGroup.create({ data });
      if (cameraIds && cameraIds.length > 0) {
        const uniqueIds = await this.verifyCamerasExist(tx, cameraIds);
        // Moving a camera into a new group clears any prior room movement_role.
        await tx.camera.updateMany({
          where: { id: { in: uniqueIds } },
          data: { group_id: created.id, movement_role: 'OFF' },
        });
      }
      return tx.cameraGroup.findUniqueOrThrow({
        where: { id: created.id },
        include: GROUP_INCLUDE,
      });
    });

    this.gateway?.broadcastCameraSync().catch(() => {});
    return group;
  }

  async findAll() {
    return this.prisma.cameraGroup.findMany({
      include: GROUP_INCLUDE,
    });
  }

  async findOne(id: string) {
    const group = await this.prisma.cameraGroup.findUnique({
      where: { id },
      include: GROUP_INCLUDE,
    });
    if (!group) throw new NotFoundException('Camera group not found');
    return group;
  }

  async update(id: string, dto: UpdateCameraGroupDto) {
    const { cameraIds, ...data } = dto;
    const group = await this.prisma.$transaction(async (tx) => {
      const existing = await tx.cameraGroup.findUnique({
        where: { id },
        select: { id: true },
      });
      if (!existing) throw new NotFoundException('Camera group not found');

      await tx.cameraGroup.update({ where: { id }, data });

      if (cameraIds !== undefined) {
        const uniqueIds = await this.verifyCamerasExist(tx, cameraIds);
        // Unassigned cameras cannot retain room tracking roles without a group.
        await tx.camera.updateMany({
          where:
            uniqueIds.length > 0
              ? { group_id: id, id: { notIn: uniqueIds } }
              : { group_id: id },
          data: { group_id: null, movement_role: 'OFF' },
        });
        if (uniqueIds.length > 0) {
          // Preserve movement_role for existing group members; reset newly moved cameras.
          await tx.camera.updateMany({
            where: {
              id: { in: uniqueIds },
              OR: [{ group_id: null }, { group_id: { not: id } }],
            },
            data: { group_id: id, movement_role: 'OFF' },
          });
        }
      }

      return tx.cameraGroup.findUniqueOrThrow({
        where: { id },
        include: GROUP_INCLUDE,
      });
    });

    this.gateway?.broadcastCameraSync().catch(() => {});
    return group;
  }

  async remove(id: string) {
    const deleted = await this.prisma.$transaction(async (tx) => {
      const existing = await tx.cameraGroup.findUnique({
        where: { id },
        select: { id: true },
      });
      if (!existing) throw new NotFoundException('Camera group not found');

      await tx.camera.updateMany({
        where: { group_id: id },
        data: { group_id: null, movement_role: 'OFF' },
      });
      return tx.cameraGroup.delete({ where: { id } });
    });

    this.gateway?.broadcastCameraSync().catch(() => {});
    return deleted;
  }
}
