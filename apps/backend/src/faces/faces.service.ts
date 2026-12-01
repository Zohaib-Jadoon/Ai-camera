import {
  Injectable,
  Logger,
  NotFoundException,
  BadRequestException,
} from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import { UpdatePersonDto } from './dto/create-person.dto';

const MAX_PERSONS_PAGE = 200;
const MAX_FACE_EVENTS_LIMIT = 200;
const MAX_SAFE_PHOTO_URL_LENGTH = 2048;

@Injectable()
export class FacesService {
  private readonly logger = new Logger(FacesService.name);

  constructor(private readonly prisma: PrismaService) {}

  /** Avoid returning multi-MB inline base64 data URIs on list/events endpoints. */
  private sanitizePhotoUrl(photoUrl?: string | null): string | null {
    if (!photoUrl) return null;
    if (
      photoUrl.startsWith('data:') ||
      photoUrl.length > MAX_SAFE_PHOTO_URL_LENGTH
    ) {
      return null;
    }
    return photoUrl;
  }

  async findAllPersons(tag?: string, take = 100, skip = 0) {
    const safeTake = Math.max(
      1,
      Math.min(
        Number.isFinite(take) ? Math.trunc(take) : 100,
        MAX_PERSONS_PAGE,
      ),
    );
    const safeSkip = Math.max(0, Number.isFinite(skip) ? Math.trunc(skip) : 0);
    const where = tag ? { tag } : {};
    const persons = await this.prisma.person.findMany({
      where,
      select: {
        id: true,
        name: true,
        tag: true,
        photo_url: true,
        alert_message: true,
        alert_enabled: true,
        attendance_enabled: true,
        attendance_timezone: true,
        shift_start_minute: true,
        shift_end_minute: true,
        room_entry_alerts: true,
        room_exit_alerts: true,
        room_camera_ids: true,
        room_cooldown_sec: true,
        createdAt: true,
        updatedAt: true,
        _count: { select: { faceEvents: true, faceEmbeddings: true } },
        faceEmbeddings: { select: { id: true } }, // ids only — no giant float[] vectors
      },
      orderBy: { createdAt: 'desc' },
      take: safeTake,
      skip: safeSkip,
    });

    return persons.map((person) => ({
      ...person,
      has_photo: Boolean(person.photo_url),
      photo_url: this.sanitizePhotoUrl(person.photo_url),
    }));
  }

  async findOne(id: string) {
    const person = await this.prisma.person.findUnique({
      where: { id },
      include: {
        _count: { select: { faceEvents: true, faceEmbeddings: true } },
      },
    });
    if (!person) throw new NotFoundException(`Person ${id} not found`);
    return {
      ...person,
      has_photo: Boolean(person.photo_url),
      photo_url: this.sanitizePhotoUrl(person.photo_url),
    };
  }

  async createPerson(data: {
    name: string;
    tag?: string;
    photo_url?: string;
    alert_message?: string;
    alert_enabled?: boolean;
  }) {
    const person = await this.prisma.person.create({ data });
    this.logger.log(`Person created: ${data.name} (${person.id})`);
    return {
      ...person,
      has_photo: Boolean(person.photo_url),
      photo_url: this.sanitizePhotoUrl(person.photo_url),
    };
  }

