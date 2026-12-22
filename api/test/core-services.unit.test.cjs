const assert = require('node:assert/strict');
const test = require('node:test');
const { mkdtemp, rm } = require('node:fs/promises');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { BadRequestException, ConflictException, ForbiddenException, HttpException, NotFoundException, UnprocessableEntityException } = require('@nestjs/common');
const { AuditQueryService } = require('../dist/audit/audit.service.js');
const { AuthService } = require('../dist/auth/auth.service.js');
const { DocumentsService } = require('../dist/drivers/documents.service.js');
const { DriversService } = require('../dist/drivers/drivers.service.js');
const { UsersService } = require('../dist/users/users.service.js');
const { SupplierSettlementsService } = require('../dist/supplier-settlements/supplier-settlements.service.js');
const { DashboardService } = require('../dist/dashboard/dashboard.service.js');
const { dateOnly, hasRole, nonEmptyText, nonNegativeInteger, positiveMoney, requireRole } = require('../dist/drivers/workflow.js');

// Unit tests keep Prisma in memory; the smoke suite separately checks these flows against local PostgreSQL.
const actor = (id, ...roles) => ({ id, name: id, username: id, roles });

test('driver duplicate errors identify the conflicting unique field in Persian', async () => {
  const cases = [
    { target: ['mobile'], expected: '\u0627\u06cc\u0646 \u0634\u0645\u0627\u0631\u0647\u0654 \u0645\u0648\u0628\u0627\u06cc\u0644 \u0642\u0628\u0644\u0627\u064b \u0628\u0631\u0627\u06cc \u067e\u0631\u0648\u0646\u062f\u0647\u0654 \u062f\u06cc\u06af\u0631\u06cc \u062b\u0628\u062a \u0634\u062f\u0647 \u0627\u0633\u062a.' },
    { target: ['nationalId'], expected: '\u06a9\u062f \u0645\u0644\u06cc \u0648\u0627\u0631\u062f\u0634\u062f\u0647 \u0642\u0628\u0644\u0627\u064b \u0628\u0631\u0627\u06cc \u067e\u0631\u0648\u0646\u062f\u0647\u0654 \u062f\u06cc\u06af\u0631\u06cc \u062b\u0628\u062a \u0634\u062f\u0647 \u0627\u0633\u062a.' },
  ];
  for (const { target, expected } of cases) {
    const service = new DriversService({
      $transaction: async (callback) => callback({
        driver: { create: async () => { throw { code: 'P2002', meta: { target } }; } },
      }),
    });
    await assert.rejects(
      service.create({ fullName: 'Test Driver', mobile: '09123456789', nationalId: '1234567890' }, actor('sales', 'SALES_OPERATIONS')),
      (error) => error instanceof ConflictException && error.message === expected,
    );
  }
});

test('dashboard sales count represents tire pairs sold, not confirmed driver cases', async () => {
  const today = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Tehran', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());
  const dashboard = new DashboardService({
    driver: { count: async () => 1 },
    driverPurchase: { groupBy: async () => [] },
    $queryRaw: async () => [{ id: 'event-1' }],
    auditEvent: {
      findMany: async (args) => args.where.id?.in?.includes('event-1') ? [{
        driverId: 'driver-1', purchaseId: 'purchase-1', createdAt: new Date(), details: { paymentDate: today },
        purchase: {
          drafts: [{ payload: { products: [{ quantity: 2 }, { quantity: '5' }] } }],
          products: [{ quantity: 2 }, { quantity: 5 }],
        },
      }] : [],
    },
    stageDraft: { findMany: async () => [] },
    driverInstallment: { findMany: async () => [], aggregate: async () => ({ _sum: { amount: 0n }, _count: { _all: 0 } }) },
    supplierSettlementRecord: { findMany: async () => [] },
    driverProduct: { findMany: async () => [] },
  });

  const result = await dashboard.summary('30d', 'daily', actor('finance', 'LEGAL_FINANCE'));
  assert.equal(result.totals.salesCount, 7);
  assert.equal(result.series.reduce((sum, day) => sum + day.salesCount, 0), 7);
});

test('dashboard received total uses the entered amount of a paid installment', async () => {
  const today = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Tehran', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());
  const dashboard = new DashboardService({
    driver: { count: async () => 0 },
    driverPurchase: { groupBy: async () => [] },
    $queryRaw: async () => [],
    auditEvent: { findMany: async () => [] },
    stageDraft: { findMany: async () => [] },
    driverInstallment: {
      findMany: async (args) => args.where.paidAt?.gte ? [{ amount: 910n, paidAt: new Date(`${today}T08:00:00.000Z`) }] : [],
      aggregate: async () => ({ _sum: { amount: 0n }, _count: { _all: 0 } }),
    },
    supplierSettlementRecord: { findMany: async () => [] },
    driverProduct: { findMany: async () => [] },
  });

  const result = await dashboard.summary('30d', 'daily', actor('finance', 'LEGAL_FINANCE'));
  assert.equal(result.totals.receivedAmount, '910');
  assert.equal(result.series.find((row) => row.key === today).receivedAmount, '910');
});

test('dashboard uses corrected proforma price and initial payment snapshots', async () => {
  const today = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Tehran', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());
  const dashboard = new DashboardService({
    driver: { count: async () => 1 },
    driverPurchase: { groupBy: async () => [] },
    $queryRaw: async () => [{ id: 'event-1' }],
    auditEvent: {
      findMany: async (args) => args.where.id?.in?.includes('event-1') ? [{
        driverId: 'driver-1', purchaseId: 'purchase-1', createdAt: new Date(), details: { paymentDate: today, initialPaymentAmount: '50000', saleAmount: '200000', soldPairs: 1 },
        purchase: { drafts: [{ payload: { paymentAmount: '50000', paymentDate: today } }], products: [{ quantity: 1, saleUnitPrice: 200000n }] },
      }] : args.where.eventType === 'FINANCIAL_PRODUCT_CORRECTED' ? [{
        driverId: 'driver-1', purchaseId: 'purchase-1', details: { saleAmount: '500000', soldPairs: 2, initialPaymentAmount: '125000', paymentDate: today },
      }] : [],
    },
    stageDraft: { findMany: async () => [] },
    driverInstallment: {
      findMany: async () => [],
      aggregate: async () => ({ _sum: { amount: 0n }, _count: { _all: 0 } }),
    },
    supplierSettlementRecord: { findMany: async () => [] },
    driverProduct: { findMany: async () => [] },
  });

  const result = await dashboard.summary('30d', 'daily', actor('finance', 'LEGAL_FINANCE'));
  assert.equal(result.totals.salesCount, 2);
  assert.equal(result.totals.salesAmount, '500000');
  assert.equal(result.totals.receivedAmount, '125000');
});

