import { ApiProperty } from '@nestjs/swagger';
import { IsNotEmpty, IsString, MaxLength } from 'class-validator';

export class GithubLoginDto {
  @ApiProperty({
    description: 'Server-exchanged Supabase access token for a confirmed GitHub identity',
  })
  @IsString()
  @IsNotEmpty()
  @MaxLength(8192)
  readonly identityAccessToken!: string;
}
