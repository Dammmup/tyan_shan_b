import {
  IsBoolean,
  IsIn,
  IsInt,
  IsNotEmpty,
  IsOptional,
  IsString,
  IsTimeZone,
  Max,
  Min,
  ValidateNested,
} from 'class-validator';
import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import { BILL_EDIT_ROLES, PREPAYMENT_RECEIPT_MODES } from './restaurant.schema';
import type { BillEditRole, PrepaymentReceiptMode } from './restaurant.schema';

const FISCAL_MODES = ['off', 'mock', 'webkassa'];

export class FiscalConfigDto {
  @ApiPropertyOptional({ enum: FISCAL_MODES })
  @IsOptional()
  @IsIn(FISCAL_MODES)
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
    deprecated: true,
    description: 'Ignored: the tax code follows from vatEnabled',
  })
  @IsOptional()
  @IsInt()
  taxType?: number;

  @ApiPropertyOptional({
    enum: PREPAYMENT_RECEIPT_MODES,
    description: 'When the receipt for a deposit is issued',
  })
  @IsOptional()
  @IsIn(PREPAYMENT_RECEIPT_MODES)
  prepaymentReceipt?: PrepaymentReceiptMode;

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

const PERCENT = { minimum: 0, maximum: 100 };

export class DiscountLimitsDto {
  @ApiPropertyOptional(PERCENT)
  @IsOptional()
  @IsInt()
  @Min(0)
  @Max(100)
  SENIOR_WAITER?: number;

  @ApiPropertyOptional(PERCENT)
  @IsOptional()
  @IsInt()
  @Min(0)
  @Max(100)
  CASHIER?: number;

  @ApiPropertyOptional(PERCENT)
  @IsOptional()
  @IsInt()
  @Min(0)
  @Max(100)
  MANAGER?: number;
}

export class RestaurantPolicyDto {
  @ApiPropertyOptional({
    enum: BILL_EDIT_ROLES,
    description: 'Lowest role that may shrink a bill after the pre-check',
  })
  @IsOptional()
  @IsIn(BILL_EDIT_ROLES)
  billEditMinRole?: BillEditRole;

  @ApiPropertyOptional({ type: DiscountLimitsDto })
  @IsOptional()
  @ValidateNested()
  @Type(() => DiscountLimitsDto)
  discountLimits?: DiscountLimitsDto;

  @ApiPropertyOptional({ description: 'Round bills to whole tenge' })
  @IsOptional()
  @IsBoolean()
  roundToTenge?: boolean;
}

export class CreateRestaurantDto {
  @ApiProperty()
  @IsString()
  @IsNotEmpty()
  name!: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  address?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsTimeZone({ message: 'Такого часового пояса нет, например Asia/Almaty' })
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
  @IsNotEmpty()
  name?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  address?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsTimeZone({ message: 'Такого часового пояса нет, например Asia/Almaty' })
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

  @ApiPropertyOptional({ type: RestaurantPolicyDto })
  @IsOptional()
  @ValidateNested()
  @Type(() => RestaurantPolicyDto)
  policy?: RestaurantPolicyDto;
}