test('driver search normalizes Arabic and Persian letters and digits before querying', async () => {
  let searchQuery;
  let listQuery;
  const service = new DriversService({
    $queryRaw: async (query) => { searchQuery = query; return [{ id: 'driver-1' }]; },
    driver: { findMany: async (query) => { listQuery = query; return [{ id: 'driver-1', purchases: [{ id: 'purchase-1', sequence: 1, currentStage: 'NEED_DECLARED', stageStatus: 'IN_PROGRESS', drafts: [], products: [] }] }]; } },
  });

  await service.list({ search: '\u0646\u064a\u0627\u0632\u064a \u0643\u0648\u062f \u0661\u0662' });

  assert.ok(searchQuery.values.includes('\u0646\u06cc\u0627\u0632\u06cc \u06a9\u0648\u062f 12'));
  assert.deepEqual(listQuery.where.id, { in: ['driver-1'] });
});

test('historical delivery cases with confirmed payment appear in installments without a legacy audit event', async () => {
  let query;
  const service = new DriversService({
    driverPurchase: { findMany: async (args) => { query = args; return [{ id: 'purchase-1', sequence: 1, currentStage: 'DELIVERY_FINAL_DOCS', driver: { id: 'legacy-driver', fullName: 'Legacy Driver' }, drafts: [{ payload: { products: [{ title: 'Tire', quantity: 1, saleUnitPrice: '5001' }], paymentAmount: '2000', paymentDate: '2026-09-23', paymentReceivedConfirmed: true } }], products: [{ id: 'product-1', title: 'Tire', quantity: 1, saleUnitPrice: 5001n }], installments: [], auditEvents: [] }]; } },
    auditEvent: { findMany: async () => [] },
  });

  const rows = await service.listInstallments(actor('finance', 'LEGAL_FINANCE'));
  assert.ok(query.where.OR.some((condition) => condition.currentStage?.in.includes('DELIVERY_FINAL_DOCS')));
  assert.equal(rows.length, 1);
  assert.equal(rows[0].needsPlan, true);
  assert.equal(rows[0].initialPaymentAmount, '2000');
});

test('supplier settlement driver picker finds dossiers by purchase stage', async () => {
  let query;
  const service = new SupplierSettlementsService({
    driver: { findMany: async (args) => { query = args; return [{ id: 'driver-1', fullName: 'Test Driver', mobile: '0912', purchases: [{ id: 'purchase-1', sequence: 1 }] }]; } },
  });
  assert.deepEqual(await service.eligibleDrivers(), [{ id: 'driver-1', fullName: 'Test Driver', mobile: '0912', eligiblePurchaseId: 'purchase-1', eligiblePurchaseSequence: 1 }]);
  assert.deepEqual(query.where, { archivedAt: null, purchases: { some: { deletedAt: null, currentStage: { in: ['COMPLETED', 'DELIVERY_FINAL_DOCS'] } } } });
  assert.deepEqual(query.select.purchases.where.currentStage.in, ['COMPLETED', 'DELIVERY_FINAL_DOCS']);
});

test('purchase deletion is limited to early stages and leaves a reasoned dossier audit event', async () => {
  let updateArgs;
  let auditData;
  let lockQuery;
  const tx = {
    $queryRaw: async (query) => { lockQuery = query; return [{ id: 'purchase-1' }]; },
    driverPurchase: {
      findFirst: async () => ({ id: 'purchase-1', sequence: 2, currentStage: 'PROFORMA_PAYMENT_RESERVATION' }),
      updateMany: async (args) => { updateArgs = args; return { count: 1 }; },
    },
    auditEvent: { create: async ({ data }) => { auditData = data; } },
  };
  const service = new DriversService({ $transaction: async (callback) => callback(tx) });

  assert.deepEqual(
    await service.deletePurchase('driver-1', 'purchase-1', { reason: '  ثبت اشتباه  ' }, actor('sales', 'SALES_OPERATIONS')),
    { success: true },
  );
  assert.ok(lockQuery);
  assert.equal(updateArgs.where.deletedAt, null);
  assert.equal(updateArgs.data.deletedAt instanceof Date, true);
  assert.deepEqual(auditData.details, { purchaseSequence: 2, lastStage: 'PROFORMA_PAYMENT_RESERVATION', reason: 'ثبت اشتباه' });
  assert.equal(auditData.eventType, 'PURCHASE_DELETED');

  const lateStageService = new DriversService({
    $transaction: async (callback) => callback({
      $queryRaw: async () => [],
      driverPurchase: { findFirst: async () => ({ id: 'purchase-1', sequence: 2, currentStage: 'CONTRACT_CHEQUE' }) },
    }),
  });
  await assert.rejects(
    lateStageService.deletePurchase('driver-1', 'purchase-1', { reason: 'ثبت اشتباه' }, actor('sales', 'SALES_OPERATIONS')),
    ConflictException,
  );
});

test('supplier settlement list reports remaining debt across all pages using saved and legacy payable data', async () => {
  const balanceRows = [
    { quantity: 1, supplyUnitCost: null, supplierPayable: { payableTotal: 1000n }, supplierSettlements: [{ amount: 200n, payableTotalSnapshot: null }] },
    { quantity: 1, supplyUnitCost: null, supplierPayable: null, supplierSettlements: [{ amount: 600n, payableTotalSnapshot: 500n }] },
    { quantity: 2, supplyUnitCost: 100n, supplierPayable: null, supplierSettlements: [] },
    { quantity: 1, supplyUnitCost: null, supplierPayable: null, supplierSettlements: [] },
  ];
  const service = new SupplierSettlementsService({
    $queryRaw: async () => [],
    driverProduct: {
      findMany: async (args) => args.select ? balanceRows : [],
      count: async () => 4,
    },
  });

  const result = await service.list(1, 10);
  assert.equal(result.remainingDebtTotal, '1000');
});

test('a driver can have concurrent purchases in separate workflow stages and stage counts count each purchase', async () => {
  const purchases = [
    { id: 'purchase-proforma', driverId: 'driver-1', sequence: 1, currentStage: 'PROFORMA_PAYMENT_RESERVATION', stageStatus: 'IN_PROGRESS' },
    { id: 'purchase-delivery', driverId: 'driver-1', sequence: 2, currentStage: 'DELIVERY_FINAL_DOCS', stageStatus: 'IN_PROGRESS' },
  ];
  const service = new DriversService({
    driver: { findMany: async () => [{ id: 'driver-1', fullName: 'Test Driver', purchases }] },
    driverPurchase: {
      groupBy: async () => [{ currentStage: 'PROFORMA_PAYMENT_RESERVATION', _count: { _all: 1 } }, { currentStage: 'DELIVERY_FINAL_DOCS', _count: { _all: 1 } }],
      findMany: async ({ where }) => purchases.filter((purchase) => purchase.currentStage === where.currentStage).map((purchase) => ({ ...purchase, driver: { id: 'driver-1', fullName: 'Test Driver' }, products: [], drafts: [] })),
    },
    $queryRaw: async () => [],
  });
  const counts = await service.stageCounts();
  assert.equal(counts.PROFORMA_PAYMENT_RESERVATION, 1);
  assert.equal(counts.DELIVERY_FINAL_DOCS, 1);
  const proformaFlow = await service.list({ view: 'flow', stage: 'PROFORMA_PAYMENT_RESERVATION' });
  const deliveryFlow = await service.list({ view: 'flow', stage: 'DELIVERY_FINAL_DOCS' });
  assert.equal(proformaFlow.length, 1);
  assert.equal(deliveryFlow.length, 1);
  assert.notEqual(proformaFlow[0].purchaseId, deliveryFlow[0].purchaseId);
});

