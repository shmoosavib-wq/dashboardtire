import { Body, Controller, Get, Param, ParseIntPipe, ParseUUIDPipe, Patch, Post, Query, UseGuards } from '@nestjs/common';
import { UserRole } from '@prisma/client';
import { AuthGuard } from '../common/auth.guard';
import { CurrentUser, type AuthenticatedUser } from '../common/auth';
import { Roles, RolesGuard } from '../common/roles.guard';
import { AddPurchaseProductDto, CreateSupplierSettlementDto, UpdatePurchaseProductDto, UpdateSupplierDebtDto } from './supplier-settlements.dto';
import { SupplierSettlementsService } from './supplier-settlements.service';

@UseGuards(AuthGuard, RolesGuard)
@Roles(UserRole.LEGAL_FINANCE)
@Controller('supplier-settlements')
export class SupplierSettlementsController {
  constructor(private readonly settlements: SupplierSettlementsService) {}

  @Get('eligible-drivers')
  eligibleDrivers() {
    return this.settlements.eligibleDrivers();
  }

  @Get()
  list(
    @Query('page', new ParseIntPipe({ optional: true })) page?: number,
    @Query('pageSize', new ParseIntPipe({ optional: true })) pageSize?: number,
    @Query('search') search?: string,
  ) {
    return this.settlements.list(page, pageSize, search);
  }

  @Post('products')
  addPurchaseProduct(@Body() body: AddPurchaseProductDto, @CurrentUser() actor: AuthenticatedUser) {
    return this.settlements.addPurchaseProduct(body, actor);
  }

  @Patch('products/:productId')
  updatePurchaseProduct(
    @Param('productId', ParseUUIDPipe) productId: string,
    @Body() body: UpdatePurchaseProductDto,
    @CurrentUser() actor: AuthenticatedUser,
  ) {
    return this.settlements.updatePurchaseProduct(productId, body, actor);
  }

  @Post('products/:productId/settlements')
  create(
    @Param('productId', ParseUUIDPipe) productId: string,
    @Body() body: CreateSupplierSettlementDto,
    @CurrentUser() actor: AuthenticatedUser,
  ) {
    return this.settlements.create(productId, body, actor);
  }

  @Patch('products/:productId/debt')
  updateDebt(
    @Param('productId', ParseUUIDPipe) productId: string,
    @Body() body: UpdateSupplierDebtDto,
    @CurrentUser() actor: AuthenticatedUser,
  ) {
    return this.settlements.updateDebt(productId, body, actor);
  }
}
