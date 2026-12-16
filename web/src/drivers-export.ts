import type { Driver } from './model';
import { stageList } from './model';

const statusLabels: Record<string, string> = {
  IN_PROGRESS: 'در حال انجام',
  AWAITING_CREDIT_APPROVAL: 'منتظر تأیید اعتبار',
  CREDIT_REJECTED: 'اعتبار رد شده',
  CREDIT_CHANGES_REQUESTED: 'نیازمند اصلاح اعتبار',
  AWAITING_INITIAL_PAYMENT: 'منتظر پرداخت اولیه',
  AWAITING_PAYMENT_CONFIRMATION: 'منتظر تأیید مالی',
  PAYMENT_CONFIRMED_AWAITING_RESERVATION: 'پرداخت تأیید شد؛ منتظر رزرو',
  AWAITING_LEGAL_FINANCE_APPROVAL: 'منتظر تأیید حقوقی و مالی',
  COMPLETED: 'فرایند کامل',
};

const headers = [
  'نام راننده', 'شماره موبایل', 'کد ملی', 'شماره خرید', 'مرحله خرید', 'وضعیت خرید',
  'کالاها و تعداد', 'مبلغ کل فروش (تومان)', 'شماره قرارداد', 'تاریخ ثبت پرونده', 'آخرین به‌روزرسانی',
];

function csvCell(value: unknown, preserveText = false) {
  let text = value == null ? '' : String(value);
  if (preserveText && text) text = `'${text}`;
  else if (/^[\s\u0000-\u001f]*[=+\-@]/.test(text)) text = `'${text}`;
  return `"${text.replace(/"/g, '""')}"`;
}

export function downloadDriversCsv(drivers: Driver[]) {
  const stageLabels = new Map<string, string>(stageList.map(({ id, title }) => [id, title]));
  stageLabels.set('COMPLETED', 'تکمیل‌شده');
  const rows = drivers.map((driver) => [
    driver.fullName,
    driver.mobile,
    driver.nationalId,
    driver.purchaseSequence ? `خرید ${driver.purchaseSequence}` : '',
    stageLabels.get(driver.currentStage) || driver.currentStage,
    statusLabels[driver.stageStatus] || stageLabels.get(driver.stageStatus) || driver.stageStatus,
    (driver.products || []).map((product) => `${product.title} (${product.quantity})`).join('، '),
    driver.saleAmount,
    driver.contractNumber,
    driver.createdAt ? new Date(driver.createdAt).toLocaleDateString('sv-SE') : '',
    driver.updatedAt ? new Date(driver.updatedAt).toLocaleDateString('sv-SE') : '',
  ]);
  const csv = [headers, ...rows].map((row, rowIndex) => row.map((cell, columnIndex) =>
    csvCell(cell, rowIndex > 0 && (columnIndex === 1 || columnIndex === 2)),
  ).join(',')).join('\r\n');
  const blob = new Blob([`\uFEFF${csv}`], { type: 'text/csv;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = `driver-purchases-${new Date().toISOString().slice(0, 10)}.csv`;
  link.click();
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
}
