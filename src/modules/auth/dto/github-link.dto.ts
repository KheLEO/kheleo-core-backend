import { ApiProperty } from '@nestjs/swagger';
import { Equals, IsBoolean, IsNotEmpty, IsString, MaxLength } from 'class-validator';
import { GithubLoginDto } from './github-login.dto';

export class GithubLinkDto extends GithubLoginDto {
  @ApiProperty({ description: 'Existing KheLEO account password' })
  @IsString()
  @IsNotEmpty()
  @MaxLength(256)
  readonly password!: string;

  @ApiProperty({ description: 'Explicit consent to link this GitHub identity', enum: [true] })
  @IsBoolean()
  @Equals(true)
  readonly confirmLink!: boolean;
}
