import { ApiProperty } from '@nestjs/swagger';
import { IsNotEmpty, IsString, MaxLength } from 'class-validator';

export class OAuthExchangeDto {
  @ApiProperty({
    description: 'Short-lived single-use opaque code from OAuth callback',
  })
  @IsString()
  @IsNotEmpty()
  @MaxLength(256)
  code: string;
}
