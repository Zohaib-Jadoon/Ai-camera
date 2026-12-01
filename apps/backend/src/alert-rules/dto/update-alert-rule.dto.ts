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
} from 'class-validator';
import { Type } from 'class-transformer';
import { AlertSeverity } from '@prisma/client';
import { AlertRuleScheduleDto } from './create-alert-rule.dto';

export class UpdateAlertRuleDto {
  @IsString()
  @IsNotEmpty()
  @IsOptional()
  name?: string;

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
  @IsOptional()
  alert_type?: string;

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
