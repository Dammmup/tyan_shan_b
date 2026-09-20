import { Body, Controller, Get, Param, Post, Query } from '@nestjs/common';
import { ApiBearerAuth, ApiQuery, ApiTags } from '@nestjs/swagger';
import { CurrentUser, Permissions } from '../../common/decorators';
import { Permission } from '../../common/enums';
import { JwtPayload } from '../../common/interfaces/jwt-payload.interface';
import { tenantFilter } from '../../common/utils/tenant';
import { FiscalService } from './fiscal.service';
import { PaymentsService } from './payments.service';
import { CreatePaymentDto } from './payments.dto';

@ApiTags('payments')
@ApiBearerAuth()
@Controller('payments')
export class PaymentsController {
  constructor(
    private readonly paymentsService: PaymentsService,
    private readonly fiscal: FiscalService,
  ) {}

  @Post()
  @Permissions(Permission.PAYMENT_CREATE)
  create(@CurrentUser() user: JwtPayload, @Body() dto: CreatePaymentDto) {
    return this.paymentsService.create(user, dto);
  }

  /** Checks the OFD has not accepted yet — these block the shift close. */
  @Get('fiscal/unsent')
  @ApiQuery({ name: 'restaurantId', required: false })
  @Permissions(Permission.PAYMENT_CREATE)
  async unsent(
    @CurrentUser() user: JwtPayload,
    @Query('restaurantId') restaurantId?: string,
  ) {
    const tenant = tenantFilter(user, restaurantId);
    const rows = await this.fiscal.unsentReceipts(tenant.restaurantId);
    return rows.map((p) => ({
      paymentId: String(p._id),
      orderId: String(p.orderId),
      amountTiyns: p.amountTiyns,
      method: p.method,
      attempts: p.fiscalAttempts,
      error: p.fiscalError,
      createdAt: (p as unknown as { createdAt?: Date }).createdAt,
    }));
  }

  @Post('fiscal/:id/retry')
  @Permissions(Permission.PAYMENT_CREATE)
  retry(@Param('id') id: string) {
    return this.fiscal.retryReceipt(id);
  }

  /** Interim register totals. Does not close the shift. */
  @Post('fiscal/x-report')
  @ApiQuery({ name: 'restaurantId', required: false })
  @Permissions(Permission.SHIFT_CLOSE)
  xReport(
    @CurrentUser() user: JwtPayload,
    @Query('restaurantId') restaurantId?: string,
  ) {
    const tenant = tenantFilter(user, restaurantId);
    return this.fiscal.xReport(tenant.restaurantId);
  }
}
