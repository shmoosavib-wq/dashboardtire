import { BadRequestException, ConflictException, ForbiddenException, Injectable, NotFoundException, UnprocessableEntityException } from '@nestjs/common';
import { DocumentCategory, Prisma, UserRole, WorkflowStage } from '@prisma/client';
import type { AuthenticatedUser } from '../common/auth';
import { PrismaService } from '../prisma.service';
import type { ArchiveDriverDto, CreateDriverDto, CreatePurchaseDto, DeletePurchaseDto, RecordInstallmentPaymentDto, SaveDraftDto, StoreSettlementDto, WorkflowActionDto } from './drivers.dto';
import { dateOnly, nonEmptyText, nonNegativeInteger, positiveMoney, requireRole, stages } from './workflow';

type JsonObject = Record<string, unknown>;
const INSTALLMENT_COUNT = 3;
const SEARCH_FROM = '\u0643\u064a\u0649\u0623\u0625\u0622\u0671\u0629\u06c0\u0660\u0661\u0662\u0663\u0664\u0665\u0666\u0667\u0668\u0669\u06f0\u06f1\u06f2\u06f3\u06f4\u06f5\u06f6\u06f7\u06f8\u06f9';
const SEARCH_TO = '\u06a9\u06cc\u06cc\u0627\u0627\u0627\u0627\u0647\u064701234567890123456789';
const SEARCH_MARKS = '[\u064b-\u065f\u0670\u0640]';

