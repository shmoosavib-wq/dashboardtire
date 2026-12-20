import { BadRequestException, ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import { Prisma, UserRole } from '@prisma/client';
import type { AuthenticatedUser } from '../common/auth';
import { PrismaService } from '../prisma.service';
import { dateOnly, nonEmptyText, positiveMoney } from '../drivers/workflow';
import { SUPPLIER_STORE_NAMES, type AddPurchaseProductDto, type CreateSupplierSettlementDto, type UpdatePurchaseProductDto, type UpdateSupplierDebtDto } from './supplier-settlements.dto';

const settlementDriverStages = ['CONTRACT_CHEQUE', 'DELIVERY_FINAL_DOCS', 'COMPLETED'] as const;
const productMaintenanceStages = ['COMPLETED', 'DELIVERY_FINAL_DOCS'] as const;

@Injectable()
export class SupplierSettlementsService {
  constructor(private readonly prisma: PrismaService) {}

  async eligibleDrivers() {
    return this.prisma.driver.findMany({
      where: { archivedAt: null, purchases: { some: { currentStage: { in: [...productMaintenanceStages] } } } },
      orderBy: { updatedAt: 'desc' },
      select: { id: true, fullName: true, mobile: true, archivedAt: true, purchases: { where: { currentStage: { in: [...productMaintenanceStages] } }, orderBy: { sequence: 'desc' }, select: { id: true, sequence: true, currentStage: true } } },
    }).then((drivers) => drivers.flatMap((driver) => driver.purchases.map((purchase) => ({
      id: driver.id,
      fullName: driver.fullName,
      mobile: driver.mobile,
      eligiblePurchaseId: purchase.id,
      eligiblePurchaseSequence: purchase.sequence,
    }))));
  }

  async addPurchaseProduct(input: AddPurchaseProductDto, actor: AuthenticatedUser) {
    if (!actor.roles.includes(UserRole.SUPER_ADMIN) && !actor.roles.includes(UserRole.LEGAL_FINANCE)) {
      throw new ForbiddenException('افزودن قلم خرید فقط برای نقش مالی مجاز است.');
    }
    const title = nonEmptyText(input.title, 'عنوان کالا');
    return this.prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT "id" FROM "Driver" WHERE "id" = ${input.driverId}::uuid FOR UPDATE`;
      const purchase = input.purchaseId ? await tx.driverPurchase.findFirst({ where: { id: input.purchaseId, driverId: input.driverId, currentStage: { in: [...productMaintenanceStages] }, driver: { archivedAt: null } }, include: { driver: { select: { id: true, fullName: true, archivedAt: true } } } }) : await tx.driverPurchase.findFirst({ where: { driverId: input.driverId, currentStage: { in: [...productMaintenanceStages] }, driver: { archivedAt: null } }, orderBy: { sequence: 'desc' }, include: { driver: { select: { id: true, fullName: true, archivedAt: true } } } });
      if (!purchase) throw new NotFoundException('خرید تحویل‌شده یا تکمیل‌شده‌ای برای این راننده پیدا نشد.');
      const driver = purchase.driver;
      const product = await tx.driverProduct.create({
        data: { driverId: driver.id, purchaseId: purchase.id, title, quantity: input.quantity, saleUnitPrice: BigInt(input.saleUnitPrice) },
      });
      await tx.auditEvent.create({
        data: {
          driverId: driver.id,
          purchaseId: purchase.id,
          actorId: actor.id,
          eventType: 'SUPPLIER_PURCHASE_PRODUCT_ADDED',
          details: { productId: product.id, title, quantity: product.quantity, saleUnitPrice: String(product.saleUnitPrice), source: 'manual' },
        },
      });
      return { id: product.id, title: product.title, quantity: product.quantity, saleTotal: String(BigInt(product.quantity) * BigInt(product.saleUnitPrice!)), driver, purchase: { id: purchase.id, sequence: purchase.sequence, currentStage: purchase.currentStage } };
    });
  }

  async updatePurchaseProduct(productId: string, input: UpdatePurchaseProductDto, actor: AuthenticatedUser) {
    if (!actor.roles.includes(UserRole.SUPER_ADMIN) && !actor.roles.includes(UserRole.LEGAL_FINANCE)) {
      throw new ForbiddenException('ویرایش قلم خرید فقط برای نقش مالی مجاز است.');
    }
    const title = nonEmptyText(input.title, 'عنوان کالا');
    const saleUnitPrice = BigInt(positiveMoney(input.saleUnitPrice, 'قیمت فروش هر واحد'));

    return this.prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT "id" FROM "DriverProduct" WHERE "id" = ${productId}::uuid FOR UPDATE`;
      const product = await tx.driverProduct.findUnique({
        where: { id: productId },
        include: { driver: { select: { id: true, fullName: true, mobile: true, archivedAt: true } }, purchase: { select: { currentStage: true } } },
      });
      if (!product || product.driver.archivedAt || !productMaintenanceStages.some((stage) => stage === product.purchase.currentStage)) {
        throw new NotFoundException('قلم کالای قابل ویرایش در پروندهٔ تحویل یا تکمیل‌شده پیدا نشد.');
      }
      const saleTotal = saleUnitPrice * BigInt(input.quantity);
      const updated = await tx.driverProduct.update({
        where: { id: productId },
        data: { title, quantity: input.quantity, saleUnitPrice },
      });
      await tx.supplierSettlementRecord.updateMany({
        where: { productId },
        data: { productTitleSnapshot: title, quantitySnapshot: input.quantity, saleTotalSnapshot: saleTotal },
      });
      await tx.auditEvent.create({
        data: {
          driverId: product.driver.id,
          actorId: actor.id,
          eventType: 'SUPPLIER_PURCHASE_PRODUCT_UPDATED',
          details: {
            productId,
            previous: { title: product.title, quantity: product.quantity, saleUnitPrice: product.saleUnitPrice?.toString() ?? null },
            updated: { title, quantity: input.quantity, saleUnitPrice: String(saleUnitPrice) },
          },
        },
      });
      return { id: updated.id, title: updated.title, quantity: updated.quantity, saleUnitPrice: String(saleUnitPrice), saleTotal: String(saleTotal), driver: product.driver };
    });
  }

  async list(page = 1, pageSize = 10) {
    const currentPage = Math.max(1, Math.floor(page || 1));
    const size = [10, 20, 50].includes(pageSize) ? pageSize : 10;
    const where = { purchase: { currentStage: { in: [...settlementDriverStages] } }, driver: { archivedAt: null } };
    const [products, total, balanceProducts] = await Promise.all([
      this.prisma.driverProduct.findMany({
        where,
        skip: (currentPage - 1) * size,
        take: size,
        orderBy: [{ driver: { fullName: 'asc' } }, { title: 'asc' }],
        include: {
          driver: { select: { id: true, fullName: true, mobile: true, archivedAt: true } },
          purchase: { select: { id: true, sequence: true, currentStage: true } },
          supplierPayable: { select: { payableTotal: true, storeName: true } },
          supplierSettlements: {
            orderBy: { createdAt: 'asc' },
            include: { registeredBy: { select: { name: true } } },
          },
        },
      }),
      this.prisma.driverProduct.count({ where }),
      this.prisma.driverProduct.findMany({
        where,
        select: {
          quantity: true,
          supplyUnitCost: true,
          supplierPayable: { select: { payableTotal: true } },
          supplierSettlements: { orderBy: { createdAt: 'asc' }, select: { amount: true, payableTotalSnapshot: true } },
        },
      }),
    ]);

    const remainingDebtTotal = balanceProducts.reduce((sum, product) => {
      const lastSettlement = product.supplierSettlements.at(-1);
      const payable = product.supplierPayable?.payableTotal ?? lastSettlement?.payableTotalSnapshot
        ?? (product.supplyUnitCost === null ? null : BigInt(product.supplyUnitCost) * BigInt(product.quantity));
      if (payable === null) return sum;
      const paid = product.supplierSettlements.reduce((total, settlement) => total + settlement.amount, 0n);
      return sum + (payable > paid ? payable - paid : 0n);
    }, 0n);

    return {
      remainingDebtTotal: String(remainingDebtTotal),
      items: products.map((product) => {
        const snapshot = product.supplierSettlements.at(-1);
        const payable = product.supplierPayable?.payableTotal ?? snapshot?.payableTotalSnapshot
          ?? (product.supplyUnitCost === null ? null : BigInt(product.supplyUnitCost) * BigInt(product.quantity));
        const saleTotal = product.saleUnitPrice === null ? null : BigInt(product.saleUnitPrice) * BigInt(product.quantity);
        const paid = product.supplierSettlements.reduce((sum, entry) => sum + entry.amount, 0n);
        return {
          id: product.id,
          title: snapshot?.productTitleSnapshot ?? product.title,
          quantity: snapshot?.quantitySnapshot ?? product.quantity,
          saleTotal: saleTotal === null ? null : String(saleTotal),
          saleUnitPrice: product.saleUnitPrice === null ? null : String(product.saleUnitPrice),
          payableTotal: payable === null ? null : String(payable),
          supplierStoreName: product.supplierPayable?.storeName ?? snapshot?.storeName ?? null,
          paidTotal: String(paid),
          remaining: payable === null ? null : String(payable - paid),
          driver: product.driver,
          purchase: product.purchase,
          settlements: [...product.supplierSettlements].reverse().map((entry) => ({
            id: entry.id,
            storeName: entry.storeName,
            amount: String(entry.amount),
            settledAt: entry.settledAt,
            registeredAt: entry.createdAt,
            registeredBy: entry.registeredBy,
          })),
        };
      }),
      total,
      page: currentPage,
      pageSize: size,
      totalPages: Math.ceil(total / size),
    };
  }

  async create(productId: string, input: CreateSupplierSettlementDto, actor: AuthenticatedUser) {
    if (!actor.roles.includes(UserRole.SUPER_ADMIN) && !actor.roles.includes(UserRole.LEGAL_FINANCE)) {
      throw new ForbiddenException('ثبت تسویه فقط برای نقش مالی مجاز است.');
    }
    const amount = BigInt(positiveMoney(input.amount, 'مبلغ پرداخت'));
    const settledAt = dateOnly(input.settledAt, 'تاریخ پرداخت');

    return this.prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT "id" FROM "DriverProduct" WHERE "id" = ${productId}::uuid FOR UPDATE`;
      const product = await tx.driverProduct.findUnique({
        where: { id: productId },
        include: { driver: { select: { id: true, archivedAt: true } }, purchase: { select: { currentStage: true } }, supplierPayable: { select: { payableTotal: true, storeName: true } }, supplierSettlements: { orderBy: { createdAt: 'asc' }, select: { amount: true, storeName: true, productTitleSnapshot: true, quantitySnapshot: true, saleTotalSnapshot: true, payableTotalSnapshot: true } } },
      });
      if (!product || product.driver.archivedAt || !settlementDriverStages.some((stage) => stage === product.purchase.currentStage)) throw new NotFoundException('کالا در مرحلهٔ قرارداد یا مراحل بعد پیدا نشد.');
      const snapshot = product.supplierSettlements.at(-1);
      const payable = product.supplierPayable?.payableTotal ?? snapshot?.payableTotalSnapshot
        ?? (product.supplyUnitCost === null ? null : BigInt(product.supplyUnitCost) * BigInt(product.quantity));
      if (payable === null) throw new BadRequestException('پیش از ثبت پرداخت، مبلغ بدهی و تأمین‌کننده را در «ثبت بدهی» ذخیره کنید.');
      if (BigInt(positiveMoney(input.payableTotal, 'مبلغ کل بدهی به تأمین‌کننده')) !== payable) {
        throw new BadRequestException('مبلغ بدهی تغییر کرده است؛ ابتدا آن را از گزینهٔ «ویرایش بدهی» ذخیره کنید.');
      }
      const storeName = nonEmptyText(product.supplierPayable?.storeName ?? snapshot?.storeName ?? input.storeName, 'نام فروشگاه');
      if (storeName.length > 120) throw new BadRequestException('نام فروشگاه نباید بیشتر از ۱۲۰ نویسه باشد.');
      if (!snapshot && !SUPPLIER_STORE_NAMES.includes(storeName as typeof SUPPLIER_STORE_NAMES[number])) {
        throw new BadRequestException('فروشگاه را از فهرست فروشگاه‌های مجاز انتخاب کنید.');
      }
      const paid = product.supplierSettlements.reduce((sum, entry) => sum + entry.amount, 0n);
      if (payable < paid) throw new BadRequestException('مبلغ کل بدهی نمی‌تواند از مجموع پرداخت‌های ثبت‌شده کمتر باشد.');
      if (amount > payable - paid) throw new BadRequestException('مبلغ پرداخت از ماندهٔ بدهی به تأمین‌کننده بیشتر است.');

      const saleTotalSnapshot = snapshot?.saleTotalSnapshot ?? (product.saleUnitPrice === null ? null : BigInt(product.saleUnitPrice) * BigInt(product.quantity));

      const settlement = await tx.supplierSettlementRecord.create({
        data: {
          productId,
          productTitleSnapshot: snapshot?.productTitleSnapshot ?? product.title,
          quantitySnapshot: snapshot?.quantitySnapshot ?? product.quantity,
          saleTotalSnapshot,
          payableTotalSnapshot: payable,
          storeName,
          amount,
          settledAt,
          registeredById: actor.id,
        },
        include: { registeredBy: { select: { name: true } } },
      });
      await tx.supplierPayable.upsert({
        where: { productId },
        create: { productId, payableTotal: payable, storeName, registeredById: actor.id },
        update: { payableTotal: payable, storeName, registeredById: actor.id },
      });
      await tx.auditEvent.create({
        data: {
          driverId: product.driver.id,
          actorId: actor.id,
          eventType: 'SUPPLIER_SETTLEMENT_RECORDED',
          details: { productId, productTitle: product.title, storeName, amount: String(amount), payableTotal: String(payable), settledAt: settledAt.toISOString().slice(0, 10) },
        },
      });
      return {
        id: settlement.id,
        storeName: settlement.storeName,
        amount: String(settlement.amount),
        settledAt: settlement.settledAt,
        registeredAt: settlement.createdAt,
        registeredBy: settlement.registeredBy,
      };
    }, { isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted });
  }

  async updateDebt(productId: string, input: UpdateSupplierDebtDto, actor: AuthenticatedUser) {
    if (!actor.roles.includes(UserRole.SUPER_ADMIN) && !actor.roles.includes(UserRole.LEGAL_FINANCE)) {
      throw new ForbiddenException('ویرایش بدهی فقط برای نقش مالی مجاز است.');
    }
    const payable = BigInt(positiveMoney(input.payableTotal, 'مبلغ کل بدهی به تأمین‌کننده'));
    const storeName = nonEmptyText(input.storeName, 'فروشگاه / تأمین‌کننده');
    if (!SUPPLIER_STORE_NAMES.includes(storeName as typeof SUPPLIER_STORE_NAMES[number])) {
      throw new BadRequestException('فروشگاه را از فهرست فروشگاه‌های مجاز انتخاب کنید.');
    }
    return this.prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT "id" FROM "DriverProduct" WHERE "id" = ${productId}::uuid FOR UPDATE`;
      const product = await tx.driverProduct.findUnique({
        where: { id: productId },
        include: { driver: { select: { id: true, archivedAt: true } }, purchase: { select: { currentStage: true } }, supplierPayable: { select: { payableTotal: true, storeName: true } }, supplierSettlements: { orderBy: { createdAt: 'asc' }, select: { amount: true, payableTotalSnapshot: true, storeName: true } } },
      });
      if (!product || product.driver.archivedAt || !settlementDriverStages.some((stage) => stage === product.purchase.currentStage)) throw new NotFoundException('کالا در مرحلهٔ قرارداد یا مراحل بعد پیدا نشد.');
      const paid = product.supplierSettlements.reduce((sum, entry) => sum + entry.amount, 0n);
      if (payable < paid) throw new BadRequestException('مبلغ کل بدهی نمی‌تواند از مجموع پرداخت‌های ثبت‌شده کمتر باشد.');
      const previousPayable = product.supplierPayable?.payableTotal ?? product.supplierSettlements.at(-1)?.payableTotalSnapshot
        ?? (product.supplyUnitCost === null ? null : BigInt(product.supplyUnitCost) * BigInt(product.quantity));
      const previousStoreName = product.supplierPayable?.storeName ?? product.supplierSettlements.at(-1)?.storeName ?? null;
      await tx.supplierPayable.upsert({
        where: { productId },
        create: { productId, payableTotal: payable, storeName, registeredById: actor.id },
        update: { payableTotal: payable, storeName, registeredById: actor.id },
      });
      await tx.supplierSettlementRecord.updateMany({ where: { productId }, data: { payableTotalSnapshot: payable, storeName } });
      await tx.auditEvent.create({
        data: {
          driverId: product.driver.id,
          actorId: actor.id,
          eventType: 'SUPPLIER_DEBT_UPDATED',
          details: { productId, previousPayable: previousPayable === null ? null : String(previousPayable), payable: String(payable), paid: String(paid), previousStoreName, storeName },
        },
      });
      return { productId, payableTotal: String(payable), paidTotal: String(paid), remaining: String(payable - paid) };
    }, { isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted });
  }
}
