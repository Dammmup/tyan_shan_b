import {
  IsArray,
  IsEnum,
  IsIn,
  IsInt,
  IsMongoId,
  IsOptional,
  IsString,
  MaxLength,
  Min,
  MinLength,
  ValidateNested,
} from 'class-validator';
import { Type } from 'class-transformer';
import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { PaymentMethod } from '../../common/enums';

export class PaymentSplitDto {
  @ApiProperty({ enum: [PaymentMethod.CASH, PaymentMethod.CARD] })
  @IsIn([PaymentMethod.CASH, PaymentMethod.CARD])
  method!: PaymentMethod;

  @ApiProperty({ description: 'Amount in tiyns' })
  @IsInt()
  @Min(0)
  amountTiyns!: number;
}

export class RefundItemDto {
  @ApiProperty()
  @IsMongoId()
  itemId!: string;

  @ApiProperty({ description: 'Portions to return' })
  @IsInt()
  @Min(1)
  quantity!: number;
}

export class RefundOrderDto {
  @ApiPropertyOptional({
    type: [RefundItemDto],
    description: 'Dishes to return; omit to return the whole bill',
  })
  @IsOptional()
  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => RefundItemDto)
  items?: RefundItemDto[];

  @ApiProperty({ description: 'Why the money is returned' })
  @IsString()
  @MinLength(3)
  @MaxLength(300)
  reason!: string;

  @ApiPropertyOptional({
    enum: [PaymentMethod.CASH, PaymentMethod.CARD],
    description: 'Needed for a partial refund of a bill paid both ways',
  })
  @IsOptional()
  @IsIn([PaymentMethod.CASH, PaymentMethod.CARD])
  method?: PaymentMethod.CASH | PaymentMethod.CARD;
}

export class CreatePaymentDto {
  @ApiProperty()
  @IsMongoId()
  orderId!: string;

  @ApiProperty({ enum: PaymentMethod })
  @IsEnum(PaymentMethod)
  method!: PaymentMethod;

  @ApiProperty({
    description:
      'Amount credited to the check in tiyns (must equal the remaining due)',
  })
  @IsInt()
  @Min(0)
  amountTiyns!: number;

  @ApiPropertyOptional({
    description:
      'Cash handed over by the guest in tiyns; the change is derived from it',
  })
  @IsOptional()
  @IsInt()
  @Min(0)
  receivedCashTiyns?: number;

  @ApiPropertyOptional({ type: [PaymentSplitDto] })
  @IsOptional()
  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => PaymentSplitDto)
  splits?: PaymentSplitDto[];
}
