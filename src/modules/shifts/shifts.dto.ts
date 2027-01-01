import {
  IsBoolean,
  IsEnum,
  IsInt,
  IsMongoId,
  IsOptional,
  IsString,
  MaxLength,
  Min,
} from 'class-validator';
import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { CashOpType } from '../../common/enums';

export class OpenShiftDto {
  @ApiProperty({ description: 'Opening cash in tiyns' })
  @IsInt()
  @Min(0)
  openingCashTiyns!: number;

  @ApiPropertyOptional()
  @IsOptional()
  @IsMongoId()
  restaurantId?: string;
}

export class CloseShiftDto {
  @ApiProperty({ description: 'Actual counted cash in tiyns' })
  @IsInt()
  @Min(0)
  actualCashTiyns!: number;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  closeNote?: string;

  @ApiPropertyOptional({
    description:
      'Close although some receipts have not reached the OFD. They and the Z-report stay in the queue and are sent when the connection is back.',
  })
  @IsOptional()
  @IsBoolean()
  forceWithoutZReport?: boolean;

  @ApiPropertyOptional({
    description: 'Close although guests are still seated at some tables',
  })
  @IsOptional()
  @IsBoolean()
  confirmOpenOrders?: boolean;
}

export class CashOperationDto {
  @ApiProperty({ enum: CashOpType })
  @IsEnum(CashOpType)
  type!: CashOpType;

  @ApiProperty({ description: 'Amount in tiyns' })
  @IsInt()
  @Min(1)
  amountTiyns!: number;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  reason?: string;

  @ApiPropertyOptional({
    description: 'Client-generated id; repeating it does not repeat the move',
  })
  @IsOptional()
  @IsString()
  @MaxLength(64)
  clientRequestId?: string;
}
