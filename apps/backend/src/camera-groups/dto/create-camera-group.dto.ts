import {
  IsArray,
  IsNotEmpty,
  IsOptional,
  IsString,
  IsUUID,
  MaxLength,
} from 'class-validator';

export class CreateCameraGroupDto {
  @IsString()
  @IsNotEmpty()
  @MaxLength(120)
  name: string;

  @IsString()
  @IsOptional()
  @MaxLength(200)
  location?: string;

  @IsArray()
  @IsUUID('4', { each: true })
  @IsOptional()
  cameraIds?: string[];
}
