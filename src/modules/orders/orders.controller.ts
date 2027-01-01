import {
  Body,
  Controller,
  Delete,
  Get,
  Param,
  Post,
  Query,
} from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { CurrentUser, Permissions } from '../../common/decorators';
import { Permission } from '../../common/enums';
import { JwtPayload } from '../../common/interfaces/jwt-payload.interface';
import { DepositsService } from '../payments/deposits.service';
import { OrderKitchenService } from './order-kitchen.service';
import { OrderTransferService } from './order-transfer.service';
import { OrdersService } from './orders.service';
import { PrecheckService } from './precheck.service';
import {
  AddOrderItemDto,
  CreateOrderDto,
  CreateSubOrderDto,
  MarkServedDto,
  SetPrepaidDto,
  TransferOrderDto,
} from './orders.dto';

@ApiTags('orders')
@ApiBearerAuth()
@Controller('orders')
export class OrdersController {
  constructor(
    private readonly ordersService: OrdersService,
    private readonly kitchen: OrderKitchenService,
    private readonly transfers: OrderTransferService,
    private readonly prechecks: PrecheckService,
    private readonly deposits: DepositsService,
  ) {}

  @Post()
  @Permissions(Permission.ORDER_CREATE)
  create(@CurrentUser() user: JwtPayload, @Body() dto: CreateOrderDto) {
    return this.ordersService.create(user, dto);
  }

  @Get()
  @Permissions(Permission.ORDER_VIEW)
  list(
    @CurrentUser() user: JwtPayload,
    @Query('restaurantId') restaurantId?: string,
    @Query('status') status?: string,
    @Query('limit') limit?: string,
  ) {
    return this.ordersService.list(
      user,
      restaurantId,
      status,
      limit ? Number(limit) : undefined,
    );
  }

  @Get('by-table/:tableId')
  @Permissions(Permission.ORDER_VIEW)
  getByTable(
    @CurrentUser() user: JwtPayload,
    @Param('tableId') tableId: string,
    @Query('restaurantId') restaurantId?: string,
  ) {
    return this.ordersService.getOpenByTable(user, tableId, restaurantId);
  }

  @Get(':id')
  @Permissions(Permission.ORDER_VIEW)
  get(@CurrentUser() user: JwtPayload, @Param('id') id: string) {
    return this.ordersService.getById(user, id);
  }

  @Post(':id/items')
  @Permissions(Permission.ORDER_CREATE)
  addItem(
    @CurrentUser() user: JwtPayload,
    @Param('id') id: string,
    @Body() dto: AddOrderItemDto,
  ) {
    return this.ordersService.addItem(user, id, dto);
  }

  @Delete(':id/items/:itemId')
  @Permissions(Permission.ORDER_CANCEL)
  cancelItem(
    @CurrentUser() user: JwtPayload,
    @Param('id') id: string,
    @Param('itemId') itemId: string,
  ) {
    return this.ordersService.cancelItem(user, id, itemId);
  }

  @Post(':id/cancel')
  @Permissions(Permission.ORDER_CANCEL)
  cancelOrder(@CurrentUser() user: JwtPayload, @Param('id') id: string) {
    return this.ordersService.cancelOrder(user, id);
  }

  @Post(':id/prepaid')
  @Permissions(Permission.PAYMENT_CREATE)
  async setPrepaid(
    @CurrentUser() user: JwtPayload,
    @Param('id') id: string,
    @Body() dto: SetPrepaidDto,
  ) {
    await this.deposits.setDeposit(user, id, dto);
    return this.ordersService.getById(user, id);
  }

  @Post(':id/transfer')
  @Permissions(Permission.ORDER_CREATE)
  transfer(
    @CurrentUser() user: JwtPayload,
    @Param('id') id: string,
    @Body() dto: TransferOrderDto,
  ) {
    return this.transfers.transfer(user, id, dto);
  }

  @Post(':id/suborders')
  @Permissions(Permission.ORDER_CREATE)
  sendToKitchen(
    @CurrentUser() user: JwtPayload,
    @Param('id') id: string,
    @Body() dto: CreateSubOrderDto,
  ) {
    return this.kitchen.send(user, id, dto);
  }

  /** The waiter has carried ready dishes to the table. */
  @Post(':id/served')
  @Permissions(Permission.ORDER_CREATE)
  served(
    @CurrentUser() user: JwtPayload,
    @Param('id') id: string,
    @Body() dto: MarkServedDto,
  ) {
    return this.kitchen.served(user, id, dto.itemIds);
  }

  @Post(':id/precheck')
  @Permissions(Permission.ORDER_CREATE)
  printPrecheck(@CurrentUser() user: JwtPayload, @Param('id') id: string) {
    return this.prechecks.printFor(user, id);
  }
}
