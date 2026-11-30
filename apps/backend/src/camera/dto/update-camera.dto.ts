import {
  IsString,
  IsOptional,
  IsIn,
  Matches,
  IsBoolean,
  IsInt,
  Min,
  Max,
  IsNumber,
  MaxLength,
  IsUUID,
} from 'class-validator';

export class UpdateCameraDto {
  @IsOptional() @IsUUID() group_id?: string | null;
  @IsOptional()
  @IsIn(['OFF', 'INSIDE', 'ENTRY', 'EXIT'])
  movement_role?: string;
  @IsOptional() @IsBoolean() face_enabled?: boolean;
  @IsOptional() @IsIn([320, 640, 960, 1280]) face_det_size?: number;
  @IsOptional() @IsInt() @Min(32) @Max(512) face_min_pixels?: number;
  @IsOptional() @IsNumber() @Min(0.4) @Max(0.95) face_match_threshold?: number;
  @IsOptional()
  @IsIn(['OFF', 'OBSERVE', 'ENTRY', 'EXIT'])
  attendance_role?: string;
  @IsOptional() @IsBoolean() reid_enabled?: boolean;
  @IsOptional() @IsString() @MaxLength(80) reid_group?: string;
  @IsOptional() @IsBoolean() count_enabled?: boolean;
  @IsOptional()
  @IsString()
  name?: string;

  @IsOptional()
  @IsString()
  @Matches(/^rtsps?:\/\/.+/, {
    message:
      'rtsp_url must be a valid RTSP URL starting with rtsp:// or rtsps://',
  })
  rtsp_url?: string;

  @IsOptional()
  @IsString()
  @Matches(/^rtsps?:\/\/.+/, {
    message:
      'detect_url must be a valid RTSP URL starting with rtsp:// or rtsps://',
  })
  detect_url?: string;

  @IsOptional()
  @IsString()
  @Matches(/^rtsps?:\/\/.+/, {
    message:
      'record_url must be a valid RTSP URL starting with rtsp:// or rtsps://',
  })
  record_url?: string;

  @IsOptional()
  @IsString()
  location?: string;

  @IsOptional()
  @IsIn(['ONLINE', 'OFFLINE', 'ERROR'])
  status?: 'ONLINE' | 'OFFLINE' | 'ERROR';

  /** SOP (Standard Operating Procedure) model assigned to this camera. */
  @IsOptional()
  @IsString()
  sop_name?: string;
}
