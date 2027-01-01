import {
  IsEmail,
  IsOptional,
  IsString,
  Matches,
  MaxLength,
  MinLength,
} from 'class-validator';
import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';

export class LoginDto {
  @ApiProperty()
  @IsEmail()
  email!: string;

  @ApiProperty()
  @IsString()
  @MinLength(6)
  password!: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  restaurantId?: string;
}

export class LoginPinDto {
  @ApiProperty()
  @IsString()
  @Matches(/^\d{4,8}$/, { message: 'PIN состоит из 4–8 цифр' })
  pin!: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  restaurantId?: string;
}

export class RefreshDto {
  @ApiProperty()
  @IsString()
  refreshToken!: string;
}

export class LogoutDto {
  @ApiPropertyOptional({ description: 'Omit to sign out on every device' })
  @IsOptional()
  @IsString()
  refreshToken?: string;
}

export class ChangePasswordDto {
  @ApiProperty()
  @IsString()
  @MinLength(6)
  currentPassword!: string;

  @ApiProperty()
  @IsString()
  @MinLength(8, { message: 'Новый пароль должен быть не короче 8 символов' })
  @MaxLength(72)
  newPassword!: string;
}
