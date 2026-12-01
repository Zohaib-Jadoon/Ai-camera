import { ApiPropertyOptional } from '@nestjs/swagger';
import { IsOptional, IsString } from 'class-validator';

export class TestConnectionDto {
  @ApiPropertyOptional({
    description: 'Optional RTSP URL override to probe',
  })
  @IsOptional()
  @IsString()
  rtsp_url?: string;
}