test('workflow validation accepts Persian numbers and rejects invalid amounts and dates', () => {
  assert.equal(positiveMoney(String.fromCharCode(0x06f1,0x066c,0x06f2,0x06f5,0x06f0,0x066c,0x06f0,0x06f0,0x06f0), 'amount'), 1250000);
  assert.equal(positiveMoney(String.fromCharCode(0x0661,0x0662,0x0663), 'amount'), 123);
  assert.throws(() => positiveMoney('0', 'amount'), BadRequestException);
  assert.throws(() => positiveMoney('12.5', 'amount'), BadRequestException);
  assert.equal(nonNegativeInteger(String.fromCharCode(0x06f1,0x066c,0x06f2,0x06f5,0x06f0), 'count'), 1250);
  assert.throws(() => nonNegativeInteger('1e3', 'count'), BadRequestException);
  assert.equal(dateOnly('2026-11-08', 'date').toISOString(), '2026-11-08T12:00:00.000Z');
  assert.throws(() => dateOnly('2026-02-30', 'date'), BadRequestException);
  assert.equal(nonEmptyText('  ok  ', 'text'), 'ok');
  assert.throws(() => nonEmptyText('  ', 'text'), BadRequestException);
});

test('zero is a valid non-negative count in every supported digit set', () => {
  assert.equal(nonNegativeInteger(0, 'count'), 0);
  assert.equal(nonNegativeInteger('0', 'count'), 0);
  assert.equal(nonNegativeInteger(String.fromCharCode(0x06f0), 'count'), 0);
  assert.equal(nonNegativeInteger(String.fromCharCode(0x0660), 'count'), 0);
});

test('credit review accepts zero trips and transport payments and submits them for approval', async () => {
  let driver = { id: 'driver-1', currentStage: 'CREDIT_REVIEW', stageStatus: 'IN_PROGRESS', archivedAt: null };
  let submittedPayload;
  const tx = {
    driverPurchase: {
      updateMany: async ({ data }) => { driver = { ...driver, ...data }; return { count: 1 }; },
      findUniqueOrThrow: async () => driver,
    },
    stageDraft: { upsert: async ({ create }) => { submittedPayload = create.payload; } },
    auditEvent: { create: async () => undefined },
  };
  const prisma = {
    driver: { findUnique: async () => driver },
    driverPurchase: { findFirst: async () => ({ id: "purchase-1", driverId: "driver-1", sequence: 1, currentStage: driver.currentStage || "NEED_DECLARED", stageStatus: driver.stageStatus || "IN_PROGRESS" }) },
    stageDraft: { findUnique: async () => null },
    $transaction: async (callback) => callback(tx),
  };
  const result = await new DriversService(prisma).action('driver-1', {
    action: 'SUBMIT_CREDIT',
    payload: {
      sababarTrips: String.fromCharCode(0x06f0), transportPayments: '0', lastWaybillDate: '2026-11-10',
      bankRank: 'A', suggestedLimit: '0',
    },
  }, actor('sales', 'SALES_OPERATIONS'));

  assert.equal(result.stageStatus, 'AWAITING_CREDIT_APPROVAL');
  assert.equal(submittedPayload.sababarTrips, String.fromCharCode(0x06f0));
  assert.equal(submittedPayload.transportPayments, '0');
  assert.equal(submittedPayload.suggestedLimit, '0');
});

test('finance confirmation creates three monthly installments from the remaining sale amount', async () => {
  let driver = { id: 'driver-1', currentStage: 'PROFORMA_PAYMENT_RESERVATION', stageStatus: 'AWAITING_PAYMENT_CONFIRMATION', archivedAt: null };
  let createdInstallments;
  const auditEvents = [];
  const draft = { payload: { paymentAmount: '2000', paymentDate: '2026-09-23', paymentReceivedConfirmed: false } };
  let savedDraftPayload;
  const tx = {
    driverPurchase: {
      updateMany: async ({ data }) => { driver = { ...driver, ...data }; return { count: 1 }; },
      findUniqueOrThrow: async () => driver,
    },
    stageDraft: { upsert: async ({ update }) => { savedDraftPayload = update.payload; } },
    driverProduct: { count: async () => 0, findMany: async () => [{ quantity: 1, saleUnitPrice: 5001n }] },
    driverInstallment: { createMany: async ({ data }) => { createdInstallments = data; return { count: data.length }; } },
    auditEvent: { create: async ({ data }) => auditEvents.push(data) },
  };
  const prisma = {
    driver: { findUnique: async () => driver },
    driverPurchase: { findFirst: async () => ({ id: "purchase-1", driverId: "driver-1", sequence: 1, currentStage: driver.currentStage || "NEED_DECLARED", stageStatus: driver.stageStatus || "IN_PROGRESS" }) },
    stageDraft: { findUnique: async () => draft },
    $transaction: async (callback) => callback(tx),
  };
  await new DriversService(prisma).action('driver-1', {
    action: 'CONFIRM_INITIAL_PAYMENT', payload: { paymentReceivedConfirmed: true },
  }, actor('finance', 'LEGAL_FINANCE'));

  assert.equal(savedDraftPayload.paymentReceivedConfirmed, true);
  assert.equal(driver.stageStatus, 'PAYMENT_CONFIRMED_AWAITING_RESERVATION');
  assert.equal(createdInstallments.length, 3);
  assert.deepEqual(createdInstallments.map(({ number, amount, dueAt }) => ({ number, amount, dueAt: dueAt.toISOString().slice(0, 10) })), [
    { number: 1, amount: 1000n, dueAt: '2026-10-23' },
    { number: 2, amount: 1000n, dueAt: '2026-11-22' },
    { number: 3, amount: 1001n, dueAt: '2026-12-22' },
  ]);
  const jalaliDate = (date) => new Intl.DateTimeFormat('en-u-ca-persian-nu-latn', { year: 'numeric', month: '2-digit', day: '2-digit', timeZone: 'UTC' }).format(date);
  assert.deepEqual(createdInstallments.map(({ dueAt }) => jalaliDate(dueAt)), ['08/01/1405 AP', '09/01/1405 AP', '10/01/1405 AP']);
  assert.ok(auditEvents.some((event) => event.eventType === 'INSTALLMENT_PLAN_CREATED'));
});

