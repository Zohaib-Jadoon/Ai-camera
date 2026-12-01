import {
  BadRequestException,
  Body,
  Controller,
  Get,
  Param,
  Post,
  Res,
  UseGuards,
} from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { Role } from '@prisma/client';
import { Response } from 'express';
import { JwtAuthGuard } from '../auth/jwt-auth.guard';
import { Public } from '../auth/public.decorator';
import { Roles } from '../auth/roles.decorator';
import { RolesGuard } from '../auth/roles.guard';
import { UploadSnapshotDto } from './dto/upload-snapshot.dto';
import { SnapshotAuthGuard } from './snapshot-auth.guard';
import { StorageService } from './storage.service';

@ApiTags('storage')
@Controller('storage')
export class StorageController {
  constructor(private readonly storageService: StorageService) {}

  @Post('snapshot/:cameraId')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(Role.ADMIN, Role.SECURITY_OPERATOR)
  @ApiBearerAuth()
  async uploadSnapshot(
    @Param('cameraId') cameraId: string,
    @Body() body: UploadSnapshotDto,
  ) {
    if (!/^[a-zA-Z0-9_-]{1,128}$/.test(cameraId)) {
      throw new BadRequestException('Invalid cameraId format');
    }
    const url = await this.storageService.saveSnapshotBase64(
      cameraId,
      body.image,
    );
    return { url };
  }

  @Get('snapshot/:cameraId/:filename')
  @Public()
  @UseGuards(SnapshotAuthGuard)
  async serveSnapshot(
    @Param('cameraId') cameraId: string,
    @Param('filename') filename: string,
    @Res() res: Response,
  ) {
    const result = await this.storageService.getSnapshot(cameraId, filename);
    res.setHeader('Content-Type', result.contentType);
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Cache-Control', 'private, max-age=300');
    if (result.contentLength !== undefined) {
      res.setHeader('Content-Length', String(result.contentLength));
    }

    if (result.kind === 'file') {
      return res.sendFile(result.filepath);
    }

    result.stream.on('error', () => {
      if (!res.headersSent) {
        res.status(404).json({ message: 'Snapshot not found' });
      } else {
        res.destroy();
      }
    });
    return result.stream.pipe(res);
  }
}
