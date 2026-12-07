const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const typescript = require('typescript');

const source = readFileSync(path.join(__dirname, '../src/installment-sorting.ts'), 'utf8');
const compiled = typescript.transpileModule(source, {
  compilerOptions: { module: typescript.ModuleKind.CommonJS, target: typescript.ScriptTarget.ES2022 },
}).outputText;
const helperModule = { exports: {} };
new Function('exports', 'require', 'module', compiled)(helperModule.exports, require, helperModule);
const { sortInstallmentCases } = helperModule.exports;

const cases = [
  { id: 'later', fullName: 'ب راننده', createdAt: '2026-12-06T10:00:00.000Z', installments: [{ amount: '500', dueAt: '2026-12-20T00:00:00.000Z', paidAt: null }] },
  { id: 'closest', fullName: 'الف راننده', createdAt: '2026-12-05T10:00:00.000Z', initialPaymentDate: '2026-12-06', installments: [
    { amount: '100', dueAt: '2026-12-08T00:00:00.000Z', paidAt: null },
    { amount: '900', dueAt: '2026-12-07T00:00:00.000Z', paidAt: '2026-12-01T00:00:00.000Z' },
  ] },
  { id: 'no-unpaid', fullName: 'پ راننده', createdAt: '2026-12-04T10:00:00.000Z', installments: [{ amount: '700', dueAt: '2026-11-20T00:00:00.000Z', paidAt: '2026-11-18T00:00:00.000Z' }] },
];

test('nearest due sorts by the earliest unpaid installment, regardless of initial payment date', () => {
  assert.deepEqual(sortInstallmentCases(cases, 'nearestDue').map((item) => item.id), ['closest', 'later', 'no-unpaid']);
});

test('farthest due and highest next installment use unpaid installments only', () => {
  assert.deepEqual(sortInstallmentCases(cases, 'farthestDue').map((item) => item.id), ['later', 'closest', 'no-unpaid']);
  assert.deepEqual(sortInstallmentCases(cases, 'highestNextInstallment').map((item) => item.id), ['later', 'closest', 'no-unpaid']);
});

test('alphabetical and case age sorts are deterministic', () => {
  assert.deepEqual(sortInstallmentCases(cases, 'alphabetical').map((item) => item.id), ['closest', 'later', 'no-unpaid']);
  assert.deepEqual(sortInstallmentCases(cases, 'newestCase').map((item) => item.id), ['later', 'closest', 'no-unpaid']);
  assert.deepEqual(sortInstallmentCases(cases, 'oldestCase').map((item) => item.id), ['no-unpaid', 'closest', 'later']);
});
