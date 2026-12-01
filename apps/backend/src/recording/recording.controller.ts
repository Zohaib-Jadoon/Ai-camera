import {
  Controller,
  Get,
  Post,
  Param,
  Query,
  ParseIntPipe,
  DefaultValuePipe,
  UseGuards,
  Res,
  StreamableFile,
} from '@nestjs/common';
import {
  ApiTags,
  ApiBearerAuth,
  ApiOperation,
  ApiQuery,
} from '@nestjs/swagger';
import { Role } from '@prisma/client';
import { Response } from 'express';
import * as fs from 'fs';
import { JwtAuthGuard } from '../auth/jwt-auth.guard';
import { RolesGuard } from '../auth/roles.guard';
import { Roles } from '../auth/roles.decorator';
import { RecordingService } from './recording.service';

@ApiTags('recordings')
@ApiBearerAuth()
@Controller('recordings')
@UseGuards(JwtAuthGuard, RolesGuard)
export class RecordingController {
  constructor(private readonly recordingService: RecordingService) {}

  @Get()
  @ApiOperation({ summary: 'List all recordings (newest first)' })
  @ApiQuery({
    name: 'trigger',
    required: false,
    description: 'Filter by trigger type',
  })
  @ApiQuery({ name: 'limit', required: false, type: Number })
  findAll(
    @Query('trigger') trigger?: string,
    @Query('limit', new DefaultValuePipe(100), ParseIntPipe) limit?: number,
  ) {
    return this.recordingService.findAll(trigger, limit);
  }

  @Get('camera/:cameraId')
  @ApiOperation({ summary: 'List recordings for a specific camera' })
  @ApiQuery({ name: 'limit', required: false, type: Number })
  findByCamera(
    @Param('cameraId') cameraId: string,
    @Query('limit', new DefaultValuePipe(50), ParseIntPipe) limit?: number,
  ) {
    return this.recordingService.findByCamera(cameraId, limit);
  }

  @Get(':id/download')
  @Roles(Role.ADMIN, Role.SECURITY_OPERATOR)
  @ApiOperation({
    summary: 'Download a privacy-checked, integrity-verified recording',
  })
  async download(
    @Param('id') id: string,
    @Res({ passthrough: true }) res: Response,
  ) {
    const result = await this.recordingService.download(id);
    res.setHeader('Content-Type', 'video/mp4');
    res.setHeader('Content-Length', String(result.size));
    res.setHeader(
      'Content-Digest',
      `sha-256=:${Buffer.from(result.sha256, 'hex').toString('base64')}:`,
    );
    res.setHeader('Cache-Control', 'no-store');

    if (result.filepath) {
      const stream = fs.createReadStream(result.filepath);
      const cleanup = () => {
        void result.cleanup?.();
      };
      res.once('close', cleanup);
      stream.once('error', cleanup);
      return new StreamableFile(stream);
    }

    return new StreamableFile(result.buffer!);
  }

  @Post('purge')
  @Roles(Role.ADMIN)
  @ApiOperation({ summary: 'Manually trigger retention purge (admin use)' })
  @ApiQuery({ name: 'days', required: false, type: Number })
  purge(@Query('days', new DefaultValuePipe(7), ParseIntPipe) days?: number) {
    return this.recordingService.purgeOldClips(days).then((count) => ({
      message: `Purged ${count} recordings older than ${days} days`,
      count,
    }));
  }
}
