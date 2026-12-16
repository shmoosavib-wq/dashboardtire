import { FormEvent, useEffect, useMemo, useState } from 'react';
import { api, asciiDigits, faDigits, faNumber, formatMoney, jsonBody } from './api';
import { can, stageList, type Driver, type Stage, type User } from './model';
import LoadingIndicator from './LoadingIndicator';
import TablePagination from './TablePagination';
import { downloadDriversCsv } from './drivers-export';

type Mode = 'flow' | 'drivers' | 'archive';
const statusNames: Record<string, string> = {
  IN_PROGRESS: 'در حال انجام',
  AWAITING_CREDIT_APPROVAL: 'منتظر تأیید اعتبار',
  CREDIT_REJECTED: 'اعتبار رد شده',
  CREDIT_CHANGES_REQUESTED: 'نیازمند اصلاح اعتبار',
  AWAITING_INITIAL_PAYMENT: 'منتظر پرداخت اولیه',
  AWAITING_PAYMENT_CONFIRMATION: 'منتظر تأیید مالی',
  PAYMENT_CONFIRMED_AWAITING_RESERVATION: 'پرداخت تأیید شد · منتظر رزرو',
  AWAITING_LEGAL_FINANCE_APPROVAL: 'منتظر تأیید حقوقی و مالی',
  COMPLETED: 'فرایند کامل',
};
const responsible: Record<Stage, string> = {
  NEED_DECLARED: 'فروش و عملیات',
  APP_VERIFICATION: 'فروش و عملیات',
  CREDIT_REVIEW: 'فروش و عملیات / تأیید اعتبار',
  PROFORMA_PAYMENT_RESERVATION: 'فروش و عملیات / مالی',
  CONTRACT_CHEQUE: 'فروش و عملیات / حقوقی و مالی',
  DELIVERY_FINAL_DOCS: 'فروش و عملیات',
  COMPLETED: 'پایان فرایند',
};

