import {
  IsString,
  IsNotEmpty,
  IsOptional,
  IsArray,
  IsNumber,
  ArrayNotEmpty,
  ArrayMinSize,
  ArrayMaxSize,
  IsBoolean,
  IsInt,
  Min,
  Max,
  IsTimeZone,
  IsUUID,
  ArrayUnique,
  MaxLength,
  Matches,
} from 'class-validator';
import { Type } from 'class-transformer';
import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';

export class FindPersonsQueryDto {
  @ApiPropertyOptional({ description: 'Filter by person tag' })
  @IsOptional()
  @IsString()
  tag?: string;

  @ApiPropertyOptional({ minimum: 1, maximum: 200, default: 100 })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(200)
  take?: number;

  @ApiPropertyOptional({ minimum: 1, maximum: 200 })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(200)
  limit?: number;

  @ApiPropertyOptional({ minimum: 0, default: 0 })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(0)
  skip?: number;
}

export class FindFaceEventsQueryDto {
  @ApiPropertyOptional({ description: 'Filter by camera ID' })
  @IsOptional()
  @IsString()
  cameraId?: string;

  @ApiPropertyOptional({ minimum: 1, maximum: 200, default: 50 })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(200)
  limit?: number;
}

export class CreatePersonDto {
  @IsOptional()
  @IsString()
  @MaxLength(4_000_000)
  @Matches(/^(?:data:image\/(?:jpeg|png|webp);base64,)?[A-Za-z0-9+/]+={0,2}$/, {
    message: 'Use a JPEG, PNG or WebP face photo',
  })
  image_b64?: string;
  @ApiProperty({ description: 'Person full name' })
  @IsString()
  @IsNotEmpty()
  name: string;

  @ApiProperty({
    description: 'Tag: Employee, Family, Visitor, VIP, Blacklisted',
    required: false,
  })
  @IsString()
  @IsOptional()
  tag?: string;

  @ApiProperty({ description: 'URL to reference photo', required: false })
  @IsString()
  @IsOptional()
  photo_url?: string;

  @ApiProperty({
    description:
      'Custom alert message when person is detected, e.g. "VIP Sarah has arrived"',
    required: false,
  })
  @IsString()
  @IsOptional()
  alert_message?: string;

  @ApiProperty({
    description: 'Whether to trigger alerts when this person is detected',
    required: false,
    default: false,
  })
  @IsBoolean()
  @IsOptional()
  alert_enabled?: boolean;
}

export class UpdatePersonDto {
  @IsOptional() @IsBoolean() room_entry_alerts?: boolean;
  @IsOptional() @IsBoolean() room_exit_alerts?: boolean;
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(200)
  @ArrayUnique()
  @IsUUID('all', { each: true })
  room_camera_ids?: string[];
  @IsOptional() @IsInt() @Min(2) @Max(300) room_cooldown_sec?: number;
  @IsOptional() @IsBoolean() attendance_enabled?: boolean;
  @IsOptional() @IsTimeZone() attendance_timezone?: string;
  @IsOptional() @IsInt() @Min(0) @Max(1439) shift_start_minute?: number;
  @IsOptional() @IsInt() @Min(0) @Max(1439) shift_end_minute?: number;
  @ApiProperty({ description: 'Person full name', required: false })
  @IsString()
  @IsOptional()
  name?: string;

  @ApiProperty({
    description: 'Tag: Employee, Family, Visitor, VIP, Blacklisted',
    required: false,
  })
  @IsString()
  @IsOptional()
  tag?: string;

  @ApiProperty({ description: 'URL to reference photo', required: false })
  @IsString()
  @IsOptional()
  photo_url?: string;

  @ApiProperty({
    description: 'Custom alert message when person is detected',
    required: false,
  })
  @IsString()
  @IsOptional()
  alert_message?: string;

  @ApiProperty({
    description: 'Whether to trigger alerts when this person is detected',
    required: false,
  })
  @IsBoolean()
  @IsOptional()
  alert_enabled?: boolean;
}

export class FaceImageDto {
  @IsString()
  @IsNotEmpty()
  @MaxLength(4_000_000)
  @Matches(/^(?:data:image\/(?:jpeg|png|webp);base64,)?[A-Za-z0-9+/]+={0,2}$/, {
    message: 'Use a JPEG, PNG or WebP face photo',
  })
  image_b64: string;
}

export class AddEmbeddingDto {
  @ApiProperty({
    description:
      'Face embedding vector — typically 512 floats from InsightFace',
    type: [Number],
    minItems: 128,
    maxItems: 1024,
  })
  @IsArray()
  @ArrayNotEmpty()
  @ArrayMinSize(128, {
    message: 'Embedding vector must have at least 128 dimensions',
  })
  @ArrayMaxSize(1024, {
    message: 'Embedding vector must have at most 1024 dimensions',
  })
  @IsNumber(
    {},
    {
      each: true,
      message: 'Every element in embedding_vector must be a number',
    },
  )
  embedding_vector: number[];
}
