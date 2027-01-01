import {
  IsBoolean,
  IsEnum,
  IsInt,
  IsMongoId,
  IsNotEmpty,
  IsOptional,
  IsString,
  Max,
  MaxLength,
  Min,
} from 'class-validator';
import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { ProductionCenter } from '../../common/enums';

export class CreatePrinterDto {
  @ApiProperty()
  @IsString()
  name!: string;

  @ApiProperty({
    enum: ProductionCenter,
    required: false,
    default: ProductionCenter.OTHER,
  })
  @IsOptional()
  @IsEnum(ProductionCenter)
  productionCenter?: ProductionCenter;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  connectionString?: string;

  @ApiPropertyOptional({ default: '127.0.0.1' })
  @IsOptional()
  @IsString()
  ip?: string;

  @ApiPropertyOptional({ default: 9100 })
  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(65535)
  port?: number;

  @ApiPropertyOptional()
  @IsOptional()
  @IsMongoId()
  restaurantId?: string;
}

export class UpdatePrinterDto {
  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  name?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  connectionString?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  ip?: string;

  @ApiPropertyOptional({ enum: ProductionCenter })
  @IsOptional()
  @IsEnum(ProductionCenter)
  productionCenter?: ProductionCenter;

  @ApiPropertyOptional()
  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(65535)
  port?: number;

  @ApiPropertyOptional()
  @IsOptional()
  @IsBoolean()
  isActive?: boolean;
}

export class CreateAgentDto {
  @ApiProperty({ description: 'The computer the printer is connected to' })
  @IsString()
  @IsNotEmpty()
  @MaxLength(60)
  deviceName!: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsMongoId()
  restaurantId?: string;
}