export default function DriversPage({ mode, user, notify, onOpen, refreshToken, selectedStage, onStageChange }: {
  mode: Mode; user: User; notify: (message: string) => void; onOpen: (id: string, view?: 'flow' | 'dossier', purchaseId?: string) => void; refreshToken: number;
  selectedStage: Stage | ''; onStageChange: (stage: Stage | '') => void;
}) {
  const [drivers, setDrivers] = useState<Driver[]>([]);
  const [counts, setCounts] = useState<Partial<Record<Stage, number>>>({});
  const [search, setSearch] = useState('');
  const [showCreate, setShowCreate] = useState(false);
  const [returnTarget, setReturnTarget] = useState<Driver | null>(null);
  const [returnBusy, setReturnBusy] = useState(false);
  const [returnError, setReturnError] = useState('');
  const [restoringId, setRestoringId] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState(10);
  const [exporting, setExporting] = useState(false);

  async function load() {
    setLoading(true); setError('');
    try {
      const query = new URLSearchParams();
      if (search.trim()) query.set('search', search.trim());
      if (mode === 'flow' && selectedStage) query.set('stage', selectedStage);
      if (mode === 'flow') query.set('view', 'flow');
      if (mode === 'archive') query.set('archived', 'true');
      if (mode === 'flow') query.set('view', 'flow');
      const [rows, totals] = await Promise.all([
        api<Driver[]>('/drivers?' + query.toString()),
        api<Partial<Record<Stage, number>>>('/drivers/stage-counts'),
      ]);
      setDrivers(rows); setCounts(totals);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : 'دریافت پرونده‌ها انجام نشد.');
    } finally { setLoading(false); }
  }

  async function exportDrivers() {
    setExporting(true);
    try {
      const query = new URLSearchParams({ view: 'all' });
      if (search.trim()) query.set('search', search.trim());
      const rows = await api<Driver[]>('/drivers?' + query.toString());
      downloadDriversCsv(rows);
      notify('فهرست رانندگان و خریدهایشان برای Excel آماده شد.');
    } catch (reason) {
      notify(reason instanceof Error ? reason.message : 'دریافت خروجی انجام نشد.');
    } finally {
      setExporting(false);
    }
  }

  async function returnCompletedDriver() {
    if (!returnTarget) return;
    setReturnBusy(true);
    setReturnError('');
    try {
      await api<Driver>('/drivers/' + returnTarget.id + '/back', { method: 'POST' });
      const name = returnTarget.fullName;
      setReturnTarget(null);
      await load();
      notify(`پروندهٔ ${name} به مرحلهٔ تحویل و مستندات نهایی برگشت.`);
    } catch (reason) {
      setReturnError(reason instanceof Error ? reason.message : 'بازگرداندن پرونده به مرحلهٔ قبل انجام نشد.');
    } finally {
      setReturnBusy(false);
    }
  }

  async function restoreArchivedDriver(driver: Driver) {
    setRestoringId(driver.id);
    setError('');
    try {
      await api('/drivers/' + driver.id + '/restore', { method: 'POST' });
      await load();
      notify(`پروندهٔ ${driver.fullName} به گردش فروش برگشت.`);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : 'بازگردانی پرونده انجام نشد.');
    } finally {
      setRestoringId(null);
    }
  }

  useEffect(() => { const timer = window.setTimeout(() => void load(), 160); return () => window.clearTimeout(timer); }, [search, selectedStage, mode, refreshToken]);

  const heading = mode === 'flow' ? 'پیگیری گردش فروش' : mode === 'archive' ? 'پرونده‌های آرشیوشده' : 'پرونده رانندگان';
  useEffect(() => { setPage(1); }, [search, selectedStage, mode]);

  const canCreate = mode !== 'archive' && can(user, 'SALES_OPERATIONS');
  const visibleStages = useMemo(() => stageList, []);
  const selectedStageName = selectedStage === 'COMPLETED' ? 'تکمیل‌شده' : visibleStages.find((item) => item.id === selectedStage)?.compact;
  const contractStageIndex = visibleStages.findIndex((item) => item.id === 'CONTRACT_CHEQUE');
  const proformaStageIndex = visibleStages.findIndex((item) => item.id === 'PROFORMA_PAYMENT_RESERVATION');
  const stagePosition = (stage: Stage) => stage === 'COMPLETED' ? visibleStages.length : visibleStages.findIndex((item) => item.id === stage);
  const showContractNumber = mode === 'flow' && (!selectedStage || stagePosition(selectedStage) >= contractStageIndex);
  const selectedStageHasSalePrice = mode === 'flow' && !!selectedStage && stagePosition(selectedStage) >= proformaStageIndex;
  const trackingColumnTitle = selectedStageHasSalePrice ? 'مبلغ کل کالا' : selectedStage ? 'مسئول پیگیری' : 'پیگیری / مبلغ کالا';
  const columnCount = showContractNumber ? 8 : 7;
  const totalPages = Math.max(1, Math.ceil(drivers.length / pageSize));
  const currentPage = Math.min(page, totalPages);
  const pageDrivers = drivers.slice((currentPage - 1) * pageSize, currentPage * pageSize);

  return (
    <div className="page-stack">
      <div className="page-heading">
        <div><div className="eyebrow">مدیریت پرونده‌های فروش</div><h1>{heading}</h1><p>{mode === 'flow' ? 'با انتخاب مرحله، پرونده‌های منتظر اقدام همان بخش را ببینید.' : 'هر راننده یک پروندهٔ متمرکز برای مراحل، مدارک و تاریخچه دارد.'}</p></div>
        {canCreate && <button className="btn primary" onClick={() => setShowCreate(true)}><span>＋</span> متقاضی جدید</button>}
      </div>
      {mode === 'flow' && <div className="stage-tabs" role="tablist" aria-label="مراحل گردش فروش">
        {visibleStages.map((stage, index) => <button key={stage.id} className={selectedStage === stage.id ? 'stage-tab active' : 'stage-tab'} onClick={() => onStageChange(stage.id)}><b>{faNumber(counts[stage.id] || 0)}</b><span><small>{faNumber(index + 1, { minimumIntegerDigits: 2 })}</small>{stage.compact}</span></button>)}
        <button className={selectedStage === 'COMPLETED' ? 'stage-tab active' : 'stage-tab'} onClick={() => onStageChange('COMPLETED')}><b>{faNumber(counts.COMPLETED || 0)}</b><span><small>{faNumber(visibleStages.length + 1, { minimumIntegerDigits: 2 })}</small>تکمیل‌شده</span></button>
        <button className={!selectedStage ? 'stage-tab active' : 'stage-tab'} onClick={() => onStageChange('')}><b>{faNumber(Object.values(counts).reduce((sum, value) => sum + (value || 0), 0))}</b><span>همه مراحل</span></button>
      </div>}
      <div className="toolbar">
        <div className="search-box"><span>⌕</span><input value={search} onChange={(event) => setSearch(event.target.value)} placeholder="جستجو با نام، موبایل یا کد ملی" aria-label="جستجوی راننده" /></div>
        <div className="toolbar-note"><span className="online-dot" />{faNumber(drivers.length)} پرونده{mode === 'archive' ? ' در آرشیو' : ' در فهرست'}</div>
        {mode === 'drivers' && <button className="btn" type="button" disabled={loading || exporting} onClick={() => void exportDrivers()} title="فایل CSV سازگار با Excel؛ ستون‌ها را در Excel فیلتر کنید">{exporting ? 'در حال آماده‌سازی…' : 'خروجی Excel (CSV)'}</button>}
      </div>
      {error && <div className="alert error">{error}<button className="text-button" onClick={() => void load()}>تلاش دوباره</button></div>}
      <div className="table-wrap">
        <table className={`data-table mobile-card-table driver-table${showContractNumber ? ' has-contract-number' : ''}`}>
          <thead><tr><th>#</th><th>راننده</th><th>کد ملی</th><th>کالا</th>{showContractNumber && <th>شماره قرارداد</th>}<th>وضعیت اقدام</th><th className={selectedStageHasSalePrice ? 'sale-price-heading' : ''}>{trackingColumnTitle}</th><th>اقدام</th></tr></thead>
          <tbody>
            {loading ? <tr><td colSpan={columnCount}><div className="empty-state"><LoadingIndicator label="در حال دریافت پرونده‌ها…" compact /></div></td></tr>
              : drivers.length === 0 ? <tr><td colSpan={columnCount}><div className="empty-state"><div className="empty-mark">⌕</div><b>{search ? 'نتیجه‌ای پیدا نشد' : mode === 'archive' ? 'آرشیو خالی است' : selectedStage ? `پرونده‌ای در مرحلهٔ «${selectedStageName}» نیست` : 'هنوز پرونده‌ای ثبت نشده'}</b><span>{search ? 'نام، شماره موبایل یا کد ملی دیگری را جستجو کنید.' : selectedStage ? 'برای دیدن سایر پرونده‌ها، همهٔ مراحل را انتخاب کنید.' : 'با ثبت متقاضی، پروندهٔ راننده وارد گردش فروش می‌شود.'}</span>{selectedStage && <button className="btn subtle" onClick={() => onStageChange('')}>نمایش همهٔ مراحل</button>}{canCreate && !search && !selectedStage && <button className="btn subtle" onClick={() => setShowCreate(true)}>ثبت متقاضی</button>}</div></td></tr>
              : pageDrivers.map((driver, index) => {
                return <tr key={driver.id + ':' + (driver.purchaseId || '')} onDoubleClick={() => onOpen(driver.id, mode === 'flow' ? 'flow' : 'dossier', driver.purchaseId)}>
                  <td className="row-number" data-label="ردیف">{faNumber((currentPage - 1) * pageSize + index + 1)}</td><td data-label="راننده"><div className="driver-cell"><span className="driver-avatar">{driver.fullName.slice(0, 1)}</span><div><strong>{driver.fullName}</strong><small>{faDigits(driver.mobile)}</small></div></div></td>
                  <td data-label="کد ملی">{driver.nationalId ? faDigits(driver.nationalId) : '—'}</td>
                  <td data-label="کالا"><span className="driver-product-name">{driver.proformaProducts?.join('، ') || driver.products?.map((product) => product.title).filter(Boolean).join('، ') || driver.productHint || '—'}</span></td>
                  {showContractNumber && <td data-label="شماره قرارداد">{stagePosition(driver.currentStage) >= contractStageIndex ? driver.contractNumber || '—' : '—'}</td>}
                  <td data-label="وضعیت اقدام"><span className={'status-pill ' + (driver.stageStatus === 'COMPLETED' ? 'success' : driver.stageStatus.includes('REJECTED') ? 'warning' : '')}>{statusNames[driver.stageStatus] || statusNames[driver.currentStage] || driver.stageStatus}</span></td>
                  {stagePosition(driver.currentStage) >= proformaStageIndex
                    ? <td className="driver-price-cell" data-label="مبلغ کل کالا">{driver.saleAmount ? <><strong>{formatMoney(driver.saleAmount)}</strong><small>تومان</small></> : '—'}</td>
                    : <td className="responsible-cell" data-label="مسئول پیگیری">{responsible[driver.currentStage]}</td>}
                  <td data-label="اقدام"><div className="row-actions">{mode === 'archive' && can(user, 'SUPER_ADMIN') && <button className="btn small subtle" disabled={restoringId === driver.id} onClick={() => void restoreArchivedDriver(driver)}>{restoringId === driver.id ? 'در حال بازگردانی…' : 'بازگردانی به گردش'}</button>}{mode === 'flow' && (driver.currentStage === 'COMPLETED'
                    ? can(user, 'SALES_OPERATIONS', 'LEGAL_FINANCE') && <button className="btn small subtle" disabled={returnBusy} onClick={() => { setReturnError(''); setReturnTarget(driver); }}>بازگشت <span>↶</span></button>
                    : <button className="btn small row-action" onClick={() => onOpen(driver.id, 'flow', driver.purchaseId)}>اقدام <span>←</span></button>)}<button className="btn small" onClick={() => onOpen(driver.id, 'dossier', driver.purchaseId)}>مشاهده پرونده</button></div></td>
                </tr>;
              })}
          </tbody>
        </table>
      </div>
      {!loading && drivers.length > 0 && <TablePagination page={currentPage} pageSize={pageSize} total={drivers.length} itemLabel="راننده" onPageChange={setPage} onPageSizeChange={(size) => { setPageSize(size); setPage(1); }} />}
      {showCreate && <CreateDriverModal onClose={() => setShowCreate(false)} onSaved={() => { setShowCreate(false); void load(); notify('پرونده متقاضی ثبت شد.'); }} />}
      {returnTarget && <div className="overlay" onMouseDown={(event) => event.target === event.currentTarget && !returnBusy && setReturnTarget(null)}><section className="modal" role="dialog" aria-modal="true" aria-labelledby="return-driver-title">
        <div className="modal-head"><div><div className="eyebrow">پروندهٔ تکمیل‌شده</div><h2 id="return-driver-title">بازگشت به مرحلهٔ قبل؟</h2><p>{returnTarget.fullName} از فهرست تکمیل‌شده خارج و به مرحلهٔ «تحویل و مستندات نهایی» برمی‌گردد. اطلاعات و مدارک قبلی حفظ می‌شوند.</p></div><button type="button" className="icon-button" disabled={returnBusy} onClick={() => setReturnTarget(null)} aria-label="بستن">×</button></div>
        {returnError && <div className="alert error" role="alert">{returnError}</div>}
        <div className="modal-actions"><button type="button" className="btn" disabled={returnBusy} onClick={() => setReturnTarget(null)}>انصراف</button><button type="button" className="btn primary" disabled={returnBusy} onClick={() => void returnCompletedDriver()}>{returnBusy ? 'در حال بازگشت…' : 'بازگشت به مرحلهٔ قبل'}</button></div>
      </section></div>}
    </div>
  );
}

