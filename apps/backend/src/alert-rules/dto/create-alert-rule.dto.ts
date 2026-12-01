import {
  IsString,
  IsNotEmpty,
  IsBoolean,
  IsOptional,
  IsEnum,
  IsIn,
  IsInt,
  IsObject,
  IsArray,
  ValidateNested,
  Min,
  Max,
  Matches,
} from 'class-validator';
import { Type } from 'class-transformer';
import { AlertSeverity } from '@prisma/client';

export class AlertRuleScheduleDto {
  @IsInt()
  @Min(0)
  @Max(6)
  day_of_week: number;

  @IsString()
  @Matches(/^([01]\d|2[0-3]):[0-5]\d$/, {
    message: 'start_time must use HH:mm 24-hour format',
  })
  start_time: string;

  @IsString()
  @Matches(/^([01]\d|2[0-3]):[0-5]\d$/, {
    message: 'end_time must use HH:mm 24-hour format',
  })
  end_time: string;
}

export class CreateAlertRuleDto {
  @IsString()
  @IsNotEmpty()
  name: string;

  @IsBoolean()
  @IsOptional()
  enabled?: boolean;

  @IsString()
  @IsOptional()
  camera_id?: string;

  @IsString()
  @IsOptional()
  zone_id?: string;

  @IsString()
  @IsOptional()
  object_type?: string;

  @IsString()
  @IsNotEmpty()
  alert_type: string;

  @IsEnum(AlertSeverity)
  @IsOptional()
  severity?: AlertSeverity;

  @IsIn(['ALWAYS', 'SCHEDULED'])
  @IsOptional()
  schedule_mode?: string;

  @IsInt()
  @Min(0)
  @Max(86400)
  @IsOptional()
  cooldown_sec?: number;

  @IsObject()
  @IsOptional()
  actions?: Record<string, boolean>;

  @IsOptional()
  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => AlertRuleScheduleDto)
  schedules?: AlertRuleScheduleDto[];
}
