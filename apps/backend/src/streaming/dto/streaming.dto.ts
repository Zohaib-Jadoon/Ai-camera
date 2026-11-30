import { IsString, IsNotEmpty } from 'class-validator';
import { ApiProperty } from '@nestjs/swagger';

export class TestConnectionDto {
  @ApiProperty()
  @IsString()
  @IsNotEmpty()
  rtspUrl: string;
}
