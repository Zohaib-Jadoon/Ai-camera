import { Body, Controller, Get, Patch, Req, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { JwtAuthGuard } from '../auth/jwt-auth.guard';
import { UpdateSettingsDto } from './dto/update-settings.dto';
import { SettingsService } from './settings.service';

interface SettingsRequest {
  user: {
    sub: string;
  };
}

@ApiTags('settings')
@ApiBearerAuth()
@Controller('settings')
@UseGuards(JwtAuthGuard)
export class SettingsController {
  constructor(private readonly settingsService: SettingsService) {}

  @Get()
  @ApiOperation({ summary: "Get current user's settings" })
  findOne(@Req() req: SettingsRequest) {
    return this.settingsService.findByUserId(req.user.sub);
  }

  @Patch()
  @ApiOperation({ summary: "Update current user's settings" })
  update(@Req() req: SettingsRequest, @Body() dto: UpdateSettingsDto) {
    return this.settingsService.update(req.user.sub, dto);
  }
}
