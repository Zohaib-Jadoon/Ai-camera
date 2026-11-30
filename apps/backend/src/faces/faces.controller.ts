import {
  Controller,
  Get,
  Post,
  Patch,
  Delete,
  Body,
  Query,
  Param,
  UseGuards,
  DefaultValuePipe,
  ParseIntPipe,
  HttpCode,
  HttpStatus,
  BadRequestException,
  ServiceUnavailableException,
  Inject,
  forwardRef,
  Logger,
} from '@nestjs/common';

import { FacesService } from './faces.service';
import { JwtAuthGuard } from '../auth/jwt-auth.guard';
import { RolesGuard } from '../auth/roles.guard';
import { Roles } from '../auth/roles.decorator';
import { Role } from '@prisma/client';
import {
  ApiTags,
  ApiBearerAuth,
  ApiOperation,
  ApiQuery,
} from '@nestjs/swagger';
import {
  CreatePersonDto,
  UpdatePersonDto,
  AddEmbeddingDto,
  FaceImageDto,
} from './dto/create-person.dto';
import { EventsGateway } from '../events/events.gateway';

@ApiTags('faces')
@ApiBearerAuth()
@Controller('faces')
@UseGuards(JwtAuthGuard, RolesGuard)
export class FacesController {
  private readonly logger = new Logger(FacesController.name);

  constructor(
    private readonly facesService: FacesService,
    @Inject(forwardRef(() => EventsGateway))
    private readonly eventsGateway: EventsGateway,
  ) {}

  @Get('persons')
  @ApiOperation({ summary: 'List known persons' })
  @ApiQuery({ name: 'tag', required: false })
  findAllPersons(@Query('tag') tag?: string) {
    return this.facesService.findAllPersons(tag);
  }

  @Get('persons/:id')
  @ApiOperation({ summary: 'Get a single person' })
  findOne(@Param('id') id: string) {
    return this.facesService.findOne(id);
  }

  @Post('persons')
  @Roles(Role.ADMIN, Role.SECURITY_OPERATOR)
  @ApiOperation({
    summary: 'Register a new person (optionally with face photo)',
  })
  async createPerson(@Body() body: CreatePersonDto) {
    const { image_b64, ...personData } = body;
    if (image_b64) {
      const embedding = await this.extractEnrollment(image_b64);
      const person = await this.facesService.createEnrolledPerson(
        personData,
        image_b64,
        embedding,
      );
      return {
        ...person,
        enrolled: true,
        engine_sync_pending: !(await this.syncFaces()),
      };
    }
    return this.facesService.createPerson(personData);
  }

  @Patch('persons/:id')
  @Roles(Role.ADMIN, Role.SECURITY_OPERATOR)
  @ApiOperation({
    summary: 'Update person details (name, tag, photo, alert settings)',
  })
  async updatePerson(@Param('id') id: string, @Body() body: UpdatePersonDto) {
    const person = await this.facesService.updatePerson(id, body);
    return { ...person, engine_sync_pending: !(await this.syncFaces()) };
  }

  @Delete('persons/:id')
  @Roles(Role.ADMIN, Role.SECURITY_OPERATOR)
  @HttpCode(HttpStatus.NO_CONTENT)
  @ApiOperation({ summary: 'Delete a person and their embeddings' })
  async deletePerson(@Param('id') id: string) {
    await this.facesService.deletePerson(id);
    await this.syncFaces();
  }

  @Get('embeddings')
  @Roles(Role.ADMIN)
  @ApiOperation({ summary: 'Get all face embeddings (for AI engine loading)' })
  getAllEmbeddings() {
    return this.facesService.getAllEmbeddings();
  }

  @Post('persons/:id/embeddings')
  @Roles(Role.ADMIN, Role.SECURITY_OPERATOR)
  @ApiOperation({ summary: 'Add face embedding to a person' })
  async addEmbedding(
    @Param('id') personId: string,
    @Body() body: AddEmbeddingDto,
  ) {
    const saved = await this.facesService.addEmbedding(
      personId,
      body.embedding_vector,
    );
    return { ...saved, engine_sync_pending: !(await this.syncFaces()) };
  }

  @Post('persons/:id/upload-image')
  @Roles(Role.ADMIN, Role.SECURITY_OPERATOR)
  @ApiOperation({ summary: 'Upload face image to extract and save embedding' })
  async uploadImage(@Param('id') personId: string, @Body() body: FaceImageDto) {
    await this.facesService.findOne(personId);
    const embedding = await this.extractEnrollment(body.image_b64);
    const saved = await this.facesService.saveEnrollment(
      personId,
      embedding,
      body.image_b64,
    );
    return { ...saved, engine_sync_pending: !(await this.syncFaces()) };
  }

  private async syncFaces(): Promise<boolean> {
    try {
      if (!this.eventsGateway.isAiEngineConnected()) return false;
      this.eventsGateway.emitToAiEngines(
        'sync_embeddings',
        await this.facesService.getAllEmbeddings(),
      );
      return true;
    } catch {
      this.logger.warn(
        'Enrollment saved; engine will receive templates on reconnect',
      );
      return false;
    }
  }

  private async extractEnrollment(imageB64: string): Promise<number[]> {
    try {
      return await this.eventsGateway.extractFaceEmbedding(imageB64);
    } catch (err: any) {
      const msg: string = err?.message || 'Failed to extract face embedding';
      if (
        msg.includes('not connected') ||
        msg.includes('AI Engine') ||
        msg.includes('timed out') ||
        msg.includes('unavailable')
      ) {
        throw new ServiceUnavailableException(
          'AI Engine is not connected — start the AI engine and try again',
        );
      }
      if (msg.includes('No face detected') || msg.includes('No face')) {
        throw new BadRequestException(
          'No face detected in the image — use a clear front-facing photo',
        );
      }
      throw new BadRequestException(msg);
    }
  }

  @Get('events')
  @ApiOperation({ summary: 'Get face recognition events' })
  @ApiQuery({ name: 'cameraId', required: false })
  @ApiQuery({ name: 'limit', required: false, type: Number })
  getFaceEvents(
    @Query('cameraId') cameraId?: string,
    @Query('limit', new DefaultValuePipe(50), ParseIntPipe) limit?: number,
  ) {
    return this.facesService.getFaceEvents(cameraId, limit);
  }

  @Get('unknown')
  @ApiOperation({ summary: 'Get unidentified face events' })
  getUnknownFaces() {
    return this.facesService.getUnknownFaces();
  }
}