test('installment plan repair fills missing rows and stays idempotent', async () => {
  const existingRows = [{ id: 'installment-existing', number: 1, amount: 1000n, paidAt: null }];
  let createArgs;
  const auditEvents = [];
  const tx = {
    driverPurchase: { findFirst: async () => ({ id: 'purchase-1' }) },
    driverInstallment: {
      findMany: async () => existingRows,
      count: async () => existingRows.length,
      createMany: async (args) => { createArgs = args; existingRows.push(...args.data); return { count: args.data.length }; },
    },
    stageDraft: { findUnique: async () => ({ payload: { paymentAmount: '2000', paymentDate: '2026-09-23', paymentReceivedConfirmed: true } }) },
    auditEvent: {
      findFirst: async () => ({ id: 'confirmation-event' }),
      create: async ({ data }) => auditEvents.push(data),
    },
    driverProduct: { findMany: async () => [{ quantity: 1, saleUnitPrice: 5001n }] },
  };
  const service = new DriversService({
    driver: { findUnique: async () => ({ id: 'driver-1', archivedAt: null }) },
    driverPurchase: { findFirst: async () => ({ id: 'purchase-1', driverId: 'driver-1', sequence: 1, currentStage: 'DELIVERY_FINAL_DOCS', stageStatus: 'IN_PROGRESS' }) },
    $transaction: async (callback) => callback(tx),
  });

  const result = await service.createInstallmentPlan('driver-1', actor('finance', 'LEGAL_FINANCE'));
  assert.deepEqual(result, { created: true, count: 3, totalAmount: '3001' });
  assert.equal(createArgs.skipDuplicates, true);
  assert.equal(createArgs.data.length, 2);
  assert.deepEqual(createArgs.data.map(({ number, amount }) => ({ number, amount })), [{ number: 2, amount: 1000n }, { number: 3, amount: 1001n }]);
  assert.equal(auditEvents.length, 1);

  const secondResult = await service.createInstallmentPlan('driver-1', actor('finance', 'LEGAL_FINANCE'));
  assert.deepEqual(secondResult, { created: false, count: 3 });
  assert.equal(auditEvents.length, 1);
});

test('submitting the proforma requires a stored proforma for the current stage', async () => {
  let documentQuery;
  const service = new DriversService({
    driver: { findUnique: async () => ({ id: 'driver-1', currentStage: 'PROFORMA_PAYMENT_RESERVATION', stageStatus: 'IN_PROGRESS', archivedAt: null }) },
driverPurchase: { findFirst: async () => ({ id: 'purchase-1', driverId: 'driver-1', currentStage: 'PROFORMA_PAYMENT_RESERVATION', stageStatus: 'IN_PROGRESS' }) },
    stageDraft: { findUnique: async () => ({ payload: { invoiceDate: '2026-11-11' } }) },
    driverDocument: { count: async ({ where }) => { documentQuery = where; return 0; } },
  });
  await assert.rejects(service.action('driver-1', {
    action: 'SUBMIT_PROFORMA', payload: { invoiceDate: '2026-11-11' },
  }, actor('sales', 'SALES_OPERATIONS')), UnprocessableEntityException);
  assert.equal(documentQuery.category, 'PROFORMA');
  assert.deepEqual(documentQuery.OR, [{ stage: 'PROFORMA_PAYMENT_RESERVATION' }, { stage: null }]);
});

test('role policy permits the assigned role and super admin, and denies unrelated roles', () => {
  requireRole(actor('sales', 'SALES_OPERATIONS'), 'SALES_OPERATIONS');
  requireRole(actor('admin', 'SUPER_ADMIN'), 'LEGAL_FINANCE');
  assert.equal(hasRole(actor('credit', 'CREDIT_APPROVER'), 'CREDIT_APPROVER'), true);
  assert.throws(() => requireRole(actor('sales', 'SALES_OPERATIONS'), 'CREDIT_APPROVER'), ForbiddenException);
});

test('driver draft saves merge partial data and audit only changed field names', async () => {
  const storedDraft = { id: 'draft-1', payload: { smartFleetNumber: 'SF-1', ownerVerified: false }, version: 2 };
  let updateArgs;
  const audit = [];
  const tx = {
    stageDraft: {
      findUnique: async () => storedDraft,
      updateMany: async (args) => { updateArgs = args; return { count: 1 }; },
      findUniqueOrThrow: async () => ({ ...storedDraft, ...updateArgs.data, version: 3 }),
    },
    auditEvent: { create: async (args) => audit.push(args) },
  };
  const prisma = {
    driver: { findUnique: async () => ({ id: 'driver-1', archivedAt: null, currentStage: 'APP_VERIFICATION', purchases: [{ id: 'purchase-1', currentStage: 'APP_VERIFICATION' }] }) },
    driverPurchase: { findFirst: async () => ({ id: 'purchase-1', driverId: 'driver-1', currentStage: 'APP_VERIFICATION', stageStatus: 'IN_PROGRESS' }) },
    $transaction: async (callback) => callback(tx),
  };
  const service = new DriversService(prisma);

  const result = await service.saveDraft('driver-1', {
    stage: 'APP_VERIFICATION', payload: { ownerVerified: true },
  }, actor('sales', 'SALES_OPERATIONS'));

  assert.deepEqual(updateArgs.data.payload, { smartFleetNumber: 'SF-1', ownerVerified: true });
  assert.deepEqual(audit[0].data.details.changedKeys, ['ownerVerified']);
  assert.equal(audit[0].data.actorId, 'sales');
  assert.equal(result.version, 3);
});

test('previous-stage corrections preserve the current stage and write a correction audit event', async () => {
  const driver = { id: 'driver-1', archivedAt: null, currentStage: 'CREDIT_REVIEW', stageStatus: 'IN_PROGRESS' };
  const storedDraft = { id: 'draft-1', payload: { smartFleetNumber: 'SF-1', ownerVerified: false }, version: 2 };
  let updateArgs;
  const audit = [];
  const tx = {
    stageDraft: {
      findUnique: async () => storedDraft,
      updateMany: async (args) => { updateArgs = args; return { count: 1 }; },
      findUniqueOrThrow: async () => ({ ...storedDraft, ...updateArgs.data, version: 3 }),
    },
    auditEvent: { create: async (args) => audit.push(args) },
  };
  const prisma = { driver: { findUnique: async () => driver },
    driverPurchase: { findFirst: async () => ({ id: "purchase-1", driverId: "driver-1", sequence: 1, currentStage: driver.currentStage || "NEED_DECLARED", stageStatus: driver.stageStatus || "IN_PROGRESS" }) }, $transaction: async (callback) => callback(tx) };
  const result = await new DriversService(prisma).saveDraft('driver-1', {
    stage: 'APP_VERIFICATION', payload: { ownerVerified: true },
  }, actor('sales', 'SALES_OPERATIONS'));

  assert.deepEqual(updateArgs.data.payload, { smartFleetNumber: 'SF-1', ownerVerified: true });
  assert.equal(result.version, 3);
  assert.equal(driver.currentStage, 'CREDIT_REVIEW');
  assert.equal(driver.stageStatus, 'IN_PROGRESS');
  assert.equal(audit[0].data.eventType, 'STAGE_DRAFT_CORRECTED');
  assert.deepEqual(audit[0].data.details, {
    stage: 'APP_VERIFICATION', changedKeys: ['ownerVerified'], version: 3, currentStage: 'CREDIT_REVIEW',
  });
  assert.equal(JSON.stringify(audit[0].data.details).includes('SF-1'), false);
});

