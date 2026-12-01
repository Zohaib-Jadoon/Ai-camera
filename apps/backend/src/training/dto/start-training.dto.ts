import {
  IsIn,
  IsInt,
  IsNotEmpty,
  IsOptional,
  IsString,
  Matches,
  Max,
  MaxLength,
  Min,
} from 'class-validator';
import { Type } from 'class-transformer';

export const SOP_NAME_REGEX = /^[a-z0-9_-]{1,64}$/;

export class StartTrainingDto {
  @IsString()
  @IsNotEmpty()
  @Matches(SOP_NAME_REGEX, {
    message: 'sop_name must match ^[a-z0-9_-]{1,64}$',
  })
  sop_name: string;

  @IsOptional()
  @IsString()
  @MaxLength(200)
  sop_title?: string;

  @IsOptional()
  @IsString()
  @MaxLength(2000)
  sop_description?: string;

  @IsOptional()
  @IsString()
  @MaxLength(200)
  alert_title?: string;

  @IsOptional()
  @IsString()
  @MaxLength(1000)
  alert_message?: string;

  @IsOptional()
  @IsIn(['LOW', 'MEDIUM', 'HIGH', 'CRITICAL'])
  alert_severity?: string;

  @IsOptional()
  @IsString()
  @MaxLength(100)
  target_class?: string;

  @IsOptional()
  @IsIn([true, false, 'true', 'false'])
  generalize_weapon?: boolean | string;

  @IsOptional()
  @IsString()
  @Matches(/^[a-zA-Z0-9._-]{1,64}\.pt$/, {
    message: 'base_model must be a safe .pt model filename',
  })
  base_model?: string;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(500)
  epochs?: number;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(256)
  batch_size?: number;
}
