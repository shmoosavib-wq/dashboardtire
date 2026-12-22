import { BadRequestException, ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import { Prisma, UserRole } from '@prisma/client';
import type { AuthenticatedUser } from '../common/auth';
import { PrismaService } from '../prisma.service';
import { dateOnly, nonEmptyText, positiveMoney } from '../drivers/workflow';
import { SUPPLIER_STORE_NAMES, type AddPurchaseProductDto, type CreateSupplierSettlementDto, type UpdatePurchaseProductDto, type UpdateSupplierDebtDto } from './supplier-settlements.dto';

const settlementDriverStages = ['CONTRACT_CHEQUE', 'DELIVERY_FINAL_DOCS', 'COMPLETED'] as const;
const productMaintenanceStages = ['COMPLETED', 'DELIVERY_FINAL_DOCS'] as const;
const SEARCH_FROM = '\u0643\u064a\u0649\u0623\u0625\u0622\u0671\u0629\u06c0\u0660\u0661\u0662\u0663\u0664\u0665\u0666\u0667\u0668\u0669\u06f0\u06f1\u06f2\u06f3\u06f4\u06f5\u06f6\u06f7\u06f8\u06f9';
const SEARCH_TO = '\u06a9\u06cc\u06cc\u0627\u0627\u0627\u0627\u0647\u064701234567890123456789';
const SEARCH_MARKS = '[\u064b-\u065f\u0670\u0640]';

function normalizeSupplierSearchTerm(value: string) {
  return value.normalize('NFKC')
    .replace(/[\u0643\u064a\u0649\u0623\u0625\u0622\u0671\u0629\u06c0]/g, (char) => ({
      '\u0643': '\u06a9', '\u064a': '\u06cc', '\u0649': '\u06cc',
      '\u0623': '\u0627', '\u0625': '\u0627', '\u0622': '\u0627', '\u0671': '\u0627',
      '\u0629': '\u0647', '\u06c0': '\u0647',
    }[char] || char))
    .replace(/[\u0660-\u0669]/g, (char) => String(char.charCodeAt(0) - 0x0660))
    .replace(/[\u06f0-\u06f9]/g, (char) => String(char.charCodeAt(0) - 0x06f0))
    .replace(/[\u064b-\u065f\u0670\u0640\u200c\u200d]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .toLocaleLowerCase('fa-IR');
}

function normalizedSupplierSearchColumn(column: string) {
  return Prisma.sql`regexp_replace(
    replace(replace(translate(lower(coalesce(${Prisma.raw(column)}, '')), ${SEARCH_FROM}, ${SEARCH_TO}), chr(8204), ''), chr(8205), ''),
    ${SEARCH_MARKS}, '', 'g'
  )`;
}

@Injectable()
export class SupplierSettlementsService {
  constructor(private readonly prisma: PrismaService) {}

  async eligibleDrivers() {
    return this.prisma.driver.findMany({
      where: { archivedAt: null, purchases: { some: { deletedAt: null, currentStage: { in: [...productMaintenanceStages] } } } },
      orderBy: { updatedAt: 'desc' },
      select: { id: true, fullName: true, mobile: true, archivedAt: true, purchases: { where: { deletedAt: null, currentStage: { in: [...productMaintenanceStages] } }, orderBy: { sequence: 'desc' }, select: { id: true, sequence: true, currentStage: true } } },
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
      const purchase = input.purchaseId ? await tx.driverPurchase.findFirst({ where: { id: input.purchaseId, driverId: input.driverId, deletedAt: null, currentStage: { in: [...productMaintenanceStages] }, driver: { archivedAt: null } }, include: { driver: { select: { id: true, fullName: true, archivedAt: true } } } }) : await tx.driverPurchase.findFirst({ where: { driverId: input.driverId, deletedAt: null, currentStage: { in: [...productMaintenanceStages] }, driver: { archivedAt: null } }, orderBy: { sequence: 'desc' }, include: { driver: { select: { id: true, fullName: true, archivedAt: true } } } });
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
      const product = await tx.driverProduct.findFirst({
        where: { id: productId, purchase: { deletedAt: null } },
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

  async list(page = 1, pageSize = 10, rawSearch = '') {
    const currentPage = Math.max(1, Math.floor(page || 1));
    const size = [10, 20, 50].includes(pageSize) ? pageSize : 10;
    const where = { purchase: { deletedAt: null, currentStage: { in: [...settlementDriverStages] } }, driver: { archivedAt: null } };
    const search = normalizeSupplierSearchTerm(rawSearch.trim());
    const productTitle = normalizedSupplierSearchColumn('product."title"');
    const latestTitle = normalizedSupplierSearchColumn('latest_settlement."productTitleSnapshot"');
    const driverName = normalizedSupplierSearchColumn('driver."fullName"');
    const driverMobile = normalizedSupplierSearchColumn('driver."mobile"');
    const supplierName = normalizedSupplierSearchColumn('COALESCE(payable."storeName", latest_settlement."storeName")');
    const stages = Prisma.join(settlementDriverStages.map((stage) => Prisma.sql`${stage}::"WorkflowStage"`));
    const searchCondition = search ? Prisma.sql`AND (
      strpos(${productTitle}, ${search}) > 0
      OR strpos(${latestTitle}, ${search}) > 0
      OR strpos(${driverName}, ${search}) > 0
      OR strpos(${driverMobile}, ${search}) > 0
      OR strpos(${supplierName}, ${search}) > 0
    )` : Prisma.empty;
    const [orderedProductIds, total, balanceProducts] = await Promise.all([
      this.prisma.$queryRaw<Array<{ id: string }>>`
        SELECT product."id"
        FROM "DriverProduct" AS product
        INNER JOIN "Driver" AS driver ON driver."id" = product."driverId"
        INNER JOIN "DriverPurchase" AS purchase ON purchase."id" = product."purchaseId"
        LEFT JOIN "SupplierPayable" AS payable ON payable."productId" = product."id"
        LEFT JOIN LATERAL (
          SELECT settlement."payableTotalSnapshot", settlement."productTitleSnapshot", settlement."storeName"
          FROM "SupplierSettlementRecord" AS settlement
          WHERE settlement."productId" = product."id"
          ORDER BY settlement."createdAt" DESC, settlement."id" DESC
          LIMIT 1
        ) AS latest_settlement ON TRUE
        LEFT JOIN LATERAL (
          SELECT COALESCE(SUM(settlement."amount"), 0)::bigint AS "paidTotal"
          FROM "SupplierSettlementRecord" AS settlement
          WHERE settlement."productId" = product."id"
        ) AS paid ON TRUE
        WHERE driver."archivedAt" IS NULL
          AND purchase."deletedAt" IS NULL
          AND purchase."currentStage" IN (${stages})
          ${searchCondition}
        ORDER BY
          CASE
            WHEN COALESCE(payable."payableTotal", latest_settlement."payableTotalSnapshot", product."supplyUnitCost" * product."quantity") IS NULL
              OR COALESCE(payable."payableTotal", latest_settlement."payableTotalSnapshot", product."supplyUnitCost" * product."quantity") > paid."paidTotal"
            THEN 0 ELSE 1
          END ASC,
          product."createdAt" DESC,
          product."id" DESC
        LIMIT ${size}
        OFFSET ${(currentPage - 1) * size}
      `,
      search ? this.prisma.$queryRaw<Array<{ count: number }>>`
        SELECT COUNT(*)::int AS "count"
        FROM "DriverProduct" AS product
        INNER JOIN "Driver" AS driver ON driver."id" = product."driverId"
        INNER JOIN "DriverPurchase" AS purchase ON purchase."id" = product."purchaseId"
        LEFT JOIN "SupplierPayable" AS payable ON payable."productId" = product."id"
        LEFT JOIN LATERAL (
          SELECT settlement."productTitleSnapshot", settlement."storeName"
          FROM "SupplierSettlementRecord" AS settlement
          WHERE settlement."productId" = product."id"
          ORDER BY settlement."createdAt" DESC, settlement."id" DESC
          LIMIT 1
        ) AS latest_settlement ON TRUE
        WHERE driver."archivedAt" IS NULL
          AND purchase."deletedAt" IS NULL
          AND purchase."currentStage" IN (${stages})
          ${searchCondition}
      `.then((rows) => rows[0]?.count ?? 0) : this.prisma.driverProduct.count({ where }),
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
    const pageProducts = orderedProductIds.length === 0 ? [] : await this.prisma.driverProduct.findMany({
      where: { ...where, id: { in: orderedProductIds.map(({ id }) => id) } },
      include: {
        driver: { select: { id: true, fullName: true, mobile: true, archivedAt: true } },
        purchase: { select: { id: true, sequence: true, currentStage: true } },
        supplierPayable: { select: { payableTotal: true, storeName: true } },
        supplierSettlements: {
          orderBy: { createdAt: 'asc' },
          include: { registeredBy: { select: { name: true } } },
        },
      },
    });
    const productsById = new Map(pageProducts.map((product) => [product.id, product]));
    const products = orderedProductIds.flatMap(({ id }) => {
      const product = productsById.get(id);
      return product ? [product] : [];
    });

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
      const product = await tx.driverProduct.findFirst({
        where: { id: productId, purchase: { deletedAt: null } },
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
      const product = await tx.driverProduct.findFirst({
        where: { id: productId, purchase: { deletedAt: null } },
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