test('previous-stage correction requires a saved draft and remains available on completed dossiers', async () => {
  const tx = { stageDraft: { findUnique: async () => null }, auditEvent: { create: async () => undefined } };
  const active = new DriversService({
    driver: { findUnique: async () => ({ id: 'driver-1', archivedAt: null, currentStage: 'CREDIT_REVIEW', purchases: [{ id: 'purchase-1', currentStage: 'CREDIT_REVIEW' }] }) },
    driverPurchase: { findFirst: async () => ({ id: 'purchase-1', driverId: 'driver-1', currentStage: 'CREDIT_REVIEW', stageStatus: 'IN_PROGRESS' }) },
    $transaction: async (callback) => callback(tx),
  });
  await assert.rejects(active.saveDraft('driver-1', {
    stage: 'APP_VERIFICATION', payload: { ownerVerified: true },
  }, actor('sales', 'SALES_OPERATIONS')), ConflictException);

  const completedDraft = { id: 'draft-completed', payload: { goodsDelivered: false }, version: 1 };
  let completedUpdate;
  let completedAudit;
  const completed = new DriversService({
    driver: { findUnique: async () => ({ id: 'driver-1', archivedAt: null, currentStage: 'COMPLETED', purchases: [{ id: 'purchase-1', currentStage: 'COMPLETED' }] }) },
    driverPurchase: { findFirst: async () => ({ id: 'purchase-1', driverId: 'driver-1', currentStage: 'COMPLETED', stageStatus: 'COMPLETED' }) },
    $transaction: async (callback) => callback({
      stageDraft: {
        findUnique: async () => completedDraft,
        updateMany: async (args) => { completedUpdate = args; return { count: 1 }; },
        findUniqueOrThrow: async () => ({ ...completedDraft, ...completedUpdate.data, version: 2 }),
      },
      auditEvent: { create: async ({ data }) => { completedAudit = data; } },
    }),
  });
  const corrected = await completed.saveDraft('driver-1', {
    stage: 'DELIVERY_FINAL_DOCS', payload: { goodsDelivered: true },
  }, actor('sales', 'SALES_OPERATIONS'));
  assert.equal(corrected.payload.goodsDelivered, true);
  assert.equal(completedAudit.eventType, 'STAGE_DRAFT_CORRECTED');
  assert.equal(completedAudit.details.currentStage, 'COMPLETED');
});

test('editing a confirmed proforma updates finance snapshot and redistributes unpaid installments and dates', async () => {
  const driver = { id: 'driver-1', archivedAt: null, currentStage: 'COMPLETED' };
  const storedDraft = {
    id: 'proforma-draft',
    version: 3,
    payload: {
      products: [{ title: 'Tire', quantity: 2, saleUnitPrice: '264000000', supplyUnitCost: '200000000' }],
      paymentAmount: '66000000', paymentDate: '2026-10-14', paymentReceivedConfirmed: true,
    },
  };
  let replacementRows;
  let deletedRows;
  const audits = [];
  const originalDueDate = new Date('2026-11-14T12:00:00.000Z');
  const tx = {
    stageDraft: {
      findUnique: async () => storedDraft,
      updateMany: async () => ({ count: 1 }),
      findUniqueOrThrow: async () => ({ ...storedDraft, version: 4 }),
    },
    driverInstallment: {
      findMany: async () => [
        { id: 'paid', number: 1, amount: 154000000n, paidAt: new Date('2026-11-14T12:00:00.000Z'), dueAt: originalDueDate, paidById: 'finance' },
        { id: 'unpaid-2', number: 2, amount: 154000000n, paidAt: null, dueAt: new Date('2026-12-14T12:00:00.000Z'), paidById: null },
        { id: 'unpaid-3', number: 3, amount: 154000000n, paidAt: null, dueAt: new Date('2027-01-14T12:00:00.000Z'), paidById: null },
      ],
      deleteMany: async (args) => { deletedRows = args; return { count: 2 }; },
      createMany: async ({ data }) => { replacementRows = data; return { count: data.length }; },
    },
    driverProduct: { findMany: async () => [{ quantity: 2, saleUnitPrice: 264000000n }] },
    driver: { update: async () => undefined },
    auditEvent: { create: async ({ data }) => audits.push(data) },
  };
  const service = new DriversService({
    driver: { findUnique: async () => driver },
    driverPurchase: { findFirst: async () => ({ id: "purchase-1", driverId: "driver-1", sequence: 1, currentStage: driver.currentStage || "NEED_DECLARED", stageStatus: driver.stageStatus || "IN_PROGRESS" }) },
    $transaction: async (callback) => callback(tx),
  });

  await service.saveDraft('driver-1', {
    stage: 'PROFORMA_PAYMENT_RESERVATION', payload: { paymentAmount: '132000000', paymentDate: '2026-11-14' },
  }, actor('finance', 'LEGAL_FINANCE'));

  assert.deepEqual(deletedRows, { where: { purchaseId: 'purchase-1', paidAt: null } });
  assert.deepEqual(replacementRows.map(({ amount }) => amount), [121000000n, 121000000n]);
  assert.deepEqual(replacementRows.map(({ number }) => number), [2, 3]);
  assert.notEqual(replacementRows[0].dueAt.toISOString(), originalDueDate.toISOString());
  assert.ok(replacementRows.every(({ dueAt }) => dueAt instanceof Date));
  const correction = audits.find((event) => event.eventType === 'FINANCIAL_PRODUCT_CORRECTED');
  assert.deepEqual(correction.details, {
    saleAmount: '528000000', soldPairs: 2, initialPaymentAmount: '132000000', paymentDate: '2026-11-14',
  });
  assert.ok(audits.some((event) => event.eventType === 'INSTALLMENT_PLAN_RECALCULATED'
    && event.details.previousTotal === '462000000'
    && event.details.newTotal === '396000000'));
});