function normalizeSearchTerm(value: string) {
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

function normalizedSearchColumn(column: 'fullName' | 'mobile' | 'nationalId') {
  return Prisma.sql`regexp_replace(
    replace(replace(translate(lower(coalesce(${Prisma.raw(`"${column}"`)}, '')), ${SEARCH_FROM}, ${SEARCH_TO}), chr(8204), ''), chr(8205), ''),
    ${SEARCH_MARKS}, '', 'g'
  )`;
}

function isAfterInitialPayment(stage: WorkflowStage): boolean {
  return stage === WorkflowStage.CONTRACT_CHEQUE
    || stage === WorkflowStage.DELIVERY_FINAL_DOCS
    || stage === WorkflowStage.COMPLETED;
}

const jalaliCalendar = new Intl.DateTimeFormat('en-u-ca-persian-nu-latn', {
  year: 'numeric', month: 'numeric', day: 'numeric', timeZone: 'UTC',
});

function jalaliYearMonth(date: Date) {
  const parts = jalaliCalendar.formatToParts(date);
  return {
    year: Number(parts.find((part) => part.type === 'year')?.value),
    month: Number(parts.find((part) => part.type === 'month')?.value),
    day: Number(parts.find((part) => part.type === 'day')?.value),
  };
}

function firstDayOfJalaliMonth(year: number, month: number): Date {
  const target = year * 12 + month - 1;
  const dayMs = 24 * 60 * 60 * 1000;
  let low = Math.floor(Date.UTC(year + 621, 0, 1) / dayMs);
  let high = Math.floor(Date.UTC(year + 623, 0, 1) / dayMs);
  while (low < high) {
    const middle = Math.floor((low + high) / 2);
    const parts = jalaliYearMonth(new Date(middle * dayMs + 12 * 60 * 60 * 1000));
    if (parts.year * 12 + parts.month - 1 < target) low = middle + 1;
    else high = middle;
  }
  const result = new Date(low * dayMs + 12 * 60 * 60 * 1000);
  const parts = jalaliYearMonth(result);
  if (parts.year !== year || parts.month !== month) throw new BadRequestException('محاسبهٔ سررسید شمسی ناموفق بود.');
  return result;
}

function nextJalaliMonthSameDay(date: Date, months: number): Date {
  const current = jalaliYearMonth(date);
  const target = current.year * 12 + current.month - 1 + months;
  const year = Math.floor(target / 12);
  const month = target % 12 + 1;
  const firstDay = firstDayOfJalaliMonth(year, month);
  const nextMonthIndex = year * 12 + month;
  const nextYear = Math.floor(nextMonthIndex / 12);
  const nextMonth = nextMonthIndex % 12 + 1;
  const nextMonthStart = firstDayOfJalaliMonth(nextYear, nextMonth);
  const monthLength = Math.round((nextMonthStart.getTime() - firstDay.getTime()) / (24 * 60 * 60 * 1000));
  return new Date(firstDay.getTime() + (Math.min(current.day, monthLength) - 1) * 24 * 60 * 60 * 1000);
}

function buildInstallmentRows(driverId: string, purchaseId: string, paymentAmount: unknown, paymentDate: unknown, products: { quantity: number; saleUnitPrice: bigint | number | null }[]) {
  const saleTotal = products.reduce((sum, product) => sum + BigInt(product.quantity) * BigInt(product.saleUnitPrice || 0), 0n);
  if (!saleTotal) return [];
  const initialPayment = BigInt(positiveMoney(paymentAmount, 'مبلغ پرداخت'));
  if (initialPayment > saleTotal) throw new BadRequestException('مبلغ پرداخت اولیه نمی‌تواند از جمع قیمت فروش بیشتر باشد.');
  const remaining = saleTotal - initialPayment;
  if (!remaining) return [];
  if (remaining < BigInt(INSTALLMENT_COUNT)) throw new BadRequestException('ماندهٔ پرداخت برای تقسیم به سه قسط کافی نیست.');
  const firstPaymentDate = dateOnly(paymentDate, 'تاریخ پرداخت اولیه');
  const baseAmount = remaining / BigInt(INSTALLMENT_COUNT);
  const remainder = remaining % BigInt(INSTALLMENT_COUNT);
  return Array.from({ length: INSTALLMENT_COUNT }, (_, index) => ({
    driverId,
    purchaseId,
    number: index + 1,
    amount: baseAmount + (index === INSTALLMENT_COUNT - 1 ? remainder : 0n),
    dueAt: nextJalaliMonthSameDay(firstPaymentDate, index + 1),
  }));
}

const stageFields: Record<WorkflowStage, Set<string>> = {
  NEED_DECLARED: new Set(['intentNote', 'fullName', 'mobile', 'nationalId', 'productHint']),
  APP_VERIFICATION: new Set(['smartFleetNumber', 'ownerVerified', 'identityVerified']),
  CREDIT_REVIEW: new Set(['sababarTrips', 'transportPayments', 'lastWaybillDate', 'bankRank', 'suggestedLimit', 'approvedLimit', 'decisionNote']),
  PROFORMA_PAYMENT_RESERVATION: new Set(['products', 'invoiceNumber', 'invoiceDate', 'proformaSent', 'paymentAmount', 'paymentDate', 'paymentReference', 'paymentReceivedConfirmed', 'reservationLocation', 'reservationDate', 'reservationConfirmed']),
  CONTRACT_CHEQUE: new Set(['contractNumber', 'chequeNumber', 'sayadId', 'chequeAmount', 'chequeDueDate', 'contractChecked', 'chequeChecked']),
  DELIVERY_FINAL_DOCS: new Set(['deliveryDate', 'deliveryLocation', 'recipient', 'contractPhysical', 'chequePhysical', 'goodsDelivered']),
  COMPLETED: new Set(),
};

@Injectable()
export class DriversService {
  constructor(private readonly prisma: PrismaService) {}

  async listInstallments(actor: AuthenticatedUser) {
    requireRole(actor, UserRole.LEGAL_FINANCE);
    const purchases = await this.prisma.driverPurchase.findMany({
      where: {
        driver: { archivedAt: null },
        deletedAt: null,
        OR: [
          { installments: { some: {} } },
          { auditEvents: { some: { eventType: 'WORKFLOW_CONFIRM_INITIAL_PAYMENT' } } },
          { currentStage: { in: [WorkflowStage.CONTRACT_CHEQUE, WorkflowStage.DELIVERY_FINAL_DOCS, WorkflowStage.COMPLETED] } },
        ],
      },
      orderBy: [{ driver: { fullName: 'asc' } }, { sequence: 'asc' }],
      include: {
        driver: { select: { id: true, fullName: true, mobile: true, nationalId: true, archivedAt: true, createdAt: true } },
        products: { select: { id: true, title: true, quantity: true, saleUnitPrice: true } },
        drafts: { where: { stage: 'PROFORMA_PAYMENT_RESERVATION' }, select: { payload: true } },
        installments: { orderBy: { number: 'asc' }, include: { paidBy: { select: { id: true, name: true } }, documents: { where: { category: 'INSTALLMENT_RECEIPT', deletedAt: null }, select: { id: true, originalName: true, mimeType: true, sizeBytes: true, uploadedAt: true }, orderBy: { uploadedAt: 'asc' } } } },
        auditEvents: { where: { eventType: 'WORKFLOW_CONFIRM_INITIAL_PAYMENT' }, select: { id: true, details: true }, take: 1 },
      },
    });

    const contactEvents = purchases.length ? await this.prisma.auditEvent.findMany({
      where: { purchaseId: { in: purchases.map(({ id }) => id) }, eventType: 'INSTALLMENT_CONTACT_ATTEMPT' },
      orderBy: { createdAt: 'desc' },
      select: { id: true, driverId: true, purchaseId: true, details: true, createdAt: true, actor: { select: { name: true } } },
    }) : [];
    const contactEventsByPurchase = new Map<string, typeof contactEvents>();
    for (const event of contactEvents) {
      if (!event.purchaseId) continue;
      const events = contactEventsByPurchase.get(event.purchaseId) || [];
      events.push(event);
      contactEventsByPurchase.set(event.purchaseId, events);
    }

    return purchases.flatMap(({ driver, drafts, products, installments, auditEvents, ...purchase }) => {
      const payload = (drafts[0]?.payload || {}) as JsonObject;
      const confirmationDetails = (auditEvents[0]?.details || {}) as JsonObject;
      const sourceProducts = Array.isArray(payload.products) && payload.products.length ? payload.products : products;
      const paymentAmount = String(payload.paymentAmount ?? confirmationDetails.initialPaymentAmount ?? '');
      const paymentDate = typeof payload.paymentDate === 'string' ? payload.paymentDate
        : typeof confirmationDetails.paymentDate === 'string' ? confirmationDetails.paymentDate : '';
      let saleTotal = 0n;
      let validProducts = sourceProducts.length > 0;
      for (const product of sourceProducts) {
        if (!product || typeof product !== 'object') {
          validProducts = false;
          break;
        }
        const row = product as Record<string, unknown>;
        const quantity = Number(row.quantity);
        const priceText = String(row.saleUnitPrice ?? '');
        if (!Number.isSafeInteger(quantity) || quantity <= 0 || !/^\d+$/.test(priceText)) {
          validProducts = false;
          break;
        }
        saleTotal += BigInt(quantity) * BigInt(priceText);
      }
      const paymentDayIsValid = /^\d{4}-\d{2}-\d{2}$/.test(paymentDate)
        && !Number.isNaN(Date.parse(`${paymentDate}T00:00:00.000Z`))
        && new Date(`${paymentDate}T00:00:00.000Z`).toISOString().slice(0, 10) === paymentDate;
      const remaining = /^\d+$/.test(paymentAmount) && BigInt(paymentAmount) <= saleTotal
        ? saleTotal - BigInt(paymentAmount) : 0n;
      const paymentWasConfirmed = auditEvents.length > 0 || isAfterInitialPayment(purchase.currentStage);
      const needsPlan = installments.length === 0
        && paymentWasConfirmed
        && payload.paymentReceivedConfirmed === true
        && paymentDayIsValid
        && validProducts
        && saleTotal > 0n
        && BigInt(paymentAmount || '0') > 0n
        && remaining >= BigInt(INSTALLMENT_COUNT);
      if (!installments.length && !needsPlan) return [];
      const displayProducts = products.length ? products.map((product) => ({
        id: product.id,
        title: product.title,
        quantity: product.quantity,
        saleUnitPrice: product.saleUnitPrice === null ? null : String(product.saleUnitPrice),
      })) : Array.isArray(payload.products) ? payload.products.map((item, index) => {
        const row = item as Record<string, unknown>;
        return {
          id: `${driver.id}-${index}`,
          title: typeof row.title === 'string' ? row.title : 'کالای ثبت‌شده',
          quantity: Number(row.quantity) || 0,
          saleUnitPrice: typeof row.saleUnitPrice === 'string' || typeof row.saleUnitPrice === 'number' ? String(row.saleUnitPrice) : null,
        };
      }) : [];
      return [{
        ...driver,
        purchaseLabel: `خرید ${purchase.sequence}`,
        purchaseId: purchase.id,
        purchaseSequence: purchase.sequence,
        initialPaymentAmount: typeof payload.paymentAmount === 'string' || typeof payload.paymentAmount === 'number'
          ? String(payload.paymentAmount)
          : typeof confirmationDetails.initialPaymentAmount === 'string' || typeof confirmationDetails.initialPaymentAmount === 'number'
            ? String(confirmationDetails.initialPaymentAmount) : null,
        initialPaymentDate: typeof payload.paymentDate === 'string' ? payload.paymentDate
          : typeof confirmationDetails.paymentDate === 'string' ? confirmationDetails.paymentDate : null,
        needsPlan,
        products: displayProducts,
        contactAttempts: (contactEventsByPurchase.get(purchase.id) || []).map((event) => {
          const details = event.details as JsonObject;
          return {
            id: event.id,
            note: typeof details.note === 'string' ? details.note : '',
            createdAt: event.createdAt,
            actorName: event.actor?.name || 'کاربر حذف‌شده',
            installmentNumbers: Array.isArray(details.installmentNumbers)
              ? details.installmentNumbers
              : typeof details.installmentNumber === 'number' ? [details.installmentNumber] : [],
          };
        }),
        installments: installments.map((installment) => ({
          id: installment.id,
          number: installment.number,
          amount: String(installment.amount),
          dueAt: installment.dueAt,
          paidAt: installment.paidAt,
          paidBy: installment.paidBy,
          receipts: installment.documents,
        })),
      }];
    });
  }

  async list(query: { search?: string; stage?: WorkflowStage; archived?: string; view?: string }) {
    if (query.stage && !stages.includes(query.stage)) throw new BadRequestException('مرحله معتبر نیست.');
    const rawSearch = query.search?.trim();
    let matchingDriverIds: string[] | undefined;
    if (rawSearch) {
      const search = normalizeSearchTerm(rawSearch);
      if (!search) matchingDriverIds = [];
      else {
        const [fullName, mobile, nationalId] = [
          normalizedSearchColumn('fullName'), normalizedSearchColumn('mobile'), normalizedSearchColumn('nationalId'),
        ];
        const matches = await this.prisma.$queryRaw<Array<{ id: string }>>(Prisma.sql`
          SELECT "id" FROM "Driver"
          WHERE strpos(${fullName}, ${search}) > 0
            OR strpos(${mobile}, ${search}) > 0
            OR strpos(${nationalId}, ${search}) > 0
        `);
        matchingDriverIds = matches.map(({ id }) => id);
      }
    }
    if (query.view === 'flow') {
      const purchases = await this.prisma.driverPurchase.findMany({
        where: {
          currentStage: query.stage,
          deletedAt: null,
          driver: { archivedAt: null, ...(matchingDriverIds ? { id: { in: matchingDriverIds } } : {}) },
        },
        orderBy: [{ updatedAt: 'desc' }, { id: 'desc' }],
        include: {
          driver: { include: { createdBy: { select: { id: true, name: true } } } },
          products: { select: { id: true, title: true, quantity: true, saleUnitPrice: true, supplyUnitCost: true } },
          drafts: { where: { stage: { in: ['PROFORMA_PAYMENT_RESERVATION', 'CONTRACT_CHEQUE'] } }, select: { stage: true, payload: true } },
        },
      });
      return purchases.map((purchase) => {
        const proforma = purchase.drafts.find((draft) => draft.stage === 'PROFORMA_PAYMENT_RESERVATION')?.payload as JsonObject | undefined;
        const contract = purchase.drafts.find((draft) => draft.stage === 'CONTRACT_CHEQUE')?.payload as JsonObject | undefined;
        const products = purchase.products.map((product) => ({
          id: product.id,
          title: product.title,
          quantity: product.quantity,
          saleUnitPrice: product.saleUnitPrice === null ? null : String(product.saleUnitPrice),
          supplyUnitCost: product.supplyUnitCost === null ? null : String(product.supplyUnitCost),
        }));
        const payloadProducts = Array.isArray(proforma?.products) ? proforma.products as JsonObject[] : [];
        const displayProducts = products.length ? products : payloadProducts.map((product) => ({
          title: String(product.title || ''), quantity: Number(product.quantity) || 0,
          saleUnitPrice: product.saleUnitPrice === undefined ? null : String(product.saleUnitPrice),
        }));
        const saleAmount = displayProducts.length && displayProducts.every((product) => /^\d+$/.test(String(product.saleUnitPrice ?? '')))
          ? displayProducts.reduce((sum, product) => sum + BigInt(Number(product.quantity) || 0) * BigInt(String(product.saleUnitPrice)), 0n).toString()
          : null;
        return {
          ...purchase.driver,
          purchaseId: purchase.id,
          purchaseSequence: purchase.sequence,
          purchaseCount: 1,
          currentStage: purchase.currentStage,
          stageStatus: purchase.stageStatus,
          products: displayProducts,
          proformaProducts: displayProducts.map((product) => String(product.title || '')).filter(Boolean),
          saleAmount,
          contractNumber: typeof contract?.contractNumber === 'string' ? contract.contractNumber : null,
        };
      });
    }
    const drivers = await this.prisma.driver.findMany({
      where: {
        archivedAt: query.archived === 'true' ? { not: null } : null,
        ...(query.stage ? { purchases: { some: { currentStage: query.stage, deletedAt: null } } } : {}),
        ...(matchingDriverIds ? { id: { in: matchingDriverIds } } : {}),
      },
      orderBy: { updatedAt: 'desc' },
      include: {
        createdBy: { select: { id: true, name: true } },
        purchases: { where: { deletedAt: null, ...(query.stage ? { currentStage: query.stage } : {}) }, orderBy: { sequence: 'asc' }, include: { products: { select: { title: true, quantity: true, saleUnitPrice: true } }, drafts: { where: { stage: { in: ['PROFORMA_PAYMENT_RESERVATION', 'CONTRACT_CHEQUE'] } }, select: { stage: true, payload: true } } } },
        _count: { select: { documents: { where: { deletedAt: null } }, auditEvents: true } },
      },
    });
    return drivers.flatMap(({ purchases, ...driver }) => {
      const purchaseRows = query.view === 'flow' || query.view === 'all' ? purchases : purchases.slice(0, 1);
      const purchase = purchaseRows[0];
      if (!purchase) return [{ ...driver, purchases: [] } as any];
      const drafts = purchase.drafts;
      const proformaPayload = drafts.find((draft) => draft.stage === 'PROFORMA_PAYMENT_RESERVATION')?.payload as { products?: { title?: unknown; quantity?: unknown; saleUnitPrice?: unknown }[] } | undefined;
      const contractPayload = drafts.find((draft) => draft.stage === 'CONTRACT_CHEQUE')?.payload as { contractNumber?: unknown } | undefined;
      const listProducts: { title: string; quantity: number; saleUnitPrice: string | null }[] = purchase.products.length ? purchase.products.map((product) => ({
        title: product.title,
        quantity: product.quantity,
        saleUnitPrice: product.saleUnitPrice === null ? null : String(product.saleUnitPrice),
      })) : Array.isArray(proformaPayload?.products) ? proformaPayload.products.map((product) => ({
        title: typeof product.title === 'string' ? product.title.trim() : '',
        quantity: Number(product.quantity) || 0,
        saleUnitPrice: typeof product.saleUnitPrice === 'string' || typeof product.saleUnitPrice === 'number' ? String(product.saleUnitPrice) : null,
      })) : [];
      const hasPricedProducts = listProducts.length > 0 && listProducts.every((product) =>
        Number.isSafeInteger(product.quantity) && product.quantity > 0 && /^\d+$/.test(String(product.saleUnitPrice ?? '')));
      const saleAmount = hasPricedProducts
        ? listProducts.reduce((sum, product) => sum + BigInt(product.quantity) * BigInt(product.saleUnitPrice!), 0n).toString()
        : null;
      const proformaProducts = listProducts.map((product) => product.title).filter(Boolean);
      return purchaseRows.map((row) => ({ ...driver, purchaseId: row.id, purchaseSequence: row.sequence, currentStage: row.currentStage, stageStatus: row.stageStatus, products: listProducts, proformaProducts, saleAmount, contractNumber: typeof contractPayload?.contractNumber === 'string' ? contractPayload.contractNumber : null }));
    });
  }

  async stageCounts() {
    const rows = await this.prisma.driverPurchase.groupBy({ by: ['currentStage'], where: { deletedAt: null, driver: { archivedAt: null } }, _count: { _all: true } });
    return Object.fromEntries(stages.map((stage) => [stage, rows.find((row) => row.currentStage === stage)?._count._all || 0]));
  }

  async create(input: CreateDriverDto, actor: AuthenticatedUser) {
    const data = {
      fullName: input.fullName.trim(),
      mobile: input.mobile.trim(),
      nationalId: input.nationalId?.trim() || null,
      productHint: input.productHint?.trim() || null,
      createdById: actor.id,
    };
    try {
      return await this.prisma.$transaction(async (tx) => {
        const driver = await tx.driver.create({ data });
        const purchase = await tx.driverPurchase.create({ data: { driverId: driver.id, sequence: 1 } });
        await tx.stageDraft.create({
          data: {
            driverId: driver.id,
            purchaseId: purchase.id,
            stage: 'NEED_DECLARED',
            payload: { intentNote: input.intentNote?.trim() || '', productHint: data.productHint || '' },
            updatedById: actor.id,
          },
        });
        await tx.auditEvent.create({
          data: {
            driverId: driver.id,
            purchaseId: purchase.id,
            actorId: actor.id,
            eventType: 'DRIVER_CREATED',
            details: { stage: 'NEED_DECLARED', productProvided: Boolean(data.productHint) },
          },
        });
        return driver;
      });
    } catch (error) {
      if (typeof error === 'object' && error && 'code' in error && error.code === 'P2002') {
        const target = 'meta' in error && error.meta && typeof error.meta === 'object' && 'target' in error.meta
          ? error.meta.target
          : undefined;
        const targetText = Array.isArray(target) ? target.join(' ') : String(target ?? '');
        if (/national.?id/i.test(targetText)) {
          throw new ConflictException('\u06a9\u062f \u0645\u0644\u06cc \u0648\u0627\u0631\u062f\u0634\u062f\u0647 \u0642\u0628\u0644\u0627\u064b \u0628\u0631\u0627\u06cc \u067e\u0631\u0648\u0646\u062f\u0647\u0654 \u062f\u06cc\u06af\u0631\u06cc \u062b\u0628\u062a \u0634\u062f\u0647 \u0627\u0633\u062a.');
        }
        if (/mobile/i.test(targetText)) {
          throw new ConflictException('\u0627\u06cc\u0646 \u0634\u0645\u0627\u0631\u0647\u0654 \u0645\u0648\u0628\u0627\u06cc\u0644 \u0642\u0628\u0644\u0627\u064b \u0628\u0631\u0627\u06cc \u067e\u0631\u0648\u0646\u062f\u0647\u0654 \u062f\u06cc\u06af\u0631\u06cc \u062b\u0628\u062a \u0634\u062f\u0647 \u0627\u0633\u062a.');
        }
        throw new ConflictException('\u0634\u0645\u0627\u0631\u0647\u0654 \u0645\u0648\u0628\u0627\u06cc\u0644 \u06cc\u0627 \u06a9\u062f \u0645\u0644\u06cc \u0648\u0627\u0631\u062f\u0634\u062f\u0647 \u0642\u0628\u0644\u0627\u064b \u0628\u0631\u0627\u06cc \u067e\u0631\u0648\u0646\u062f\u0647\u0654 \u062f\u06cc\u06af\u0631\u06cc \u062b\u0628\u062a \u0634\u062f\u0647 \u0627\u0633\u062a.');
      }
      throw error;
    }
  }

  async createPurchase(driverId: string, input: CreatePurchaseDto, actor: AuthenticatedUser) {
    requireRole(actor, UserRole.SALES_OPERATIONS);

    return this.prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT "id" FROM "Driver" WHERE "id" = ${driverId}::uuid FOR UPDATE`;
      const driver = await tx.driver.findUnique({ where: { id: driverId }, select: { id: true, archivedAt: true } });
      if (!driver) throw new NotFoundException('پروندهٔ راننده پیدا نشد.');
      if (driver.archivedAt) throw new ConflictException('برای پروندهٔ آرشیوشده نمی‌توان خرید جدید ساخت.');
      const sequence = await tx.driverPurchase.count({ where: { driverId } }) + 1;
      const purchase = await tx.driverPurchase.create({ data: { driverId, sequence } });
      await tx.stageDraft.create({
        data: {
          driverId,
          purchaseId: purchase.id,
          stage: 'NEED_DECLARED',
          payload: { intentNote: input.intentNote?.trim() || '', productHint: input.productHint?.trim() || '' },
          updatedById: actor.id,
        },
      });
      await tx.auditEvent.create({
        data: { driverId, purchaseId: purchase.id, actorId: actor.id, eventType: 'PURCHASE_CREATED', details: { sequence } },
      });
      return purchase;
    }, { isolationLevel: 'Serializable' });
  }

  async deletePurchase(driverId: string, purchaseId: string, input: DeletePurchaseDto, actor: AuthenticatedUser) {
    requireRole(actor, UserRole.SALES_OPERATIONS);
    const reason = typeof input?.reason === 'string' ? input.reason.trim() : '';
    if (reason.length < 2) throw new BadRequestException('علت حذف را وارد کنید.');
    return this.prisma.$transaction(async (tx) => {
      await tx.$queryRaw(Prisma.sql`SELECT "id" FROM "DriverPurchase" WHERE "id" = ${purchaseId}::uuid AND "driverId" = ${driverId}::uuid FOR UPDATE`);
      const purchase = await tx.driverPurchase.findFirst({
        where: { id: purchaseId, driverId, deletedAt: null, driver: { archivedAt: null } },
        select: { id: true, sequence: true, currentStage: true },
      });
      if (!purchase) throw new NotFoundException('خرید فعال زیر این پرونده پیدا نشد.');
      if (stages.indexOf(purchase.currentStage) > stages.indexOf(WorkflowStage.PROFORMA_PAYMENT_RESERVATION)) {
        throw new ConflictException('حذف خرید فقط تا مرحلهٔ پیش‌فاکتور مجاز است.');
      }
      const removed = await tx.driverPurchase.updateMany({
        where: { id: purchaseId, driverId, deletedAt: null, currentStage: { in: stages.slice(0, stages.indexOf(WorkflowStage.PROFORMA_PAYMENT_RESERVATION) + 1) } },
        data: { deletedAt: new Date() },
      });
      if (!removed.count) throw new ConflictException('مرحلهٔ خرید هم‌زمان تغییر کرده؛ اطلاعات را تازه‌سازی کنید.');
      await tx.auditEvent.create({
        data: {
          driverId,
          actorId: actor.id,
          eventType: 'PURCHASE_DELETED',
          details: { purchaseSequence: purchase.sequence, lastStage: purchase.currentStage, reason },
        },
      });
      return { success: true };
    });
  }

  async listPurchases(driverId: string) {
    const driver = await this.prisma.driver.findUnique({
      where: { id: driverId },
      select: {
        id: true,
        purchases: {
          where: { deletedAt: null },
          orderBy: { sequence: 'asc' },
          include: {
            products: { select: { id: true, title: true, quantity: true, saleUnitPrice: true } },
            drafts: { where: { stage: { in: ['NEED_DECLARED', 'PROFORMA_PAYMENT_RESERVATION', 'CONTRACT_CHEQUE'] } }, select: { stage: true, payload: true } },
          },
        },
      },
    });
    if (!driver) throw new NotFoundException('پروندهٔ راننده پیدا نشد.');
    return driver.purchases.map(({ drafts, products, ...purchase }) => {
      const hintDraft = drafts.find((draft) => draft.stage === 'NEED_DECLARED');
      const proforma = drafts.find((draft) => draft.stage === 'PROFORMA_PAYMENT_RESERVATION');
      const contract = drafts.find((draft) => draft.stage === 'CONTRACT_CHEQUE');
      const hint = (hintDraft?.payload as JsonObject | undefined)?.productHint;
      const payloadProducts = (proforma?.payload as JsonObject | undefined)?.products;
      const titles = products.length ? products.map((product) => product.title)
        : Array.isArray(payloadProducts) ? payloadProducts.map((row) => String((row as JsonObject).title || '')).filter(Boolean)
          : typeof hint === 'string' && hint ? [hint] : [];
      const saleAmount = products.length && products.every((product) => product.saleUnitPrice !== null)
        ? String(products.reduce((sum, product) => sum + BigInt(product.quantity) * BigInt(product.saleUnitPrice!), 0n))
        : null;
      return {
        ...purchase,
        label: titles.join('، ') || (typeof hint === 'string' && hint) || `خرید ${purchase.sequence}`,
        products: products.map((product) => ({ ...product, saleUnitPrice: product.saleUnitPrice === null ? null : String(product.saleUnitPrice) })),
        saleAmount,
        contractNumber: typeof (contract?.payload as JsonObject | undefined)?.contractNumber === 'string'
          ? (contract!.payload as JsonObject).contractNumber as string : null,
      };
    });
  }

  async detail(id: string, purchaseId?: string) {
    const driver = await this.prisma.driver.findUnique({
      where: { id },
      include: {
        drafts: { orderBy: { stage: 'asc' }, include: { updatedBy: { select: { id: true, name: true } } } },
        documents: { where: { deletedAt: null }, orderBy: { uploadedAt: 'desc' }, include: { uploadedBy: { select: { id: true, name: true } } } },
          auditEvents: { orderBy: { createdAt: 'desc' }, take: 250, include: { actor: { select: { id: true, name: true } } } },
        purchases: { where: { deletedAt: null }, orderBy: { sequence: 'asc' }, include: { drafts: { orderBy: { stage: 'asc' }, include: { updatedBy: { select: { id: true, name: true } } } }, documents: { where: { deletedAt: null }, orderBy: { uploadedAt: 'desc' }, include: { uploadedBy: { select: { id: true, name: true } } } }, products: { orderBy: [{ createdAt: 'asc' }, { id: 'asc' }] }, installments: { orderBy: { number: 'asc' }, include: { paidBy: { select: { id: true, name: true } } } }, auditEvents: { orderBy: { createdAt: 'desc' }, take: 250, include: { actor: { select: { id: true, name: true } } } } } },
        storeSettlement: true,
      },
    });
    if (!driver) throw new NotFoundException('پرونده پیدا نشد.');
    const purchases = await this.listPurchases(id);
      purchaseId ||= purchases[0]?.id;
    const defaultPurchase = driver.purchases[0];
    if (purchaseId) {
      const purchase = purchaseId === defaultPurchase?.id ? defaultPurchase : await this.prisma.driverPurchase.findFirst({
        where: { id: purchaseId, driverId: id, deletedAt: null },
        include: {
          drafts: { orderBy: { stage: 'asc' }, include: { updatedBy: { select: { id: true, name: true } } } },
          documents: { where: { deletedAt: null }, orderBy: { uploadedAt: 'desc' }, include: { uploadedBy: { select: { id: true, name: true } } } },
          products: { orderBy: [{ createdAt: 'asc' }, { id: 'asc' }] },
          installments: { orderBy: { number: 'asc' }, include: { paidBy: { select: { id: true, name: true } } } },
        auditEvents: { where: { purchaseId: null }, orderBy: { createdAt: 'desc' }, take: 250, include: { actor: { select: { id: true, name: true } } } },
        },
      });
      if (!purchase) throw new NotFoundException('خرید انتخاب‌شده زیر این پرونده پیدا نشد.');
      return {
        ...driver,
        currentStage: purchase.currentStage,
        stageStatus: purchase.stageStatus,
        purchaseId: purchase.id,
        purchaseSequence: purchase.sequence,
        purchases,
        drafts: purchase.drafts,
        documents: [...driver.documents.filter((document) => document.purchaseId === null), ...purchase.documents],
        auditEvents: [...purchase.auditEvents, ...driver.auditEvents.filter((event) => event.purchaseId === null)],
        storeSettlement: driver.storeSettlement ? { ...driver.storeSettlement, amount: String(driver.storeSettlement.amount) } : null,
        products: purchase.products.map((product) => ({
          ...product,
          saleUnitPrice: product.saleUnitPrice === null ? null : String(product.saleUnitPrice),
          supplyUnitCost: product.supplyUnitCost === null ? null : String(product.supplyUnitCost),
        })),
        installments: purchase.installments.map((installment) => ({ ...installment, amount: String(installment.amount) })),
      };
    }
    return {
      ...driver,
      purchases,
      storeSettlement: driver.storeSettlement ? { ...driver.storeSettlement, amount: String(driver.storeSettlement.amount) } : null,
    };
  }

  async saveDraft(id: string, input: SaveDraftDto, actor: AuthenticatedUser, purchaseId?: string) {
    const driver = await this.getActiveDriver(id);
    const purchase = await this.getActivePurchase(id, purchaseId);
    const isHistoricalEdit = purchase.currentStage === 'COMPLETED' || stages.indexOf(input.stage) < stages.indexOf(purchase.currentStage);
    if (purchase.currentStage !== input.stage && !isHistoricalEdit) {
      throw new ConflictException('فقط اطلاعات مرحلهٔ فعلی یا مراحل ثبت‌شدهٔ قبلی قابل ویرایش است.');
    }
    this.assertStageAccess(input.stage, actor);
    const patch = this.sanitizePayload(input.stage, input.payload);
    const profilePatch: Record<string, string | null> = {};
    if (input.stage === 'NEED_DECLARED') {
      for (const key of ['fullName', 'mobile', 'nationalId']) {
        if (!Object.prototype.hasOwnProperty.call(patch, key)) continue;
        const value = patch[key];
        profilePatch[key] = typeof value === 'string' && value.trim() ? value.trim() : null;
        delete patch[key];
      }
    }
    try {
      return await this.prisma.$transaction(async (tx) => {
        const current = await tx.stageDraft.findUnique({ where: { purchaseId_stage: { purchaseId: purchase.id, stage: input.stage } } });
        if (isHistoricalEdit && !current) throw new ConflictException('برای این مرحله اطلاعات ثبت‌شده‌ای پیدا نشد.');
        const previous = (current?.payload || {}) as JsonObject;
        const merged = { ...previous, ...patch };
        const changedProfileKeys = Object.keys(profilePatch).filter((key) => {
          const next = profilePatch[key];
          return (driver as unknown as Record<string, unknown>)[key] !== next;
        });
        let changedKeys = [...Object.keys(patch).filter((key) => key !== 'products' && JSON.stringify(previous[key]) !== JSON.stringify(patch[key])), ...changedProfileKeys];
        let productsToPersist: ReturnType<DriversService['cleanProducts']> | null = null;
        if (input.stage === 'PROFORMA_PAYMENT_RESERVATION' && Array.isArray(patch.products)) {
          const canonical = await tx.driverProduct.findMany({ where: { purchaseId: purchase.id }, orderBy: [{ createdAt: 'asc' }, { id: 'asc' }], select: { title: true, quantity: true, saleUnitPrice: true, supplyUnitCost: true } });
          const complete = patch.products.length > 0 && patch.products.every((item) => {
            const row = item as Record<string, unknown>;
            return Boolean(String(row.title || '').trim()) && Number(row.quantity) > 0 && Number(row.saleUnitPrice) > 0 && Number(row.supplyUnitCost) > 0;
          });
          if (canonical.length || complete) {
            productsToPersist = isHistoricalEdit
              ? this.cleanProducts(patch.products, true)
              : this.cleanProducts(patch.products);
            if (isHistoricalEdit && productsToPersist.some((product, index) => {
              const previousSupplyCost = canonical[index]?.supplyUnitCost ?? null;
              return product.supplyUnitCost === null
                ? previousSupplyCost !== null
                : product.supplyUnitCost === 0
                  ? previousSupplyCost !== 0n
                  : false;
            })) {
              throw new BadRequestException('\u0642\u06cc\u0645\u062a \u062a\u0623\u0645\u06cc\u0646 \u06a9\u0627\u0644\u0627\u06cc \u062c\u062f\u06cc\u062f \u06cc\u0627 \u0648\u06cc\u0631\u0627\u06cc\u0634\u200c\u0634\u062f\u0647 \u0631\u0627 \u0648\u0627\u0631\u062f \u06a9\u0646\u06cc\u062f.');
            }
            const matches = canonical.length === productsToPersist.length && canonical.every((row, index) => {
              const next = productsToPersist![index];
              return row.title === next.title && row.quantity === next.quantity && row.saleUnitPrice?.toString() === String(next.saleUnitPrice) && row.supplyUnitCost?.toString() === String(next.supplyUnitCost);
            });
            if (!matches || Object.prototype.hasOwnProperty.call(previous, 'products')) changedKeys.push('products');
            delete merged.products;
          } else if (JSON.stringify(previous.products) !== JSON.stringify(patch.products)) {
            changedKeys.push('products');
          }
        }
        if (!changedKeys.length) return current;
        const installmentInputsChanged = input.stage === 'PROFORMA_PAYMENT_RESERVATION'
          && changedKeys.some((key) => ['products', 'paymentAmount', 'paymentDate'].includes(key));
        let recalculatedInstallments: ReturnType<typeof buildInstallmentRows> | null = null;
        let priorInstallmentTotal = 0n;
        let preservedPaidInstallmentTotal = 0n;
        if (installmentInputsChanged) {
          const existingInstallments = await tx.driverInstallment.findMany({
            where: { purchaseId: purchase.id },
            orderBy: { number: 'asc' },
            select: { id: true, number: true, amount: true, dueAt: true, paidAt: true, paidById: true },
          });
          if (existingInstallments.length) {
            priorInstallmentTotal = existingInstallments.reduce((sum, installment) => sum + installment.amount, 0n);
            const productsWereEdited = changedKeys.includes('products');
            const savedProducts = await tx.driverProduct.findMany({ where: { purchaseId: purchase.id }, select: { quantity: true, saleUnitPrice: true } });
            let products: { quantity: number; saleUnitPrice: bigint | number | null }[];
            if (productsWereEdited && productsToPersist) {
              products = productsToPersist.map((product) => ({ quantity: product.quantity, saleUnitPrice: BigInt(product.saleUnitPrice) }));
            } else if (savedProducts.length > 0) {
              products = savedProducts;
            } else if (Array.isArray(merged.products) && merged.products.length > 0) {
              products = this.cleanProducts(merged.products).map((product) => ({ quantity: product.quantity, saleUnitPrice: BigInt(product.saleUnitPrice) }));
            } else {
              products = savedProducts;
            }
            const schedule = buildInstallmentRows(id, purchase.id, merged.paymentAmount, merged.paymentDate, products);
            const scheduleTotal = schedule.reduce((sum, installment) => sum + installment.amount, 0n);
            const paidTotal = existingInstallments.reduce((sum, installment) => sum + (installment.paidAt ? installment.amount : 0n), 0n);
            preservedPaidInstallmentTotal = paidTotal;
            const unpaid = existingInstallments.filter((installment) => !installment.paidAt);
            if (paidTotal > scheduleTotal) throw new ConflictException('مجموع اقساط پرداخت‌شده از ماندهٔ جدید بیشتر است؛ اصلاح قیمت با حفظ پرداخت‌های قبلی ممکن نیست.');
            if (unpaid.length) {
              const remaining = scheduleTotal - paidTotal;
              if (remaining < BigInt(unpaid.length)) throw new BadRequestException('ماندهٔ جدید برای تعداد اقساط پرداخت‌نشده کافی نیست.');
              const base = remaining / BigInt(unpaid.length);
              const remainder = remaining % BigInt(unpaid.length);
              const scheduledByNumber = new Map(schedule.map((installment) => [installment.number, installment]));
              recalculatedInstallments = unpaid.map((installment, index) => ({
                driverId: id,
                purchaseId: purchase.id,
                number: installment.number,
                amount: base + (index === unpaid.length - 1 ? remainder : 0n),
                dueAt: changedKeys.includes('paymentDate')
                  ? scheduledByNumber.get(installment.number)?.dueAt ?? installment.dueAt
                  : installment.dueAt,
              }));
            } else {
              recalculatedInstallments = [];
            }
          }
        }
        if (changedProfileKeys.length) {
          const data = Object.fromEntries(changedProfileKeys.map((key) => [key, profilePatch[key]]));
          await tx.driver.update({ where: { id }, data });
        }
        if (current) {
          const updated = await tx.stageDraft.updateMany({
            where: { id: current.id, version: current.version },
            data: { payload: merged as object, version: { increment: 1 }, updatedById: actor.id },
          });
          if (!updated.count) throw new ConflictException('پیش‌نویس هم‌زمان ویرایش شده؛ اطلاعات تازه را بارگذاری و دوباره ذخیره کنید.');
        } else {
          await tx.stageDraft.create({
            data: { driverId: id, purchaseId: purchase.id, stage: input.stage, payload: merged as object, version: 1, updatedById: actor.id },
          });
        }
        if (input.stage === 'PROFORMA_PAYMENT_RESERVATION' && changedKeys.includes('products') && productsToPersist) {
          const corrected = productsToPersist;
          const existingProducts = await tx.driverProduct.findMany({ where: { purchaseId: purchase.id }, orderBy: [{ createdAt: 'asc' }, { id: 'asc' }], include: { supplierSettlements: { select: { id: true } } } });
          if (existingProducts.some((product) => product.supplierSettlements.length) && existingProducts.length !== corrected.length) {
            throw new ConflictException('به‌دلیل ثبت تسویهٔ تأمین‌کننده، تعداد کالاهای این پرونده قابل تغییر نیست.');
          }
          for (const [index, product] of corrected.entries()) {
            const data = { title: product.title, quantity: product.quantity, saleUnitPrice: BigInt(product.saleUnitPrice), supplyUnitCost: product.supplyUnitCost === null ? null : BigInt(product.supplyUnitCost) };
            const existing = existingProducts[index];
            if (existing) {
              await tx.driverProduct.update({ where: { id: existing.id }, data });
              if (existing.supplierSettlements.length) await tx.supplierSettlementRecord.updateMany({ where: { productId: existing.id }, data: { productTitleSnapshot: product.title, quantitySnapshot: product.quantity, saleTotalSnapshot: BigInt(product.saleUnitPrice) * BigInt(product.quantity) } });
            } else {
              await tx.driverProduct.create({ data: { driverId: id, purchaseId: purchase.id, ...data } });
            }
          }
          const removed = existingProducts.slice(corrected.length);
          if (removed.length) await tx.driverProduct.deleteMany({ where: { id: { in: removed.map((product) => product.id) } } });
          if (purchase.sequence === 1) await tx.driver.update({ where: { id }, data: { productHint: corrected.map((product) => product.title).join('، ').slice(0, 160) } });
        }
        if (input.stage === 'PROFORMA_PAYMENT_RESERVATION'
          && changedKeys.some((key) => ['products', 'paymentAmount', 'paymentDate'].includes(key))) {
          const savedProducts = productsToPersist ?? await tx.driverProduct.findMany({
            where: { purchaseId: purchase.id }, select: { quantity: true, saleUnitPrice: true },
          });
          const corrected = savedProducts.length || !Array.isArray(merged.products)
            ? savedProducts
            : this.cleanProducts(merged.products).map((product) => ({ quantity: product.quantity, saleUnitPrice: BigInt(product.saleUnitPrice) }));
          const saleAmount = corrected.reduce((sum, product) => sum + BigInt(product.quantity) * BigInt(product.saleUnitPrice || 0), 0n);
          await tx.auditEvent.create({
            data: {
              driverId: id,
              purchaseId: purchase.id,
              actorId: actor.id,
              eventType: 'FINANCIAL_PRODUCT_CORRECTED',
              details: {
                saleAmount: String(saleAmount),
                soldPairs: corrected.reduce((sum, product) => sum + product.quantity, 0),
                initialPaymentAmount: String(merged.paymentAmount ?? ''),
                paymentDate: typeof merged.paymentDate === 'string' ? merged.paymentDate : null,
              },
            },
          });
        }
        if (recalculatedInstallments) {
        await tx.driverInstallment.deleteMany({ where: { purchaseId: purchase.id, paidAt: null } });
          if (recalculatedInstallments.length) {
            await tx.driverInstallment.createMany({ data: recalculatedInstallments });
          }
        }
        const draft = await tx.stageDraft.findUniqueOrThrow({ where: { purchaseId_stage: { purchaseId: purchase.id, stage: input.stage } } });
        await tx.auditEvent.create({
          data: {
            driverId: id,
            purchaseId: purchase.id,
            actorId: actor.id,
            eventType: isHistoricalEdit ? 'STAGE_DRAFT_CORRECTED' : 'STAGE_DRAFT_SAVED',
            details: { stage: input.stage, changedKeys, version: draft.version, ...(isHistoricalEdit ? { currentStage: purchase.currentStage } : {}) },
          },
        });
        if (recalculatedInstallments) {
          const nextTotal = recalculatedInstallments.reduce((sum, installment) => sum + installment.amount, 0n);
          await tx.auditEvent.create({
            data: {
              driverId: id,
              purchaseId: purchase.id,
              actorId: actor.id,
              eventType: 'INSTALLMENT_PLAN_RECALCULATED',
              details: {
                previousTotal: String(priorInstallmentTotal),
                newTotal: String(preservedPaidInstallmentTotal + nextTotal),
                count: recalculatedInstallments.length,
                reason: changedKeys.filter((key) => ['products', 'paymentAmount', 'paymentDate'].includes(key)),
              },
            },
          });
        }
        return draft;
      }, { isolationLevel: 'Serializable' });
    } catch (error) {
      if (error instanceof ConflictException) throw error;
      if (typeof error === 'object' && error && 'code' in error && error.code === 'P2002' && Object.keys(profilePatch).length) {
        throw new ConflictException('شماره موبایل یا کد ملی واردشده قبلاً برای پروندهٔ دیگری ثبت شده است.');
      }
      if (typeof error === 'object' && error && 'code' in error && (error.code === 'P2002' || error.code === 'P2034')) {
        throw new ConflictException('پیش‌نویس هم‌زمان ویرایش شده؛ اطلاعات تازه را بارگذاری و دوباره ذخیره کنید.');
      }
      throw error;
    }
  }

  async action(id: string, input: WorkflowActionDto, actor: AuthenticatedUser, purchaseId?: string) {
    const driver = await this.getActiveDriver(id);
    const purchase = await this.getActivePurchase(id, purchaseId);
    const stage = purchase.currentStage;
    const draftRow = await this.prisma.stageDraft.findUnique({ where: { purchaseId_stage: { purchaseId: purchase.id, stage } } });
    const currentPayload = (draftRow?.payload || {}) as JsonObject;
    const actionPayload = input.payload ? this.sanitizePayload(stage, input.payload) : {};
    const payload = { ...currentPayload, ...actionPayload };
    const oldStatus = purchase.stageStatus;
    let nextStage: WorkflowStage = stage;
    let nextStatus = 'IN_PROGRESS';
    const action = input.action;

    switch (action) {
      case 'SUBMIT_NEED':
        requireRole(actor, UserRole.SALES_OPERATIONS);
        this.expectStage(stage, 'NEED_DECLARED');
        nextStage = 'APP_VERIFICATION';
        break;
      case 'VERIFY_APP':
        requireRole(actor, UserRole.SALES_OPERATIONS);
        this.expectStage(stage, 'APP_VERIFICATION');
        nonEmptyText(payload.smartFleetNumber, 'شماره هوشمند ناوگان');
        if (payload.ownerVerified !== true || payload.identityVerified !== true) throw new BadRequestException('مالکیت ناوگان و احراز هویت باید تأیید شوند.');
        nextStage = 'CREDIT_REVIEW';
        break;
      case 'SUBMIT_CREDIT':
        requireRole(actor, UserRole.SALES_OPERATIONS);
        this.expectStage(stage, 'CREDIT_REVIEW');
        nonNegativeInteger(payload.sababarTrips, 'تعداد سفر صبابار');
        nonNegativeInteger(payload.transportPayments, 'تعداد پرداخت ترنسپورت');
        nonEmptyText(payload.lastWaybillDate, 'تاریخ آخرین بارنامه');
        nonEmptyText(payload.bankRank, 'رتبه اعتباری');
        nonNegativeInteger(payload.suggestedLimit, 'سقف پیشنهادی', Number.MAX_SAFE_INTEGER);
        nextStatus = 'AWAITING_CREDIT_APPROVAL';
        break;
      case 'APPROVE_CREDIT':
        requireRole(actor, UserRole.CREDIT_APPROVER);
        this.expectStage(stage, 'CREDIT_REVIEW');
        this.expectStatus(oldStatus, 'AWAITING_CREDIT_APPROVAL');
        positiveMoney(payload.approvedLimit, 'سقف اعتبار مصوب');
        nextStage = 'PROFORMA_PAYMENT_RESERVATION';
        break;
      case 'REJECT_CREDIT':
      case 'REQUEST_CREDIT_CHANGES':
        requireRole(actor, UserRole.CREDIT_APPROVER);
        this.expectStage(stage, 'CREDIT_REVIEW');
        this.expectStatus(oldStatus, 'AWAITING_CREDIT_APPROVAL');
        nextStatus = action === 'REJECT_CREDIT' ? 'CREDIT_REJECTED' : 'CREDIT_CHANGES_REQUESTED';
        if (input.note?.trim()) payload.decisionNote = input.note.trim();
        break;
      case 'SUBMIT_PROFORMA':
        requireRole(actor, UserRole.SALES_OPERATIONS);
        this.expectStage(stage, 'PROFORMA_PAYMENT_RESERVATION');
        if (!await this.hasDocument(id, DocumentCategory.PROFORMA, stage, purchase.id)) throw new UnprocessableEntityException('ابتدا پیش‌فاکتور همین مرحله را بارگذاری کنید.');
        const canonicalProducts = await this.prisma.driverProduct.findMany({
          where: { purchaseId: purchase.id },
          orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
          select: { title: true, quantity: true, saleUnitPrice: true, supplyUnitCost: true },
        });
        if (canonicalProducts.length) {
          payload.products = canonicalProducts.map((product) => ({
            title: product.title,
            quantity: product.quantity,
            saleUnitPrice: product.saleUnitPrice === null ? '' : String(product.saleUnitPrice),
            supplyUnitCost: product.supplyUnitCost === null ? '' : String(product.supplyUnitCost),
          }));
        }
        if (!Array.isArray(payload.products) || payload.products.length === 0) throw new UnprocessableEntityException('حداقل یک کالا را با تعداد و قیمت‌های آن ثبت کنید.');
        this.cleanProducts(payload.products);
        nonEmptyText(payload.invoiceDate, 'تاریخ پیش‌فاکتور');
        nextStatus = 'AWAITING_INITIAL_PAYMENT';
        break;
      case 'REGISTER_INITIAL_PAYMENT':
        requireRole(actor, UserRole.SALES_OPERATIONS);
        this.expectStage(stage, 'PROFORMA_PAYMENT_RESERVATION');
        this.expectStatus(oldStatus, 'AWAITING_INITIAL_PAYMENT');
        positiveMoney(payload.paymentAmount, 'مبلغ پرداخت');
        nonEmptyText(payload.paymentDate, 'تاریخ پرداخت');
        nextStatus = 'AWAITING_PAYMENT_CONFIRMATION';
        break;
      case 'CONFIRM_INITIAL_PAYMENT':
        requireRole(actor, UserRole.LEGAL_FINANCE);
        this.expectStage(stage, 'PROFORMA_PAYMENT_RESERVATION');
        this.expectStatus(oldStatus, 'AWAITING_PAYMENT_CONFIRMATION');
        positiveMoney(payload.paymentAmount, 'مبلغ پرداخت');
        nonEmptyText(payload.paymentDate, 'تاریخ پرداخت');
        if (payload.paymentReceivedConfirmed !== true) throw new BadRequestException('تأیید دریافت پیش‌پرداخت را علامت بزنید.');
        nextStatus = 'PAYMENT_CONFIRMED_AWAITING_RESERVATION';
        break;
      case 'RESERVE_GOODS':
        requireRole(actor, UserRole.SALES_OPERATIONS);
        this.expectStage(stage, 'PROFORMA_PAYMENT_RESERVATION');
        this.expectStatus(oldStatus, 'PAYMENT_CONFIRMED_AWAITING_RESERVATION');
        nonEmptyText(payload.reservationLocation, 'محل رزرو کالا');
        nonEmptyText(payload.reservationDate, 'تاریخ رزرو');
        if (payload.reservationConfirmed !== true) throw new BadRequestException('تأیید رزرو کالا را علامت بزنید.');
        nextStage = 'CONTRACT_CHEQUE';
        break;
      case 'SUBMIT_CONTRACT_CHEQUE':
        requireRole(actor, UserRole.SALES_OPERATIONS);
        this.expectStage(stage, 'CONTRACT_CHEQUE');
        if (!await this.hasDocument(id, DocumentCategory.CONTRACT, stage, purchase.id) || !await this.hasDocument(id, DocumentCategory.CHEQUE, stage, purchase.id)) {
          throw new UnprocessableEntityException('تصویر قرارداد و چک باید هر دو بارگذاری شوند.');
        }
        nextStatus = 'AWAITING_LEGAL_FINANCE_APPROVAL';
        break;
      case 'APPROVE_CONTRACT_CHEQUE':
        requireRole(actor, UserRole.LEGAL_FINANCE);
        this.expectStage(stage, 'CONTRACT_CHEQUE');
        this.expectStatus(oldStatus, 'AWAITING_LEGAL_FINANCE_APPROVAL');
        if (payload.contractChecked !== true || payload.chequeChecked !== true) throw new BadRequestException('قرارداد و چک باید جداگانه تأیید شوند.');
        positiveMoney(payload.chequeAmount, 'مبلغ چک');
        nonEmptyText(payload.chequeNumber, 'شماره چک');
        nonEmptyText(payload.chequeDueDate, 'تاریخ سررسید چک');
        nextStage = 'DELIVERY_FINAL_DOCS';
        break;
      case 'COMPLETE_DELIVERY':
        requireRole(actor, UserRole.SALES_OPERATIONS);
        this.expectStage(stage, 'DELIVERY_FINAL_DOCS');
        for (const key of ['contractPhysical', 'chequePhysical', 'goodsDelivered']) {
          if (payload[key] !== true) throw new UnprocessableEntityException('همهٔ تأییدهای تحویل و دریافت مستندات باید ثبت شوند.');
        }
        nonEmptyText(payload.deliveryDate, 'تاریخ تحویل');
        nextStage = 'COMPLETED';
        nextStatus = 'COMPLETED';
        break;
      default:
        throw new BadRequestException('اقدام گردش‌کار شناخته‌شده نیست.');
    }

    const details = {
      action,
      fromStage: stage,
      toStage: nextStage,
      fromStatus: oldStatus,
      toStatus: nextStatus,
      ...(input.note?.trim() ? { note: input.note.trim() } : {}),
    };
    return this.prisma.$transaction(async (tx) => {
      let financialSnapshot: JsonObject = {};
      const changed = await tx.driverPurchase.updateMany({
        where: { id: purchase.id, deletedAt: null, currentStage: stage, stageStatus: oldStatus, driver: { archivedAt: null } },
        data: { currentStage: nextStage, stageStatus: nextStatus },
      });
      if (!changed.count) throw new ConflictException('پرونده هم‌زمان تغییر کرده؛ اطلاعات تازه را دوباره بارگذاری کنید.');
      const canonicalProductCount = stage === 'PROFORMA_PAYMENT_RESERVATION' ? await tx.driverProduct.count({ where: { purchaseId: purchase.id } }) : 0;
      const persistedPayload = { ...payload };
      if (canonicalProductCount) delete persistedPayload.products;
      await tx.stageDraft.upsert({
        where: { purchaseId_stage: { purchaseId: purchase.id, stage } },
        create: { driverId: id, purchaseId: purchase.id, stage, payload: persistedPayload as object, version: 1, updatedById: actor.id },
        update: { payload: persistedPayload as object, version: { increment: 1 }, updatedById: actor.id },
      });
      if (action === 'SUBMIT_PROFORMA') {
        const products = this.cleanProducts(payload.products);
        const existingProducts = await tx.driverProduct.findMany({ where: { purchaseId: purchase.id }, orderBy: [{ createdAt: 'asc' }, { id: 'asc' }], select: { title: true, quantity: true, saleUnitPrice: true, supplyUnitCost: true } });
        if (existingProducts.length) {
          const matches = existingProducts.length === products.length && existingProducts.every((saved, index) => {
            const submitted = products[index];
            return saved.title === submitted.title && saved.quantity === submitted.quantity && saved.saleUnitPrice?.toString() === String(submitted.saleUnitPrice) && saved.supplyUnitCost?.toString() === String(submitted.supplyUnitCost);
          });
          if (!matches) throw new ConflictException('ابتدا تغییرات کالا را با «ذخیرهٔ موقت» ثبت کنید، سپس پیش‌فاکتور را ارسال کنید.');
        } else {
          await tx.driverProduct.createMany({
            data: products.map((product) => ({
              driverId: id,
              purchaseId: purchase.id,
              title: product.title,
              quantity: product.quantity,
              saleUnitPrice: BigInt(product.saleUnitPrice),
              supplyUnitCost: BigInt(product.supplyUnitCost),
            })),
          });
        }
        const productTitles = existingProducts.length ? existingProducts.map((product) => product.title) : products.map((product) => product.title);
        if (purchase.sequence === 1) await tx.driver.update({ where: { id }, data: { productHint: productTitles.join('، ').slice(0, 160) } });
        const savedDraft = await tx.stageDraft.findUnique({ where: { purchaseId_stage: { purchaseId: purchase.id, stage } } });
        if (savedDraft?.payload && typeof savedDraft.payload === 'object' && !Array.isArray(savedDraft.payload)) {
          const cleanPayload = { ...(savedDraft.payload as JsonObject) };
          delete cleanPayload.products;
          await tx.stageDraft.update({ where: { id: savedDraft.id }, data: { payload: cleanPayload as object, version: { increment: 1 } } });
        }
      }
      if (action === 'CONFIRM_INITIAL_PAYMENT') {
        const savedProducts = await tx.driverProduct.findMany({ where: { purchaseId: purchase.id }, select: { quantity: true, saleUnitPrice: true } });
        const products = savedProducts.length ? savedProducts : Array.isArray(payload.products) && payload.products.length > 0
          ? this.cleanProducts(payload.products).map((product) => ({ quantity: product.quantity, saleUnitPrice: BigInt(product.saleUnitPrice) })) : [];
        const saleAmount = products.reduce((sum, product) => sum + BigInt(product.quantity) * BigInt(product.saleUnitPrice || 0), 0n);
        financialSnapshot = {
          paymentDate: String(payload.paymentDate),
          initialPaymentAmount: String(payload.paymentAmount),
          saleAmount: String(saleAmount),
          soldPairs: products.reduce((sum, product) => sum + product.quantity, 0),
        };
        const installments = buildInstallmentRows(id, purchase.id, payload.paymentAmount, payload.paymentDate, products);
        if (installments.length) {
          const created = await tx.driverInstallment.createMany({ data: installments, skipDuplicates: true });
          if (created.count > 0) {
            const totalAmount = installments.reduce((sum, item) => sum + item.amount, 0n);
            await tx.auditEvent.create({
              data: {
                driverId: id,
                purchaseId: purchase.id,
                actorId: actor.id,
                eventType: 'INSTALLMENT_PLAN_CREATED',
                details: { count: created.count, totalAmount: String(totalAmount), initialPayment: String(payload.paymentAmount), dueDates: installments.map((item) => item.dueAt.toISOString().slice(0, 10)) },
              },
            });
          }
        }
      }
      await tx.auditEvent.create({ data: { driverId: id, purchaseId: purchase.id, actorId: actor.id, eventType: `WORKFLOW_${action}`, details: { ...details, ...financialSnapshot } } });
      const updatedPurchase = await tx.driverPurchase.findUniqueOrThrow({ where: { id: purchase.id } });
      return { ...driver, currentStage: updatedPurchase.currentStage, stageStatus: updatedPurchase.stageStatus, purchaseId: purchase.id, purchaseSequence: purchase.sequence };
    });
  }

  async backToPreviousStage(id: string, actor: AuthenticatedUser, purchaseId?: string) {
    if (!actor.roles.includes(UserRole.SUPER_ADMIN) && !actor.roles.includes(UserRole.SALES_OPERATIONS) && !actor.roles.includes(UserRole.LEGAL_FINANCE)) {
      throw new ForbiddenException('برای بازگرداندن پرونده به مرحلهٔ قبل دسترسی ندارید.');
    }
    const driver = await this.getActiveDriver(id);
    const purchase = await this.getActivePurchase(id, purchaseId);
    const currentIndex = stages.indexOf(purchase.currentStage);
    if (currentIndex <= 0) throw new BadRequestException('این پرونده مرحلهٔ قبلی ندارد.');
    const previousStage = stages[currentIndex - 1];
    return this.prisma.$transaction(async (tx) => {
      const changed = await tx.driverPurchase.updateMany({
        where: { id: purchase.id, deletedAt: null, currentStage: purchase.currentStage, stageStatus: purchase.stageStatus, driver: { archivedAt: null } },
        data: { currentStage: previousStage, stageStatus: 'IN_PROGRESS' },
      });
      if (!changed.count) throw new ConflictException('وضعیت پرونده هم‌زمان تغییر کرده است؛ اطلاعات را تازه‌سازی و دوباره تلاش کنید.');
      await tx.auditEvent.create({
        data: {
          driverId: id,
          purchaseId: purchase.id,
          actorId: actor.id,
          eventType: 'WORKFLOW_STAGE_REOPENED',
          details: { fromStage: purchase.currentStage, toStage: previousStage, fromStatus: purchase.stageStatus, toStatus: 'IN_PROGRESS' },
        },
      });
      return { ...driver, currentStage: previousStage, stageStatus: 'IN_PROGRESS', purchaseId: purchase.id, purchaseSequence: purchase.sequence };
    });
  }

  async createInstallmentPlan(id: string, actor: AuthenticatedUser, purchaseId?: string) {
    requireRole(actor, UserRole.LEGAL_FINANCE);
    const driver = await this.prisma.driver.findUnique({ where: { id }, select: { id: true } });
    if (!driver) throw new NotFoundException('پرونده پیدا نشد.');
    const purchase = await this.getActivePurchase(id, purchaseId);
    return this.prisma.$transaction(async (tx) => {
      const existingRows = await tx.driverInstallment.findMany({ where: { purchaseId: purchase.id }, orderBy: { number: 'asc' } });
      if (existingRows.length >= INSTALLMENT_COUNT) return { created: false, count: existingRows.length };
      const draft = await tx.stageDraft.findUnique({ where: { purchaseId_stage: { purchaseId: purchase.id, stage: 'PROFORMA_PAYMENT_RESERVATION' } } });
      const payload = (draft?.payload || {}) as JsonObject;
      if (payload.paymentReceivedConfirmed !== true) throw new ConflictException('پرداخت اولیه باید توسط مالی تأیید شود.');
      const confirmation = await tx.auditEvent.findFirst({ where: { purchaseId: purchase.id, eventType: 'WORKFLOW_CONFIRM_INITIAL_PAYMENT' }, select: { id: true } });
      const legacyConfirmedStage = isAfterInitialPayment(purchase.currentStage);
      if (!confirmation && !legacyConfirmedStage) throw new ConflictException('تأیید پرداخت اولیه در تاریخچه پیدا نشد.');
      const products = Array.isArray(payload.products) && payload.products.length > 0
        ? this.cleanProducts(payload.products).map((product) => ({ quantity: product.quantity, saleUnitPrice: BigInt(product.saleUnitPrice) }))
        : await tx.driverProduct.findMany({ where: { purchaseId: purchase.id }, select: { quantity: true, saleUnitPrice: true } });
      const installments = buildInstallmentRows(id, purchase.id, payload.paymentAmount, payload.paymentDate, products);
      if (!installments.length) throw new BadRequestException('اطلاعات کالای قیمت‌دار و پرداخت اولیه برای ساخت برنامهٔ قسط کافی نیست.');
      const existingNumbers = new Set(existingRows.map((item) => item.number));
      const missingInstallments = installments.filter((item) => !existingNumbers.has(item.number));
      const created = await tx.driverInstallment.createMany({ data: missingInstallments, skipDuplicates: true });
      const initialPayment = String(payload.paymentAmount);
      const totalAmount = installments.reduce((sum, item) => sum + item.amount, 0n);
      if (created.count > 0) {
        await tx.auditEvent.create({
          data: {
            driverId: id,
            purchaseId: purchase.id,
            actorId: actor.id,
            eventType: 'INSTALLMENT_PLAN_CREATED',
            details: { count: created.count, totalAmount: String(totalAmount), initialPayment, dueDates: installments.map((item) => item.dueAt.toISOString().slice(0, 10)) },
          },
        });
      }
      const count = await tx.driverInstallment.count({ where: { purchaseId: purchase.id } });
      return { created: created.count > 0, count, totalAmount: String(totalAmount) };
    });
  }

  async archive(id: string, input: ArchiveDriverDto, actor: AuthenticatedUser) {
    requireRole(actor, UserRole.SALES_OPERATIONS);
    const driver = await this.getActiveDriver(id);
    await this.prisma.$transaction(async (tx) => {
      await tx.driver.update({ where: { id }, data: { archivedAt: new Date(), archivedById: actor.id, archiveReason: input.reason?.trim() || null } });
      await tx.auditEvent.create({ data: { driverId: id, actorId: actor.id, eventType: 'DRIVER_ARCHIVED', details: { reason: input.reason?.trim() || null } } });
    });
    return { ok: true };
  }

  async restore(id: string, actor: AuthenticatedUser) {
    requireRole(actor, UserRole.SUPER_ADMIN);
    const driver = await this.prisma.driver.findUnique({ where: { id } });
    if (!driver) throw new NotFoundException('پرونده پیدا نشد.');
    if (!driver.archivedAt) throw new ConflictException('پرونده در آرشیو نیست.');
    await this.prisma.$transaction(async (tx) => {
      await tx.driver.update({ where: { id }, data: { archivedAt: null, archivedById: null, archiveReason: null } });
      await tx.auditEvent.create({ data: { driverId: id, actorId: actor.id, eventType: 'DRIVER_RESTORED', details: {} } });
    });
    return { ok: true };
  }

  async settleStore(id: string, input: StoreSettlementDto, actor: AuthenticatedUser) {
    requireRole(actor, UserRole.LEGAL_FINANCE);
    await this.getActiveDriver(id);
    const settledAt = dateOnly(input.settledAt, 'تاریخ تسویه');
    const existing = await this.prisma.storeSettlement.findUnique({ where: { driverId: id } });
    const settlement = await this.prisma.$transaction(async (tx) => {
      const result = await tx.storeSettlement.upsert({
        where: { driverId: id },
        create: { driverId: id, amount: BigInt(input.amount), settledAt, registeredById: actor.id },
        update: { amount: BigInt(input.amount), settledAt, registeredById: actor.id },
      });
      await tx.auditEvent.create({
        data: { driverId: id, actorId: actor.id, eventType: existing ? 'STORE_SETTLEMENT_UPDATED' : 'STORE_SETTLEMENT_RECORDED', details: { amount: String(input.amount), settledAt: input.settledAt } },
      });
      return result;
    });
    return { ...settlement, amount: String(settlement.amount) };
  }

  async recordInstallmentPayment(id: string, installmentId: string, input: RecordInstallmentPaymentDto, actor: AuthenticatedUser, purchaseId?: string) {
    requireRole(actor, UserRole.LEGAL_FINANCE);
    const driver = await this.prisma.driver.findUnique({ where: { id }, select: { id: true } });
    if (!driver) throw new NotFoundException('\u067e\u0631\u0648\u0646\u062f\u0647 \u067e\u06cc\u062f\u0627 \u0646\u0634\u062f.');
    const paidAt = dateOnly(input.paidAt, '\u062a\u0627\u0631\u06cc\u062e \u067e\u0631\u062f\u0627\u062e\u062a');
    const todayInTehran = new Intl.DateTimeFormat('en-CA', {
      timeZone: 'Asia/Tehran', year: 'numeric', month: '2-digit', day: '2-digit',
    }).format(new Date());
    if (input.paidAt > todayInTehran) throw new BadRequestException('\u062a\u0627\u0631\u06cc\u062e \u067e\u0631\u062f\u0627\u062e\u062a \u0646\u0645\u06cc\u200c\u062a\u0648\u0627\u0646\u062f \u062f\u0631 \u0622\u06cc\u0646\u062f\u0647 \u0628\u0627\u0634\u062f.');
    return this.prisma.$transaction(async (tx) => {
      if (!purchaseId) {
        const purchase = await tx.driverPurchase.findFirst({ where: { driverId: id, sequence: 1, deletedAt: null, driver: { archivedAt: null } } });
        if (!purchase) throw new NotFoundException('خرید فعال زیر این پرونده پیدا نشد.');
        purchaseId = purchase.id;
      }
      const existing = await tx.driverInstallment.findFirst({ where: { id: installmentId, driverId: id, purchase: { deletedAt: null }, ...(purchaseId ? { purchaseId } : {}) } });
      if (!existing) throw new NotFoundException('\u0642\u0633\u0637 \u0645\u0648\u0631\u062f\u0646\u0638\u0631 \u067e\u06cc\u062f\u0627 \u0646\u0634\u062f.');
      const amountChanged = input.amount !== undefined && BigInt(input.amount) !== existing.amount;
      const changed = await tx.driverInstallment.updateMany({
        where: { id: installmentId, driverId: id, paidAt: existing.paidAt, amount: existing.amount },
        data: { paidAt, paidById: actor.id, ...(input.amount !== undefined ? { amount: BigInt(input.amount) } : {}) },
      });
      if (!changed.count) throw new ConflictException('\u0642\u0633\u0637 \u0647\u0645\u200c\u0632\u0645\u0627\u0646 \u062a\u063a\u06cc\u06cc\u0631 \u06a9\u0631\u062f\u0647\u061b \u0627\u0637\u0644\u0627\u0639\u0627\u062a \u062a\u0627\u0632\u0647 \u0631\u0627 \u0628\u0627\u0631\u06af\u0630\u0627\u0631\u06cc \u06a9\u0646\u06cc\u062f.');
      const updated = await tx.driverInstallment.findUniqueOrThrow({ where: { id: installmentId } });
      await tx.auditEvent.create({
        data: {
          driverId: id,
          purchaseId: existing.purchaseId,
          actorId: actor.id,
          eventType: amountChanged ? 'INSTALLMENT_PAYMENT_AMOUNT_UPDATED' : existing.paidAt ? 'INSTALLMENT_PAYMENT_UPDATED' : 'INSTALLMENT_PAYMENT_RECORDED',
          details: { installmentId, number: existing.number, previousAmount: String(existing.amount), amount: String(input.amount ?? existing.amount), paidAt: paidAt.toISOString() },
        },
      });
      return { ...updated, amount: String(updated.amount) };
    }, { isolationLevel: 'Serializable' });
  }

  async recordInstallmentContact(id: string, input: { installmentId: string; note: string }, actor: AuthenticatedUser, purchaseId?: string) {
    requireRole(actor, UserRole.LEGAL_FINANCE);
    await this.getActiveDriver(id);
    const note = input.note.trim();
    if (!note || note.length > 1000) throw new BadRequestException('یادداشت تماس باید بین ۱ تا ۱۰۰۰ نویسه باشد.');

    const today = new Intl.DateTimeFormat('en-CA', {
      timeZone: 'Asia/Tehran', year: 'numeric', month: '2-digit', day: '2-digit',
    }).format(new Date());
    const installment = await this.prisma.driverInstallment.findFirst({
      where: { id: input.installmentId, driverId: id, purchase: { deletedAt: null }, ...(purchaseId ? { purchaseId } : {}) },
      select: { id: true, purchaseId: true, number: true, dueAt: true, paidAt: true },
    });
    if (!installment) throw new NotFoundException('قسط موردنظر پیدا نشد.');
    const daysUntilDue = (Date.parse(`${installment.dueAt.toISOString().slice(0, 10)}T00:00:00.000Z`) - Date.parse(`${today}T00:00:00.000Z`)) / 86_400_000;
    if (installment.paidAt || daysUntilDue < 0 || daysUntilDue > 3) {
      throw new ConflictException('ثبت یادداشت تماس فقط برای قسط پرداخت‌نشده با سررسید ۳ روز آینده ممکن است.');
    }

      const event = await this.prisma.auditEvent.create({
      data: {
        driverId: id,
        purchaseId: installment.purchaseId,
        actorId: actor.id,
        eventType: 'INSTALLMENT_CONTACT_ATTEMPT',
        details: {
          note,
          installmentId: installment.id,
          installmentNumber: installment.number,
          installmentNumbers: [installment.number],
          dueAt: installment.dueAt.toISOString(),
        },
      },
    });
    return { id: event.id, createdAt: event.createdAt };
  }

  private async getActiveDriver(id: string) {
    const driver = await this.prisma.driver.findUnique({ where: { id } });
    if (!driver) throw new NotFoundException('پرونده پیدا نشد.');
    if (driver.archivedAt) throw new ConflictException('پرونده آرشیو شده است.');
    return driver;
  }

  private async getActivePurchase(driverId: string, purchaseId?: string) {
    if (!purchaseId) {
      const purchase = await this.prisma.driverPurchase.findFirst({ where: { driverId, sequence: 1, deletedAt: null, driver: { archivedAt: null } } });
      if (!purchase) throw new NotFoundException('خرید فعال زیر این پرونده پیدا نشد.');
      return purchase;
    }
    const purchase = await this.prisma.driverPurchase.findFirst({
      where: { id: purchaseId, driverId, deletedAt: null, driver: { archivedAt: null } },
    });
    if (!purchase) throw new NotFoundException('خرید فعال زیر این پرونده پیدا نشد.');
    return purchase;
  }

  private async hasDocument(driverId: string, category: DocumentCategory, stage?: WorkflowStage, purchaseId?: string) {
    return (await this.prisma.driverDocument.count({
      where: { driverId, ...(purchaseId ? { purchaseId } : {}), category, deletedAt: null, ...(stage ? { OR: [{ stage }, { stage: null }] } : {}) },
    })) > 0;
  }

  private assertStageAccess(stage: WorkflowStage, actor: AuthenticatedUser) {
    if (actor.roles.includes('SUPER_ADMIN')) return;
    const allowed = stage === 'CREDIT_REVIEW' ? [UserRole.SALES_OPERATIONS, UserRole.CREDIT_APPROVER]
      : stage === 'CONTRACT_CHEQUE' || stage === 'PROFORMA_PAYMENT_RESERVATION' || stage === 'DELIVERY_FINAL_DOCS'
        ? [UserRole.SALES_OPERATIONS, UserRole.LEGAL_FINANCE]
        : [UserRole.SALES_OPERATIONS];
    if (!allowed.some((role) => actor.roles.includes(role))) throw new ForbiddenException('برای ذخیرهٔ این مرحله دسترسی ندارید.');
  }

  private sanitizePayload(stage: WorkflowStage, input: JsonObject): JsonObject {
    const allowed = stageFields[stage];
    const entries = Object.entries(input);
    if (entries.length > 40 || entries.some(([key]) => !allowed.has(key))) throw new BadRequestException('یکی از فیلدهای فرم معتبر نیست.');
    const safe: JsonObject = {};
    for (const [key, value] of entries) {
      if (key === 'products' && stage === 'PROFORMA_PAYMENT_RESERVATION') {
        safe.products = this.sanitizeProductDrafts(value);
        continue;
      }
      if (typeof value === 'string' && value.length > 2000) throw new BadRequestException(`مقدار ${key} بیش از حد طولانی است.`);
      if (value !== null && !['string', 'number', 'boolean'].includes(typeof value)) throw new BadRequestException(`نوع دادهٔ ${key} معتبر نیست.`);
      if (stage === 'NEED_DECLARED' && typeof value === 'string') {
        const text = value.trim();
        if (key === 'fullName' && (text.length < 2 || text.length > 120)) throw new BadRequestException('نام و نام خانوادگی باید بین ۲ تا ۱۲۰ نویسه باشد.');
        if (key === 'mobile' && !/^09\d{9}$/.test(text)) throw new BadRequestException('شماره موبایل باید ۱۱ رقم و با ۰۹ شروع شود.');
        if (key === 'nationalId' && text !== '' && !/^\d{10}$/.test(text)) throw new BadRequestException('کد ملی باید ۱۰ رقم باشد.');
        if (key === 'productHint' && text.length > 160) throw new BadRequestException('عنوان کالای موردنظر حداکثر ۱۶۰ نویسه است.');
        safe[key] = text;
        continue;
      }
      if (stage === 'NEED_DECLARED' && ['fullName', 'mobile', 'nationalId', 'productHint'].includes(key)
        && (value !== null || key === 'fullName' || key === 'mobile')) {
        throw new BadRequestException(`مقدار فیلد ${key} معتبر نیست.`);
      }
      if (typeof value === 'number' && (!Number.isFinite(value) || value < 0 || value > Number.MAX_SAFE_INTEGER)) throw new BadRequestException(`عدد ${key} معتبر نیست.`);
      safe[key] = value;
    }
    return safe;
  }

  private expectStage(actual: WorkflowStage, expected: WorkflowStage) {
    if (actual !== expected) throw new ConflictException('این اقدام با مرحلهٔ فعلی پرونده سازگار نیست.');
  }

  private expectStatus(actual: string, expected: string) {
    if (actual !== expected) throw new ConflictException('پرونده در وضعیت مناسب برای این اقدام نیست.');
  }

  private requirePositiveInteger(value: unknown, label: string) {
    const number = nonNegativeInteger(value, label);
    if (number < 1) throw new BadRequestException(`${label} باید بیشتر از صفر باشد.`);
    return number;
  }

  private cleanProducts(value: unknown): { title: string; quantity: number; saleUnitPrice: number; supplyUnitCost: number }[];
  private cleanProducts(value: unknown, allowUnpricedSupplyCost: true): { title: string; quantity: number; saleUnitPrice: number; supplyUnitCost: number | null }[];
  private cleanProducts(value: unknown, allowUnpricedSupplyCost = false): { title: string; quantity: number; saleUnitPrice: number; supplyUnitCost: number | null }[] {
    if (!Array.isArray(value) || value.length > 30) throw new BadRequestException('فهرست کالاها معتبر نیست.');
    return value.map((item) => {
      if (!item || typeof item !== 'object' || Array.isArray(item)) throw new BadRequestException('مشخصات یکی از کالاها معتبر نیست.');
      const row = item as Record<string, unknown>;
      if (Object.keys(row).some((key) => !['title', 'quantity', 'saleUnitPrice', 'supplyUnitCost'].includes(key))) throw new BadRequestException('فیلد یکی از کالاها معتبر نیست.');
      return {
        title: nonEmptyText(row.title, 'نام کالا'),
        quantity: this.requirePositiveInteger(row.quantity, 'تعداد کالا'),
        saleUnitPrice: positiveMoney(row.saleUnitPrice, 'قیمت فروش هر واحد'),
        supplyUnitCost: allowUnpricedSupplyCost && (row.supplyUnitCost === '' || row.supplyUnitCost === null || row.supplyUnitCost === undefined)
          ? null
          : allowUnpricedSupplyCost
            ? nonNegativeInteger(row.supplyUnitCost, '\u0642\u06cc\u0645\u062a \u062a\u0623\u0645\u06cc\u0646 \u0647\u0631 \u0648\u0627\u062d\u062f', Number.MAX_SAFE_INTEGER)
            : positiveMoney(row.supplyUnitCost, '\u0642\u06cc\u0645\u062a \u062a\u0623\u0645\u06cc\u0646 \u0647\u0631 \u0648\u0627\u062d\u062f'),
      };
    });
  }

  private sanitizeProductDrafts(value: unknown) {
    if (!Array.isArray(value) || value.length > 30) throw new BadRequestException('فهرست کالاها معتبر نیست.');
    return value.map((item) => {
      if (!item || typeof item !== 'object' || Array.isArray(item)) throw new BadRequestException('مشخصات یکی از کالاها معتبر نیست.');
      const row = item as Record<string, unknown>;
      if (Object.keys(row).some((key) => !['title', 'quantity', 'saleUnitPrice', 'supplyUnitCost'].includes(key))) throw new BadRequestException('فیلد یکی از کالاها معتبر نیست.');
      for (const key of ['title', 'quantity', 'saleUnitPrice', 'supplyUnitCost']) {
        const field = row[key];
        if (field !== undefined && field !== null && typeof field !== 'string' && typeof field !== 'number') throw new BadRequestException('نوع دادهٔ یکی از کالاها معتبر نیست.');
        if (typeof field === 'string' && field.length > 300) throw new BadRequestException('مقدار کالا بیش از حد طولانی است.');
        if (typeof field === 'number' && (!Number.isFinite(field) || field < 0 || field > Number.MAX_SAFE_INTEGER)) throw new BadRequestException('عدد کالا معتبر نیست.');
      }
      return { title: row.title ?? '', quantity: row.quantity ?? '', saleUnitPrice: row.saleUnitPrice ?? '', supplyUnitCost: row.supplyUnitCost ?? '' };
    });
  }
}
