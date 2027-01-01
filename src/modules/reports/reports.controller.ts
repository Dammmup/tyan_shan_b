import { Controller, Get, Param, Query } from '@nestjs/common';
import { ApiBearerAuth, ApiQuery, ApiTags } from '@nestjs/swagger';
import { CurrentUser, Permissions } from '../../common/decorators';
import { Permission } from '../../common/enums';
import { JwtPayload } from '../../common/interfaces/jwt-payload.interface';
import { ReportsService } from './reports.service';
import type { ReportScopeQuery } from './reports.service';

/**
 * Every report takes the same scope: one day (`date`), a range
 * (`dateFrom`/`dateTo`) or a single shift (`shiftId`, which beats the dates).
 */
@ApiTags('reports')
@ApiBearerAuth()
@ApiQuery({ name: 'restaurantId', required: false })
@ApiQuery({ name: 'date', required: false, description: 'YYYY-MM-DD' })
@ApiQuery({ name: 'dateFrom', required: false, description: 'YYYY-MM-DD' })
@ApiQuery({ name: 'dateTo', required: false, description: 'YYYY-MM-DD' })
@ApiQuery({ name: 'shiftId', required: false })
@Controller('reports')
export class ReportsController {
  constructor(private readonly reportsService: ReportsService) {}

  private scope(q: ReportScopeQuery): ReportScopeQuery {
    return {
      restaurantId: q.restaurantId,
      date: q.date,
      dateFrom: q.dateFrom,
      dateTo: q.dateTo,
      shiftId: q.shiftId,
      limit: q.limit,
    };
  }

  @Get('dashboard/today')
  @Permissions(Permission.REPORT_VIEW)
  dashboard(@CurrentUser() user: JwtPayload, @Query() q: ReportScopeQuery) {
    return this.reportsService.dashboardToday(user, this.scope(q));
  }

  @Get('by-waiters')
  @Permissions(Permission.REPORT_VIEW)
  byWaiters(@CurrentUser() user: JwtPayload, @Query() q: ReportScopeQuery) {
    return this.reportsService.byWaiters(user, this.scope(q));
  }

  @Get('by-products')
  @Permissions(Permission.REPORT_VIEW)
  byProducts(@CurrentUser() user: JwtPayload, @Query() q: ReportScopeQuery) {
    return this.reportsService.byProducts(user, this.scope(q));
  }

  @Get('by-payment-methods')
  @Permissions(Permission.REPORT_VIEW)
  byPaymentMethods(
    @CurrentUser() user: JwtPayload,
    @Query() q: ReportScopeQuery,
  ) {
    return this.reportsService.byPaymentMethods(user, this.scope(q));
  }

  @Get('cancellations')
  @Permissions(Permission.REPORT_VIEW)
  cancellations(@CurrentUser() user: JwtPayload, @Query() q: ReportScopeQuery) {
    return this.reportsService.cancellations(user, this.scope(q));
  }

  @Get('shifts/:id')
  @Permissions(Permission.REPORT_VIEW)
  shiftReport(@CurrentUser() user: JwtPayload, @Param('id') id: string) {
    return this.reportsService.shiftReport(user, id);
  }
}
