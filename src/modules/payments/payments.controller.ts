import { Body, Controller, Get, Param, Post, Query } from '@nestjs/common';
import { ApiBearerAuth, ApiQuery, ApiTags } from '@nestjs/swagger';
import { CurrentUser, Permissions } from '../../common/decorators';
import { Permission } from '../../common/enums';
import { JwtPayload } from '../../common/interfaces/jwt-payload.interface';
import { docFilter, tenantFilter } from '../../common/utils/tenant';
import { FiscalService } from './fiscal.service';
import { PaymentsService } from './payments.service';
import { CreatePaymentDto, RefundOrderDto } from './payments.dto';
import { RefundsService } from './refunds.service';

@ApiTags('payments')
@ApiBearerAuth()
@Controller('payments')
export class PaymentsController {
  constructor(
    private readonly paymentsService: PaymentsService,
    private readonly refunds: RefundsService,
    private readonly fiscal: FiscalService,
  ) {}

  @Post()
  @Permissions(Permission.PAYMENT_CREATE)
  create(@CurrentUser() user: JwtPayload, @Body() dto: CreatePaymentDto) {
    return this.paymentsService.create(user, dto);
  }

  /** What is left to return on a paid bill, by dish and by way of payment. */
  @Get('orders/:orderId/refundable')
  @Permissions(Permission.PAYMENT_REFUND)
  refundable(
    @CurrentUser() user: JwtPayload,
    @Param('orderId') orderId: string,
  ) {
    return this.refunds.refundable(user, orderId);
  }

  @Post('orders/:orderId/refund')
  @Permissions(Permission.PAYMENT_REFUND)
  refund(
    @CurrentUser() user: JwtPayload,
    @Param('orderId') orderId: string,
    @Body() dto: RefundOrderDto,
  ) {
    return this.refunds.refundOrder(user, orderId, dto);
  }

  /** Receipts of a bill, to print one again for the guest. */
  @Get('orders/:orderId/receipts')
  @Permissions(Permission.PAYMENT_CREATE)
  receipts(@CurrentUser() user: JwtPayload, @Param('orderId') orderId: string) {
    const { _id, ...tenant } = docFilter(user, orderId);
    return this.fiscal.receiptsOf({ ...tenant, orderId: _id });
  }

  /** Documents the OFD has not accepted yet. */
  @Get('fiscal/unsent')
  @ApiQuery({ name: 'restaurantId', required: false })
  @Permissions(Permission.PAYMENT_CREATE)
  unsent(
    @CurrentUser() user: JwtPayload,
    @Query('restaurantId') restaurantId?: string,
  ) {
    return this.fiscal.unsent(tenantFilter(user, restaurantId).restaurantId);
  }

  /** Send everything the OFD rejected once more. */
  @Post('fiscal/retry')
  @ApiQuery({ name: 'restaurantId', required: false })
  @Permissions(Permission.PAYMENT_CREATE)
  retryAll(
    @CurrentUser() user: JwtPayload,
    @Query('restaurantId') restaurantId?: string,
  ) {
    const tenant = tenantFilter(user, restaurantId);
    return this.fiscal.retry(tenant, tenant.restaurantId);
  }

  @Post('fiscal/:id/retry')
  @ApiQuery({ name: 'restaurantId', required: false })
  @Permissions(Permission.PAYMENT_CREATE)
  retry(
    @CurrentUser() user: JwtPayload,
    @Param('id') id: string,
    @Query('restaurantId') restaurantId?: string,
  ) {
    const tenant = tenantFilter(user, restaurantId);
    return this.fiscal.retry(
      { ...docFilter(user, id), ...tenant },
      tenant.restaurantId,
    );
  }

  /** Print a receipt again. */
  @Post('fiscal/:id/print')
  @Permissions(Permission.PAYMENT_CREATE)
  print(@CurrentUser() user: JwtPayload, @Param('id') id: string) {
    return this.fiscal.reprint(docFilter(user, id));
  }

  /** Interim register totals. Does not close the shift. */
  @Post('fiscal/x-report')
  @ApiQuery({ name: 'restaurantId', required: false })
  @Permissions(Permission.SHIFT_CLOSE)
  xReport(
    @CurrentUser() user: JwtPayload,
    @Query('restaurantId') restaurantId?: string,
  ) {
    return this.fiscal.xReport(tenantFilter(user, restaurantId).restaurantId);
  }
}
