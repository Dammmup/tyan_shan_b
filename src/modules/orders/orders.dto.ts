import {
  IsArray,
  IsIn,
  IsInt,
  IsMongoId,
  IsOptional,
  IsString,
  MaxLength,
  Min,
  ValidateNested,
} from 'class-validator';
import { Type } from 'class-transformer';
import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { TENDERS } from '../../common/enums';
import type { Tender } from '../../common/enums';

export class OrderItemInputDto {
  @ApiProperty()
  @IsMongoId()
  productId!: string;

  @ApiProperty()
  @IsInt()
  @Min(1)
  quantity!: number;

  @ApiPropertyOptional()
  @IsOptional()
  @IsArray()
  @IsMongoId({ each: true })
  modifierIds?: string[];

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  @MaxLength(200)
  note?: string;
}

export class CreateOrderDto {
  @ApiProperty()
  @IsMongoId()
  tableId!: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsInt()
  @Min(1)
  guests?: number;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  note?: string;

  @ApiPropertyOptional({ type: [OrderItemInputDto] })
  @IsOptional()
  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => OrderItemInputDto)
  items?: OrderItemInputDto[];

  @ApiPropertyOptional()
  @IsOptional()
  @IsMongoId()
  restaurantId?: string;
}

export class AddOrderItemDto extends OrderItemInputDto {
  @ApiPropertyOptional({
    description: 'Client-generated id; repeating it does not repeat the dish',
  })
  @IsOptional()
  @IsString()
  @MaxLength(64)
  clientRequestId?: string;
}

export class CreateSubOrderDto {
  @ApiPropertyOptional({
    description: 'Specific NEW item ids; default all NEW',
  })
  @IsOptional()
  @IsArray()
  @IsMongoId({ each: true })
  itemIds?: string[];
}

export class TransferOrderDto {
  @ApiProperty({ description: 'Target table ObjectId' })
  @IsMongoId()
  targetTableId!: string;

  @ApiPropertyOptional({
    description:
      'Item ids to move; omit to transfer all non-served active items',
  })
  @IsOptional()
  @IsArray()
  @IsMongoId({ each: true })
  itemIds?: string[];
}

export class SetPrepaidDto {
  @ApiProperty({ description: 'Prepaid amount in tiyns (0 clears)' })
  @IsInt()
  @Min(0)
  amountTiyns!: number;

  @ApiPropertyOptional({ enum: TENDERS })
  @IsOptional()
  @IsIn(TENDERS)
  method?: Tender;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  @MaxLength(200)
  note?: string;
}

export class MarkServedDto {
  @ApiPropertyOptional({ description: 'Ready item ids; default all ready' })
  @IsOptional()
  @IsArray()
  @IsMongoId({ each: true })
  itemIds?: string[];
}
