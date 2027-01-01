import {
  IsBoolean,
  IsInt,
  IsOptional,
  IsString,
  Max,
  Min,
  ValidateNested,
} from 'class-validator';
import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Type } from 'class-transformer';

export class FiscalConfigDto {
  @ApiPropertyOptional({ description: 'off | mock | webkassa' })
  @IsOptional()
  @IsString()
  mode?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  apiUrl?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  login?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  password?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  cashboxUniqueNumber?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  apiKey?: string;

  @ApiPropertyOptional({
    description: 'VAT payer (false for the simplified regime)',
  })
  @IsOptional()
  @IsBoolean()
  vatEnabled?: boolean;

  @ApiPropertyOptional({
    description: 'VAT percent, used only when vatEnabled',
  })
  @IsOptional()
  @IsInt()
  @Min(0)
  @Max(100)
  taxPercent?: number;

  @ApiPropertyOptional({
    description: 'Webkassa TaxType code (100 = without VAT)',
  })
  @IsOptional()
  @IsInt()
  taxType?: number;

  @ApiPropertyOptional({
    description: 'Override for the sale-receipt endpoint path',
  })
  @IsOptional()
  @IsString()
  checkPath?: string;

  @ApiPropertyOptional({
    description: 'Override for the Z-report endpoint path',
  })
  @IsOptional()
  @IsString()
  zReportPath?: string;

  @ApiPropertyOptional({
    description: 'Override for the X-report endpoint path',
  })
  @IsOptional()
  @IsString()
  xReportPath?: string;

  @ApiPropertyOptional({
    description: 'Override for the cash-operation endpoint path',
  })
  @IsOptional()
  @IsString()
  moneyOperationPath?: string;
}

export class CreateRestaurantDto {
  @ApiProperty()
  @IsString()
  name!: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  address?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  timezone?: string;

  @ApiPropertyOptional({ description: 'Service charge percent 0-100' })
  @IsOptional()
  @IsInt()
  @Min(0)
  @Max(100)
  serviceChargePercent?: number;
}

export class UpdateRestaurantDto {
  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  name?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  address?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  timezone?: string;

  @ApiPropertyOptional({ description: 'Service charge percent 0-100' })
  @IsOptional()
  @IsInt()
  @Min(0)
  @Max(100)
  serviceChargePercent?: number;

  @ApiPropertyOptional({ type: FiscalConfigDto })
  @IsOptional()
  @ValidateNested()
  @Type(() => FiscalConfigDto)
  fiscal?: FiscalConfigDto;
}