test('historical proforma correction preserves an existing zero supplier cost', async () => {
  const storedDraft = {
    id: 'proforma-draft', version: 1,
    payload: { products: [{ title: 'Tire', quantity: '1', saleUnitPrice: '265320000', supplyUnitCost: '0' }] },
  };
  let productUpdate;
  let savedDraft;
  const tx = {
    stageDraft: {
      findUnique: async () => storedDraft,
      updateMany: async ({ data }) => { savedDraft = data; return { count: 1 }; },
      findUniqueOrThrow: async () => ({ ...storedDraft, ...savedDraft, version: 2 }),
    },
    driverInstallment: { findMany: async () => [] },
    driverProduct: {
      findMany: async ({ include }) => include
        ? [{ id: 'product-1', title: 'Tire', quantity: 1, saleUnitPrice: 265320000n, supplyUnitCost: 0n, supplierSettlements: [] }]
        : [{ title: 'Tire', quantity: 1, saleUnitPrice: 265320000n, supplyUnitCost: 0n }],
      update: async ({ data }) => { productUpdate = data; },
    },
    auditEvent: { create: async () => undefined },
  };
  const service = new DriversService({
    driver: { findUnique: async () => ({ id: 'driver-1', archivedAt: null }) },
    driverPurchase: { findFirst: async () => ({ id: 'purchase-1', driverId: 'driver-1', sequence: 2, currentStage: 'COMPLETED' }) },
    $transaction: async (callback) => callback(tx),
  });

  await service.saveDraft('driver-1', {
    stage: 'PROFORMA_PAYMENT_RESERVATION',
    payload: { products: [{ title: 'Tire', quantity: '1', saleUnitPrice: '275000000', supplyUnitCost: '0' }] },
  }, actor('admin', 'SUPER_ADMIN'));

  assert.equal(productUpdate.saleUnitPrice, 275000000n);
  assert.equal(productUpdate.supplyUnitCost, 0n);
});

test('driver draft rejects unknown fields before opening a transaction', async () => {
  let transactionOpened = false;
  const service = new DriversService({
    driver: { findUnique: async () => ({ id: 'driver-1', archivedAt: null, currentStage: 'NEED_DECLARED', purchases: [{ id: 'purchase-1', currentStage: 'NEED_DECLARED' }] }) },
    driverPurchase: { findFirst: async () => ({ id: 'purchase-1', driverId: 'driver-1', currentStage: 'NEED_DECLARED', stageStatus: 'IN_PROGRESS' }) },
    $transaction: async () => { transactionOpened = true; },
  });
  await assert.rejects(
    service.saveDraft('driver-1', { stage: 'NEED_DECLARED', payload: { adminOverride: true } }, actor('sales', 'SALES_OPERATIONS')),
    BadRequestException,
  );
  assert.equal(transactionOpened, false);
});

test('workflow action advances with a compare-and-set update and writes an audit event', async () => {
  let driver = { id: 'driver-1', currentStage: 'NEED_DECLARED', stageStatus: 'IN_PROGRESS', archivedAt: null };
  let upsertedDraft;
  let auditEvent;
  const tx = {
    driverPurchase: {
      updateMany: async ({ data }) => { driver = { ...driver, ...data }; return { count: 1 }; },
      findUniqueOrThrow: async () => driver,
    },
    stageDraft: { upsert: async (args) => { upsertedDraft = args.create; } },
    auditEvent: { create: async (args) => { auditEvent = args.data; } },
  };
  const prisma = {
    driver: { findUnique: async () => driver },
    driverPurchase: { findFirst: async () => ({ id: "purchase-1", driverId: "driver-1", sequence: 1, currentStage: driver.currentStage || "NEED_DECLARED", stageStatus: driver.stageStatus || "IN_PROGRESS" }) },
    stageDraft: { findUnique: async () => null },
    $transaction: async (callback) => callback(tx),
  };
  const result = await new DriversService(prisma).action(
    'driver-1', { action: 'SUBMIT_NEED', note: 'move forward' }, actor('sales', 'SALES_OPERATIONS'),
  );

  assert.equal(result.currentStage, 'APP_VERIFICATION');
  assert.equal(upsertedDraft.stage, 'NEED_DECLARED');
  assert.equal(auditEvent.eventType, 'WORKFLOW_SUBMIT_NEED');
  assert.equal(auditEvent.details.toStage, 'APP_VERIFICATION');
});

test('audit query paginates newest events and combines category with text search', async () => {
  let args;
  let countArgs;
  const service = new AuditQueryService({ auditEvent: {
    findMany: async (query) => { args = query; return [{ id: 'event-1' }]; },
    count: async (query) => { countArgs = query; return 201; },
  } });
  const result = await service.list({ page: 3, pageSize: 1000, q: '  ali  ', category: 'workflow' });
  assert.equal(args.skip, 200);
  assert.equal(args.take, 100);
  assert.deepEqual(args.orderBy, [{ createdAt: 'desc' }, { id: 'desc' }]);
  assert.deepEqual(args.include.actor.select, { id: true, name: true, username: true });
  assert.equal(args.where.eventType.startsWith, 'WORKFLOW_');
  assert.equal(args.where.AND[0].OR[0].eventType.contains, 'ali');
  assert.deepEqual(countArgs.where, args.where);
  assert.deepEqual(result, { items: [{ id: 'event-1' }], total: 201, page: 3, pageSize: 100, totalPages: 3 });
});

test('last active super admin cannot be disabled', async () => {
  let userUpdated = false;
  const tx = {
    user: {
      findUnique: async () => ({ id: 'admin-1', isActive: true, roles: ['SUPER_ADMIN'] }),
      count: async () => 0,
      update: async () => { userUpdated = true; },
    },
  };
  const service = new UsersService({ $transaction: async (callback) => callback(tx) });
  await assert.rejects(service.update('admin-1', { isActive: false }, actor('admin-1', 'SUPER_ADMIN')), (error) => error.getStatus() === 422);
  assert.equal(userUpdated, false);
});

test('password reset revokes existing sessions and records an audit event', async () => {
  let sessionsRevoked = false;
  let auditEvent;
  const tx = {
    user: { update: async () => ({}) },
    session: { deleteMany: async () => { sessionsRevoked = true; } },
    auditEvent: { create: async ({ data }) => { auditEvent = data; } },
  };
  const prisma = {
    user: { findUnique: async () => ({ id: 'user-1' }) },
    $transaction: async (callback) => callback(tx),
  };
  await new UsersService(prisma).resetPassword('user-1', { password: 'Local-test-password-9!' }, actor('admin', 'SUPER_ADMIN'));
  assert.equal(sessionsRevoked, true);
  assert.equal(auditEvent.eventType, 'USER_PASSWORD_RESET');
  assert.equal(auditEvent.actorId, 'admin');
});

test('store settlement persists the amount/date and records whether it is new', async () => {
  let settlementData;
  let auditEvent;
  const tx = {
    storeSettlement: { upsert: async ({ create }) => { settlementData = create; return { ...create, amount: BigInt(create.amount) }; } },
    auditEvent: { create: async ({ data }) => { auditEvent = data; } },
  };
  const prisma = {
    driver: { findUnique: async () => ({ id: 'driver-1', archivedAt: null }) },
    storeSettlement: { findUnique: async () => null },
    $transaction: async (callback) => callback(tx),
  };
  const result = await new DriversService(prisma).settleStore('driver-1', { amount: 76000000, settledAt: '2026-11-08' }, actor('finance', 'LEGAL_FINANCE'));
  assert.equal(settlementData.amount, 76000000n);
  assert.equal(settlementData.settledAt.toISOString(), '2026-11-08T12:00:00.000Z');
  assert.equal(result.amount, '76000000');
  assert.equal(auditEvent.eventType, 'STORE_SETTLEMENT_RECORDED');
});

