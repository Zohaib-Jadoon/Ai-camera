import {
  IsString,
  IsNotEmpty,
  IsBoolean,
  IsOptional,
  IsEnum,
  IsIn,
  IsInt,
  IsArray,
  ValidateNested,
  Min,
  Max,
} from 'class-validator';
import { Type } from 'class-transformer';
import { AlertSeverity } from '@prisma/client';

export const ESCALATION_CHANNELS = ['email', 'webhook'] as const;
export type EscalationChannel = (typeof ESCALATION_CHANNELS)[number];

export class EscalationStepDto {
  @IsInt()
  @Min(1)
  step_number: number;

  @IsInt()
  @Min(0)
  @Max(10080)
  delay_min: number;

  @IsIn(ESCALATION_CHANNELS, {
    message: 'channel must be one of: email, webhook',
  })
  channel: EscalationChannel;

  @IsString()
  @IsNotEmpty()
  target: string;
}

export class CreateEscalationPolicyDto {
  @IsString()
  @IsNotEmpty()
  name: string;

  @IsBoolean()
  @IsOptional()
  enabled?: boolean;

  @IsString()
  @IsOptional()
  alert_type?: string;

  @IsEnum(AlertSeverity)
  @IsOptional()
  min_severity?: AlertSeverity;

  @IsOptional()
  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => EscalationStepDto)
  steps?: EscalationStepDto[];
}
