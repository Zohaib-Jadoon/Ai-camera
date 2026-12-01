import { IsNotEmpty, IsString, MaxLength } from 'class-validator';
import { ApiProperty } from '@nestjs/swagger';

export class UploadSnapshotDto {
  @ApiProperty({
    description: 'Base64-encoded JPEG, PNG, or WebP snapshot image',
  })
  @IsString()
  @IsNotEmpty()
  @MaxLength(15_000_000)
  image: string;
}