test('only finance can record an installment payment, stored and audited as a date without time', async () => {
  let updateArgs;
  let auditEvent;
  const installment = { id: 'installment-1', driverId: 'driver-1', number: 1, amount: 1000n, paidAt: null };
  const prisma = {
    driver: { findUnique: async () => ({ id: 'driver-1', archivedAt: null }) },
    driverPurchase: { findFirst: async () => ({ id: 'purchase-1', driverId: 'driver-1', sequence: 1 }) },
    $transaction: async (callback) => callback({
      driverPurchase: { findFirst: async () => ({ id: 'purchase-1', driverId: 'driver-1' }) },
      driverInstallment: {
        findFirst: async () => installment,
        updateMany: async (args) => { updateArgs = args; return { count: 1 }; },
        findUniqueOrThrow: async () => ({ ...installment, paidAt: updateArgs.data.paidAt, paidById: updateArgs.data.paidById }),
      },
      auditEvent: { create: async ({ data }) => { auditEvent = data; } },
    }),
  };
  const service = new DriversService(prisma);
  const result = await service.recordInstallmentPayment('driver-1', 'installment-1', { paidAt: '2020-01-02' }, actor('finance', 'LEGAL_FINANCE'));
  assert.equal(updateArgs.data.paidAt.toISOString(), '2020-01-02T12:00:00.000Z');
  assert.equal(result.amount, '1000');
  assert.equal(auditEvent.eventType, 'INSTALLMENT_PAYMENT_RECORDED');
  assert.equal(auditEvent.details.paidAt, '2020-01-02T12:00:00.000Z');
  await assert.rejects(service.recordInstallmentPayment('driver-1', 'installment-1', { paidAt: '2020-01-02' }, actor('sales', 'SALES_OPERATIONS')), ForbiddenException);
  await assert.rejects(service.recordInstallmentPayment('driver-1', 'installment-1', { paidAt: '2999-01-02' }, actor('finance', 'LEGAL_FINANCE')), BadRequestException);
  await assert.rejects(service.recordInstallmentPayment('driver-1', 'installment-1', { paidAt: '2020-01-02T03:04:00.000Z' }, actor('finance', 'LEGAL_FINANCE')), BadRequestException);
});

test('correcting a paid installment leaves all other installment amounts and due dates unchanged', async () => {
  const paidAt = new Date('2020-01-02T12:00:00.000Z');
  const rows = [
    { id: 'installment-1', driverId: 'driver-1', number: 1, amount: 1000n, paidAt, dueAt: new Date('2020-01-02T12:00:00.000Z') },
    { id: 'installment-2', driverId: 'driver-1', number: 2, amount: 1000n, paidAt: null, dueAt: new Date('2020-02-02T12:00:00.000Z') },
    { id: 'installment-3', driverId: 'driver-1', number: 3, amount: 1000n, paidAt: null, dueAt: new Date('2020-03-02T12:00:00.000Z') },
  ];
  let auditEvent;
  const tx = {
    driverPurchase: { findFirst: async () => ({ id: 'purchase-1', driverId: 'driver-1' }) },
    driverInstallment: {
      findFirst: async () => ({ ...rows[0] }),
      updateMany: async ({ data }) => { Object.assign(rows[0], data); return { count: 1 }; },
      findUniqueOrThrow: async () => rows[0],
    },
    auditEvent: { create: async ({ data }) => { auditEvent = data; } },
  };
  const prisma = {
    driver: { findUnique: async () => ({ id: 'driver-1' }) },
    driverPurchase: { findFirst: async () => ({ id: 'purchase-1', driverId: 'driver-1', sequence: 1 }) },
    $transaction: async (callback, options) => { assert.equal(options.isolationLevel, 'Serializable'); return callback(tx); },
  };
  const result = await new DriversService(prisma).recordInstallmentPayment('driver-1', 'installment-1', { paidAt: '2020-01-02', amount: 1200 }, actor('finance', 'LEGAL_FINANCE'));
  assert.equal(result.amount, '1200');
  assert.deepEqual(rows.map((row) => row.amount), [1200n, 1000n, 1000n]);
  assert.equal(rows.reduce((sum, row) => sum + row.amount, 0n), 3200n);
  assert.equal(rows[1].dueAt.toISOString(), '2020-02-02T12:00:00.000Z');
  assert.equal(rows[2].dueAt.toISOString(), '2020-03-02T12:00:00.000Z');
  assert.equal(auditEvent.eventType, 'INSTALLMENT_PAYMENT_AMOUNT_UPDATED');
  assert.equal(auditEvent.details.previousAmount, '1000');
  assert.equal(auditEvent.details.amount, '1200');
});

test('recording a lower installment payment changes only that installment amount', async () => {
  const rows = [1, 2, 3].map((number) => ({
    id: `installment-${number}`, driverId: 'driver-1', purchaseId: 'purchase-1', number,
    amount: number === 3 ? 1001n : 1000n, paidAt: null, dueAt: new Date(`2020-0${number + 1}-02T12:00:00.000Z`),
  }));
  let auditEvent;
  const tx = {
    driverPurchase: { findFirst: async () => ({ id: 'purchase-1', driverId: 'driver-1' }) },
    driverInstallment: {
      findFirst: async () => ({ ...rows[0] }),
      updateMany: async ({ where, data }) => { Object.assign(rows.find((row) => row.id === where.id), data); return { count: 1 }; },
      findUniqueOrThrow: async ({ where }) => rows.find((row) => row.id === where.id),
    },
    auditEvent: { create: async ({ data }) => { auditEvent = data; } },
  };
  const prisma = {
    driver: { findUnique: async () => ({ id: 'driver-1' }) },
    driverPurchase: { findFirst: async () => ({ id: 'purchase-1', driverId: 'driver-1', sequence: 1 }) },
    $transaction: async (callback, options) => { assert.equal(options.isolationLevel, 'Serializable'); return callback(tx); },
  };
  const result = await new DriversService(prisma).recordInstallmentPayment('driver-1', 'installment-1', { paidAt: '2020-01-02', amount: 910 }, actor('finance', 'LEGAL_FINANCE'));
  assert.equal(result.amount, '910');
  assert.deepEqual(rows.map((row) => row.amount), [910n, 1000n, 1001n]);
  assert.equal(rows.reduce((sum, row) => sum + row.amount, 0n), 2911n);
  assert.equal(rows[1].dueAt.toISOString(), '2020-03-02T12:00:00.000Z');
  assert.equal(rows[2].dueAt.toISOString(), '2020-04-02T12:00:00.000Z');
  assert.equal(auditEvent.eventType, 'INSTALLMENT_PAYMENT_AMOUNT_UPDATED');
  assert.equal(auditEvent.details.previousAmount, '1000');
  assert.equal(auditEvent.details.amount, '910');
  assert.equal(Object.hasOwn(auditEvent.details, 'redistributedUnpaidCount'), false);
});