function CreateDriverModal({ onClose, onSaved }: { onClose: () => void; onSaved: () => void }) {
  const [fullName, setFullName] = useState('');
  const [mobile, setMobile] = useState('');
  const [nationalId, setNationalId] = useState('');
  const [productHint, setProductHint] = useState('');
  const [intentNote, setIntentNote] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  async function submit(event: FormEvent) {
    event.preventDefault(); setBusy(true); setError('');
    try {
      await api('/drivers', { method: 'POST', body: jsonBody({
        fullName: fullName.trim(), mobile: asciiDigits(mobile).replace(/\D/g, ''),
        nationalId: nationalId ? asciiDigits(nationalId).replace(/\D/g, '') : undefined,
        productHint: productHint.trim() || undefined, intentNote: intentNote.trim() || undefined,
      }) });
      onSaved();
    } catch (reason) { setError(reason instanceof Error ? reason.message : 'ثبت متقاضی انجام نشد.'); }
    finally { setBusy(false); }
  }

  return <div className="overlay" onMouseDown={(event) => event.target === event.currentTarget && onClose()}><section className="modal" role="dialog" aria-modal="true" aria-labelledby="new-driver-title">
    <div className="modal-head"><div><div className="eyebrow">شروع گردش فروش</div><h2 id="new-driver-title">ثبت متقاضی</h2><p>اطلاعات اولیه را وارد کنید؛ کالا در این مرحله اختیاری است.</p></div><button className="icon-button" onClick={onClose} aria-label="بستن">×</button></div>
    <form onSubmit={submit}>
      <div className="form-grid">
        <label className="field wide">نام و نام خانوادگی *<input autoFocus required minLength={2} maxLength={120} value={fullName} onChange={(e) => setFullName(e.target.value)} placeholder="مثلاً رضا محمدی" /></label>
        <label className="field">شماره موبایل *<input required inputMode="tel" maxLength={11} value={faDigits(mobile)} onChange={(e) => setMobile(e.target.value)} placeholder="۰۹۱۲…" /></label>
        <label className="field">کد ملی<input inputMode="numeric" maxLength={10} value={faDigits(nationalId)} onChange={(e) => setNationalId(e.target.value)} placeholder="اختیاری" /></label>
        <label className="field wide">کالای موردنظر <span className="optional">اختیاری</span><input maxLength={160} value={productHint} onChange={(e) => setProductHint(e.target.value)} placeholder="اگر در زمان اعلام تمایل مشخص است" /></label>
        <label className="field wide">یادداشت اعلام تمایل<textarea rows={3} maxLength={1500} value={intentNote} onChange={(e) => setIntentNote(e.target.value)} placeholder="دلیل تماس یا توضیح کوتاه" /></label>
      </div>
      {error && <div className="alert error">{error}</div>}
      <div className="modal-actions"><button type="button" className="btn" onClick={onClose}>انصراف</button><button className="btn primary" disabled={busy}>{busy ? 'در حال ثبت…' : 'ثبت متقاضی'}</button></div>
    </form>
  </section></div>;
}
