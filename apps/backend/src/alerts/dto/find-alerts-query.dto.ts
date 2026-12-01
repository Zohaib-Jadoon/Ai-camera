import { IsEnum, IsInt, IsOptional, IsString, Max, Min } from 'class-validator';
import { Type } from 'class-transformer';
import { ApiPropertyOptional } from '@nestjs/swagger';
import { AlertStatus } from '@prisma/client';

export class FindAlertsQueryDto {
  @ApiPropertyOptional({ enum: AlertStatus })
  @IsOptional()
  @IsEnum(AlertStatus, {
    message: 'status must be PENDING, ACKNOWLEDGED, or RESOLVED',
  })
  status?: AlertStatus;

  @ApiPropertyOptional({ type: String })
  @IsOptional()
  @IsString()
  assignee?: string;

  @ApiPropertyOptional({
    type: Number,
    minimum: 1,
    maximum: 500,
    default: 100,
  })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(500)
  limit?: number;
}
