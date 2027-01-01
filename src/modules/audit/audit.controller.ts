import { Controller, Get, Query } from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { CurrentUser, Permissions } from '../../common/decorators';
import { Permission } from '../../common/enums';
import { JwtPayload } from '../../common/interfaces/jwt-payload.interface';
import { resolveRestaurantId } from '../../common/utils/tenant';
import { AuditService } from './audit.service';

@ApiTags('audit')
@ApiBearerAuth()
@Controller('audit')
export class AuditController {
  constructor(private readonly auditService: AuditService) {}

  @Get()
  @Permissions(Permission.AUDIT_VIEW)
  list(
    @CurrentUser() user: JwtPayload,
    @Query('restaurantId') restaurantId?: string,
    @Query('limit') limit?: string,
    @Query('skip') skip?: string,
    @Query('userId') userId?: string,
    @Query('actions') actions?: string,
  ) {
    return this.auditService.list({
      organizationId: user.organizationId,
      restaurantId: resolveRestaurantId(user, restaurantId),
      userId: userId || undefined,
      actions: actions?.split(',').filter(Boolean),
      limit: limit ? Number(limit) : 50,
      skip: skip ? Number(skip) : 0,
    });
  }
}