test('document upload rejects a forged PDF signature before writing to storage', async () => {
  let transactionOpened = false;
  const service = new DocumentsService({
    driver: { findUnique: async () => ({ id: 'driver-1', archivedAt: null, currentStage: 'NEED_DECLARED', purchases: [{ id: 'purchase-1', currentStage: 'NEED_DECLARED' }] }) },
    $transaction: async () => { transactionOpened = true; },
  });
  await assert.rejects(service.upload('driver-1', { category: 'PROFORMA' }, {
    originalname: 'invoice.pdf', mimetype: 'application/pdf', size: 12, buffer: Buffer.from('<html>fake</html>'),
  }, actor('sales', 'SALES_OPERATIONS')), UnprocessableEntityException);
  assert.equal(transactionOpened, false);
});

test('document upload restores UTF-8 Persian multipart filenames before saving metadata', async () => {
  const previousStorageDir = process.env.FILE_STORAGE_DIR;
  const storageDir = await mkdtemp(join(tmpdir(), 'bnpl-upload-'));
  process.env.FILE_STORAGE_DIR = storageDir;
  let createArgs;
  let existingDocument = null;
  const prisma = {
    driver: { findUnique: async () => ({ id: 'driver-1', archivedAt: null, currentStage: 'NEED_DECLARED', purchases: [{ id: 'purchase-1', currentStage: 'NEED_DECLARED' }] }) },
    driverDocument: { findFirst: async ({ where }) => { assert.equal(where.OR[0].stage, 'PROFORMA_PAYMENT_RESERVATION'); return existingDocument; } },
    $transaction: async (callback) => callback({
      driverDocument: { create: async (args) => { createArgs = args; existingDocument = { id: 'doc-1' }; return { id: 'doc-1', ...args.data }; } },
      auditEvent: { create: async () => undefined },
    }),
  };
  try {
    const expectedName = String.fromCodePoint(1605, 1583, 1585, 1705, 32, 1602, 1585, 1575, 1585, 1583, 1575, 1583) + '.pdf';
    const originalName = Buffer.from(expectedName, 'utf8').toString('latin1');
    const service = new DocumentsService(prisma);
    const fileBuffer = Buffer.from('%PDF-1.7');
    const file = {
      originalname: originalName, mimetype: 'application/pdf', size: fileBuffer.length, buffer: fileBuffer,
    };
    await service.upload('driver-1', { category: 'PROFORMA', stage: 'PROFORMA_PAYMENT_RESERVATION' }, file, actor('sales', 'SALES_OPERATIONS'));
    assert.equal(createArgs.data.originalName, expectedName);
    await assert.rejects(service.upload('driver-1', { category: 'PROFORMA', stage: 'PROFORMA_PAYMENT_RESERVATION' }, file, actor('sales', 'SALES_OPERATIONS')), ConflictException);
  } finally {
    if (previousStorageDir === undefined) delete process.env.FILE_STORAGE_DIR;
    else process.env.FILE_STORAGE_DIR = previousStorageDir;
    await rm(storageDir, { recursive: true, force: true });
  }
});

test('installment receipt upload is finance-only and binds the receipt to the scoped purchase installment', async () => {
  const previousStorageDir = process.env.FILE_STORAGE_DIR;
  const storageDir = await mkdtemp(join(tmpdir(), 'bnpl-receipt-'));
  process.env.FILE_STORAGE_DIR = storageDir;
  let createArgs;
  let auditEvent;
  const prisma = {
    driver: { findUnique: async () => ({ id: 'driver-1', archivedAt: null, currentStage: 'COMPLETED', purchases: [{ id: 'purchase-1', currentStage: 'COMPLETED' }] }) },
    driverInstallment: { findFirst: async ({ where }) => where.id === 'installment-1' && where.purchaseId === 'purchase-1' ? { id: 'installment-1' } : null },
    $transaction: async (callback) => callback({
      driverDocument: { create: async ({ data }) => { createArgs = { data }; return { id: 'receipt-1', ...data }; } },
      auditEvent: { create: async ({ data }) => { auditEvent = data; } },
    }),
  };
  const image = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  const file = { originalname: 'receipt.png', mimetype: 'image/png', size: image.length, buffer: image };
  try {
    const service = new DocumentsService(prisma);
    await assert.rejects(service.upload('driver-1', { category: 'INSTALLMENT_RECEIPT', installmentId: 'installment-1', purchaseId: 'purchase-1' }, file, actor('sales', 'SALES_OPERATIONS'), 'purchase-1'), ForbiddenException);
    await assert.rejects(service.upload('driver-1', { category: 'INSTALLMENT_RECEIPT', installmentId: 'other-installment', purchaseId: 'purchase-1' }, file, actor('finance', 'LEGAL_FINANCE'), 'purchase-1'), NotFoundException);
    const result = await service.upload('driver-1', { category: 'INSTALLMENT_RECEIPT', installmentId: 'installment-1', purchaseId: 'purchase-1' }, file, actor('finance', 'LEGAL_FINANCE'), 'purchase-1');
    assert.equal(result.id, 'receipt-1');
    assert.equal(createArgs.data.driverId, 'driver-1');
    assert.equal(createArgs.data.purchaseId, 'purchase-1');
    assert.equal(createArgs.data.installmentId, 'installment-1');
    assert.equal(createArgs.data.category, 'INSTALLMENT_RECEIPT');
    assert.equal(auditEvent.eventType, 'INSTALLMENT_RECEIPT_UPLOADED');
  } finally {
    if (previousStorageDir === undefined) delete process.env.FILE_STORAGE_DIR;
    else process.env.FILE_STORAGE_DIR = previousStorageDir;
    await rm(storageDir, { recursive: true, force: true });
  }
});

test('document removal uses a soft delete and leaves an audit trail', async () => {
  let updateArgs;
  let auditEvent;
  const tx = {
    driverDocument: { update: async (args) => { updateArgs = args; } },
    auditEvent: { create: async ({ data }) => { auditEvent = data; } },
  };
  const prisma = {
    driverDocument: { findFirst: async () => ({ id: 'doc-1', category: 'CUSTOM', customTitle: 'extra', originalName: 'extra.pdf' }) },
    $transaction: async (callback) => callback(tx),
  };
  const result = await new DocumentsService(prisma).remove('driver-1', 'doc-1', actor('sales', 'SALES_OPERATIONS'));
  assert.equal(result.success, true);
  assert.equal(updateArgs.where.id, 'doc-1');
  assert.ok(updateArgs.data.deletedAt instanceof Date);
  assert.equal(auditEvent.eventType, 'DOCUMENT_DELETED');
});

test('authentication throttles repeated failed logins for the same username', async () => {
  const service = new AuthService({ user: { findUnique: async () => null } });
  for (let attempt = 0; attempt < 8; attempt += 1) {
    await assert.rejects(service.login({ username: 'unknown-user', password: 'wrong' }, {}), (error) => error instanceof HttpException && error.getStatus() === 401);
  }
  await assert.rejects(service.login({ username: 'unknown-user', password: 'wrong' }, {}), (error) => error instanceof HttpException && error.getStatus() === 429);
});
