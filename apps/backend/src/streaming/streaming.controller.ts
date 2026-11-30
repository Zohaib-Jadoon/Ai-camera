import { Controller, Post, Body, UseGuards } from '@nestjs/common';
import { StreamingService } from './streaming.service';
import { JwtAuthGuard } from '../auth/jwt-auth.guard';
import { RolesGuard } from '../auth/roles.guard';
import { Roles } from '../auth/roles.decorator';
import { Role } from '@prisma/client';
import { ApiTags, ApiBearerAuth, ApiOperation } from '@nestjs/swagger';
import { TestConnectionDto } from './dto/streaming.dto';

@ApiTags('streaming')
@ApiBearerAuth()
@Controller('streaming')
@UseGuards(JwtAuthGuard, RolesGuard)
export class StreamingController {
  constructor(private streamingService: StreamingService) {}

  @Post('test')
  @Roles(Role.ADMIN, Role.SECURITY_OPERATOR)
  @ApiOperation({ summary: 'Test RTSP connection' })
  testConnection(@Body() body: TestConnectionDto) {
    return this.streamingService.testRtspConnection(body.rtspUrl);
  }
}
