import { Body, Controller, Delete, Get, Param, ParseUUIDPipe, Patch, Post, Query, UseGuards } from '@nestjs/common';
import { WorkflowStage } from '@prisma/client';
import { AuthGuard } from '../common/auth.guard';
import { CurrentUser, type AuthenticatedUser } from '../common/auth';
import { RolesGuard } from '../common/roles.guard';
import { ArchiveDriverDto, CreateDriverDto, CreatePurchaseDto, DeletePurchaseDto, RecordInstallmentContactDto, RecordInstallmentPaymentDto, SaveDraftDto, StoreSettlementDto, WorkflowActionDto } from './drivers.dto';
import { DriversService } from './drivers.service';
import { stageLabels } from './workflow';

@UseGuards(AuthGuard, RolesGuard)
@Controller('drivers')
export class DriversController {
  constructor(private readonly drivers: DriversService) {}

  @Get('meta')
  meta() { return { stages: stageLabels }; }

  @Get('stage-counts')
  stageCounts() { return this.drivers.stageCounts(); }

  @Get('installments')
  installments(@CurrentUser() actor: AuthenticatedUser) { return this.drivers.listInstallments(actor); }

  @Get()
  list(@Query('search') search?: string, @Query('stage') stage?: WorkflowStage, @Query('archived') archived?: string, @Query('view') view?: string) {
    return this.drivers.list({ search, stage, archived, view });
  }

  @Post()
  create(@Body() body: CreateDriverDto, @CurrentUser() actor: AuthenticatedUser) { return this.drivers.create(body, actor); }

  @Post(':id/purchases')
  createPurchase(@Param('id', ParseUUIDPipe) id: string, @Body() body: CreatePurchaseDto, @CurrentUser() actor: AuthenticatedUser) {
    return this.drivers.createPurchase(id, body, actor);
  }

  @Delete(':id/purchases/:purchaseId')
  deletePurchase(@Param('id', ParseUUIDPipe) id: string, @Param('purchaseId', ParseUUIDPipe) purchaseId: string, @Body() body: DeletePurchaseDto, @CurrentUser() actor: AuthenticatedUser) {
    return this.drivers.deletePurchase(id, purchaseId, body, actor);
  }

  @Get(':id/purchases')
  purchases(@Param('id', ParseUUIDPipe) id: string) { return this.drivers.listPurchases(id); }

  @Get(':id')
  detail(@Param('id') id: string, @Query('purchaseId') purchaseId?: string) { return this.drivers.detail(id, purchaseId); }

  @Patch(':id/draft')
  saveDraft(@Param('id') id: string, @Body() body: SaveDraftDto, @CurrentUser() actor: AuthenticatedUser, @Query('purchaseId') purchaseId?: string) {
    return this.drivers.saveDraft(id, body, actor, purchaseId);
  }

  @Post(':id/actions')
  action(@Param('id') id: string, @Body() body: WorkflowActionDto, @CurrentUser() actor: AuthenticatedUser, @Query('purchaseId') purchaseId?: string) {
    return this.drivers.action(id, body, actor, purchaseId);
  }

  @Post(':id/back')
  backToPreviousStage(@Param('id', ParseUUIDPipe) id: string, @CurrentUser() actor: AuthenticatedUser, @Query('purchaseId') purchaseId?: string) {
    return this.drivers.backToPreviousStage(id, actor, purchaseId);
  }

  @Post(':id/archive')
  archive(@Param('id') id: string, @Body() body: ArchiveDriverDto, @CurrentUser() actor: AuthenticatedUser) {
    return this.drivers.archive(id, body, actor);
  }

  @Post(':id/restore')
  restore(@Param('id') id: string, @CurrentUser() actor: AuthenticatedUser) {
    return this.drivers.restore(id, actor);
  }

  @Post(':id/store-settlement')
  settleStore(@Param('id') id: string, @Body() body: StoreSettlementDto, @CurrentUser() actor: AuthenticatedUser) {
    return this.drivers.settleStore(id, body, actor);
  }

  @Post(':id/installments/:installmentId/payment')
  recordInstallmentPayment(
    @Param('id') id: string,
    @Param('installmentId') installmentId: string,
    @Body() body: RecordInstallmentPaymentDto,
    @CurrentUser() actor: AuthenticatedUser,
    @Query('purchaseId') purchaseId?: string,
  ) {
    return this.drivers.recordInstallmentPayment(id, installmentId, body, actor, purchaseId);
  }

  @Post(':id/installments/contact-attempts')
  recordInstallmentContact(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() body: RecordInstallmentContactDto,
    @CurrentUser() actor: AuthenticatedUser,
    @Query('purchaseId') purchaseId?: string,
  ) {
    return this.drivers.recordInstallmentContact(id, body, actor, purchaseId);
  }

  @Post(':id/installments')
  createInstallmentPlan(@Param('id') id: string, @CurrentUser() actor: AuthenticatedUser, @Query('purchaseId') purchaseId?: string) {
    return this.drivers.createInstallmentPlan(id, actor, purchaseId);
  }
}