  async updatePerson(id: string, data: UpdatePersonDto) {
    const person = await this.prisma.person.findUnique({ where: { id } });
    if (!person) throw new NotFoundException(`Person ${id} not found`);
    // ValidationPipe can instantiate optional DTO fields as own undefined properties.
    // Omitted fields must not erase persisted values during cross-field validation.
    const changes = Object.fromEntries(
      Object.entries(data).filter(([, value]) => value !== undefined),
    );
    const next = { ...person, ...changes };
    const roomPreferencesChanged =
      data.room_entry_alerts !== undefined ||
      data.room_exit_alerts !== undefined ||
      data.room_camera_ids !== undefined ||
      data.room_cooldown_sec !== undefined;
    if (
      roomPreferencesChanged &&
      (next.room_entry_alerts || next.room_exit_alerts)
    ) {
      if (!next.room_camera_ids?.length)
        throw new BadRequestException(
          'Select at least one room camera for this person',
        );
      const cameras = await this.prisma.camera.count({
        where: {
          id: { in: next.room_camera_ids },
          face_enabled: true,
          movement_role: { in: ['INSIDE', 'ENTRY', 'EXIT'] },
          group_id: { not: null },
        },
      });
      if (cameras !== next.room_camera_ids.length)
        throw new BadRequestException(
          'Every selected camera needs face recognition and a configured room tracking role',
        );
      if (
        !(await this.prisma.faceEmbedding.count({ where: { person_id: id } }))
      )
        throw new BadRequestException(
          'Enroll a clear face photo before enabling room alerts',
        );
    }
    if (
      (data.shift_start_minute !== undefined ||
        data.shift_end_minute !== undefined ||
        data.attendance_enabled === true) &&
      next.shift_start_minute === next.shift_end_minute
    )
      throw new BadRequestException('Shift start and end must differ');
    if (
      data.attendance_enabled === true &&
      (await this.prisma.faceEmbedding.count({ where: { person_id: id } })) ===
        0
    ) {
      throw new BadRequestException(
        'Enroll at least one clear face photo before enabling attendance',
      );
    }
    if (!roomPreferencesChanged) {
      const updated = await this.prisma.person.update({ where: { id }, data });
      return {
        ...updated,
        has_photo: Boolean(updated.photo_url),
        photo_url: this.sanitizePhotoUrl(updated.photo_url),
      };
    }
    return this.prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`room:${id}`}))`;
      const updated = await tx.person.update({ where: { id }, data });
      // Preference changes establish a new baseline, never fabricate a departure.
      await tx.personRoomState.deleteMany({ where: { person_id: id } });
      return {
        ...updated,
        has_photo: Boolean(updated.photo_url),
        photo_url: this.sanitizePhotoUrl(updated.photo_url),
      };
    });
  }

  async deletePerson(id: string) {
    const person = await this.prisma.person.findUnique({ where: { id } });
    if (!person) throw new NotFoundException(`Person ${id} not found`);

    await this.prisma.faceEmbedding.deleteMany({ where: { person_id: id } });
    await this.prisma.person.delete({ where: { id } });
    this.logger.log(`Person deleted: ${id}`);
  }

  async addEmbedding(personId: string, embeddingVector: number[]) {
    return this.saveEnrollment(personId, embeddingVector);
  }

  private normalizedEmbedding(vector: number[]) {
    if (
      !Array.isArray(vector) ||
      vector.length !== 512 ||
      vector.some((v) => !Number.isFinite(v))
    ) {
      throw new BadRequestException(
        'Face model must return a valid 512-dimensional ArcFace embedding',
      );
    }
    const norm = Math.hypot(...vector);
    if (!Number.isFinite(norm) || norm < 1e-8)
      throw new BadRequestException(
        'Face embedding is empty; use another photo',
      );
    return vector.map((value) => value / norm);
  }

  async createEnrolledPerson(
    data: {
      name: string;
      tag?: string;
      alert_message?: string;
      alert_enabled?: boolean;
    },
    image: string,
    embedding: number[],
  ) {
    const vector = this.normalizedEmbedding(embedding);
    const created = await this.prisma.person.create({
      data: {
        ...data,
        photo_url: image,
        faceEmbeddings: { create: { embedding_vector: vector } },
      },
      include: {
        faceEmbeddings: { select: { id: true } },
        _count: { select: { faceEmbeddings: true } },
      },
    });
    return {
      ...created,
      has_photo: Boolean(created.photo_url),
      photo_url: this.sanitizePhotoUrl(created.photo_url),
    };
  }

  /** Photo and template commit together. Repeated uploads do not accumulate duplicate templates. */
  async saveEnrollment(personId: string, embedding: number[], image?: string) {
    const vector = this.normalizedEmbedding(embedding);
    return this.prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`face:${personId}`}))`;
      if (!(await tx.person.findUnique({ where: { id: personId } })))
        throw new NotFoundException('Person no longer exists');
      const examples = await tx.faceEmbedding.findMany({
        where: { person_id: personId },
      });
      const duplicate = examples.find((row) => {
        const norm = Math.hypot(...row.embedding_vector);
        return (
          row.embedding_vector.length === vector.length &&
          norm > 0 &&
          row.embedding_vector.reduce(
            (score, v, i) => score + (v / norm) * vector[i],
            0,
          ) > 0.9999
        );
      });
      if (!duplicate && examples.length >= 20)
        throw new BadRequestException(
          'Maximum 20 enrollment photos per person',
        );
      const saved =
        duplicate ??
        (await tx.faceEmbedding.create({
          data: { person_id: personId, embedding_vector: vector },
        }));
      if (image)
        await tx.person.update({
          where: { id: personId },
          data: { photo_url: image },
        });
      return {
        id: saved.id,
        person_id: personId,
        enrolled: true,
        duplicate: !!duplicate,
      };
    });
  }

  async getAllEmbeddings() {
    return this.prisma.faceEmbedding.findMany({
      include: {
        person: {
          select: {
            id: true,
            name: true,
            tag: true,
            alert_message: true,
            alert_enabled: true,
          },
        },
      },
    });
  }

  async getFaceEvents(cameraId?: string, limit = 50) {
    const safeLimit = Math.max(
      1,
      Math.min(
        Number.isFinite(limit) ? Math.trunc(limit) : 50,
        MAX_FACE_EVENTS_LIMIT,
      ),
    );
    const where = cameraId ? { camera_id: cameraId } : {};
    return this.prisma.faceEvent.findMany({
      where,
      include: {
        person: {
          select: {
            name: true,
            tag: true,
            alert_message: true,
          },
        },
        camera: { select: { name: true, location: true } },
      },
      orderBy: { timestamp: 'desc' },
      take: safeLimit,
    });
  }

  async getUnknownFaces() {
    return this.prisma.faceEvent.findMany({
      where: { person_id: null },
      include: { camera: { select: { name: true, location: true } } },
      orderBy: { timestamp: 'desc' },
      take: 50,
    });
  }
}
