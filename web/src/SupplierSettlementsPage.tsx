import { useEffect, useState } from 'react';
import { api, asciiDigits, displayDate, faDigits, faNumber, formatMoney, jsonBody, normalizeIntegerInput } from './api';
import LoadingIndicator from './LoadingIndicator';
import TablePagination from './TablePagination';
import PersianDatePicker from './driver-panel/PersianDatePicker';
import type { Driver } from './model';

type Settlement = { id: string; storeName: string; amount: string; settledAt: string; registeredAt: string; registeredBy: { name: string } };
type SupplierProduct = {
  purchase: { id: string; sequence: number; currentStage: string };
  id: string; title: string; quantity: number; saleUnitPrice: string | null; saleTotal: string | null; payableTotal: string | null; supplierStoreName: string | null;
  paidTotal: string; remaining: string | null;
  driver: { id: string; fullName: string; mobile: string; archivedAt: string | null };
  settlements: Settlement[];
};
type ProductPage = { items: SupplierProduct[]; total: number; page: number; pageSize: number; totalPages: number; remainingDebtTotal: string };
const supplierStores = ['فروشگاه هایپر تایرایران', 'فروشگاه معدن تایر شرق'];

function AddPurchaseProductModal({ product, onClose, onSaved }: { product?: SupplierProduct; onClose: () => void; onSaved: (message: string) => Promise<void> }) {
  const [drivers, setDrivers] = useState<Driver[]>([]);
  const [driverId, setDriverId] = useState(product?.driver.id ?? '');
  const [purchaseId, setPurchaseId] = useState(product?.purchase.id ?? '');
  const [title, setTitle] = useState(product?.title ?? '');
  const [quantity, setQuantity] = useState(String(product?.quantity ?? 1));
  const [saleUnitPrice, setSaleUnitPrice] = useState(product?.saleUnitPrice ?? '');
  const [loading, setLoading] = useState(!product);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  useEffect(() => {
    if (product) return;
    api<Driver[]>('/supplier-settlements/eligible-drivers').then((items) => {
      setDrivers(items);
      if (items.length) { setDriverId(items[0].id); setPurchaseId(items[0].eligiblePurchaseId || ''); }
    }).catch((reason) => setError(reason instanceof Error ? reason.message : 'فهرست پرونده‌ها دریافت نشد.'))
      .finally(() => setLoading(false));
  }, [product]);

  async function submit(event: import('react').FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const numericQuantity = Number(asciiDigits(quantity).replace(/\D/g, ''));
    const numericPrice = Number(asciiDigits(saleUnitPrice).replace(/\D/g, ''));
    if (!driverId || !title.trim() || !Number.isSafeInteger(numericQuantity) || numericQuantity < 1 || !Number.isSafeInteger(numericPrice) || numericPrice < 1) {
      setError('راننده، عنوان کالا، تعداد و قیمت فروش را کامل و درست وارد کنید.');
      return;
    }
    setBusy(true); setError('');
    try {
      if (product) {
        await api(`/supplier-settlements/products/${product.id}`, { method: 'PATCH', body: jsonBody({ title: title.trim(), quantity: numericQuantity, saleUnitPrice: numericPrice }) });
      } else {
        await api('/supplier-settlements/products', { method: 'POST', body: jsonBody({ driverId, purchaseId, title: title.trim(), quantity: numericQuantity, saleUnitPrice: numericPrice }) });
      }
      await onSaved(product ? 'قلم کالا ویرایش شد.' : 'قلم خرید به فهرست تسویه اضافه شد.');
    } catch (reason) { setError(reason instanceof Error ? reason.message : 'افزودن قلم خرید انجام نشد.'); }
    finally { setBusy(false); }
  }

  return <div className="overlay" onMouseDown={(event) => event.target === event.currentTarget && !busy && onClose()}>
    <section className="modal compact-modal" role="dialog" aria-modal="true" aria-labelledby="add-purchase-title">
      <div className="modal-head"><div><div className="eyebrow">{product ? 'اصلاح اطلاعات قلم خرید' : 'ورود قلم خرید قدیمی'}</div><h2 id="add-purchase-title">{product ? 'ویرایش قلم کالا' : 'افزودن کالا به فهرست تسویه'}</h2><p>{product ? 'عنوان، تعداد یا قیمت فروش کالا را اصلاح کنید.' : 'این گزینه برای پرونده‌هایی است که کالایشان در مرحلهٔ پیش‌فاکتور ثبت نشده؛ پرونده‌های مرحلهٔ تحویل هم قابل انتخاب‌اند.'}</p></div><button type="button" className="icon-button" onClick={onClose} disabled={busy} aria-label="بستن">×</button></div>
      <form onSubmit={(event) => void submit(event)}>
        <label className="field">پروندهٔ راننده
          <select required value={purchaseId} disabled={Boolean(product) || loading || busy || !drivers.length} onChange={(event) => { const selected = drivers.find((driver) => driver.eligiblePurchaseId === event.target.value); setDriverId(selected?.id || ''); setPurchaseId(selected?.eligiblePurchaseId || ''); }}>
            {product ? <option value={product.driver.id}>{product.driver.fullName} · {faDigits(product.driver.mobile)}</option> : <>
              {!drivers.length && <option value="">{loading ? 'در حال دریافت پرونده‌ها…' : 'پرونده‌ای برای انتخاب پیدا نشد'}</option>}
              {drivers.map((driver) => <option key={driver.eligiblePurchaseId} value={driver.eligiblePurchaseId || ''}>{driver.fullName} · خرید {faNumber(driver.eligiblePurchaseSequence || 1)} · {faDigits(driver.mobile)}</option>)}
            </>}
          </select>
        </label>
        <label className="field">عنوان کالا<input required maxLength={160} value={title} onChange={(event) => setTitle(event.target.value)} placeholder="مثلاً لاستیک کامیون" /></label>
        <div className="form-grid">
          <label className="field">تعداد<input required inputMode="numeric" value={faDigits(quantity)} onChange={(event) => setQuantity(normalizeIntegerInput(event.target.value))} /></label>
          <label className="field">قیمت فروش هر واحد (تومان)<input required inputMode="numeric" value={saleUnitPrice ? faDigits(formatMoney(saleUnitPrice)) : ''} onChange={(event) => setSaleUnitPrice(normalizeIntegerInput(event.target.value))} placeholder="مبلغ فروش به راننده" /></label>
        </div>
        {error && <div className="alert error" role="alert">{error}</div>}
        <div className="modal-actions"><button type="button" className="btn" onClick={onClose} disabled={busy}>انصراف</button><button type="submit" className="btn primary" disabled={loading || busy || (!product && !drivers.length)}>{busy ? 'در حال ثبت…' : product ? 'ذخیره تغییرات' : 'افزودن به فهرست'}</button></div>
      </form>
    </section>
  </div>;
}

function localDate() {
  const date = new Date();
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
}

function RecordSettlementModal({ product, debtOnly, onClose, onSaved }: {
  product: SupplierProduct; debtOnly: boolean; onClose: () => void; onSaved: (message: string) => Promise<void>;
}) {
  const firstSettlement = !product.supplierStoreName;
  const [storeName, setStoreName] = useState(product.supplierStoreName ?? product.settlements.at(-1)?.storeName ?? '');
  const [payableTotal, setPayableTotal] = useState(product.payableTotal ?? '');
  const [amount, setAmount] = useState('');
  const [settledAt, setSettledAt] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const remaining = Math.max(0, Number(asciiDigits(payableTotal).replace(/\D/g, '') || 0) - Number(product.paidTotal));

  async function submit(event: import('react').FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const numericAmount = Number(asciiDigits(amount).replace(/\D/g, ''));
    const numericPayable = Number(asciiDigits(payableTotal).replace(/\D/g, ''));
    if (!Number.isSafeInteger(numericPayable) || numericPayable < 1 || numericPayable < Number(product.paidTotal) || ((debtOnly || firstSettlement) && !storeName.trim()) || (!debtOnly && (!settledAt || !Number.isSafeInteger(numericAmount) || numericAmount < 1 || numericAmount > remaining))) {
      setError(numericPayable < Number(product.paidTotal) ? 'مبلغ کل بدهی نمی‌تواند از مجموع پرداخت‌های ثبت‌شده کمتر باشد.' : ((debtOnly || firstSettlement) && !storeName.trim()) ? 'فروشگاه را از فهرست انتخاب کنید.' : debtOnly ? 'مبلغ کل بدهی را درست وارد کنید.' : firstSettlement ? 'مبلغ کل بدهی، مبلغ پرداخت و تاریخ را درست وارد کنید.' : 'مبلغ کل بدهی، مبلغ پرداخت و تاریخ را بررسی کنید؛ مبلغ پرداخت نباید از مانده بیشتر باشد.');
      return;
    }
    setBusy(true);
    setError('');
    try {
      if (debtOnly) {
        await api(`/supplier-settlements/products/${product.id}/debt`, { method: 'PATCH', body: jsonBody({ payableTotal: numericPayable, storeName: storeName.trim() }) });
      } else {
        await api(`/supplier-settlements/products/${product.id}/settlements`, {
          method: 'POST', body: jsonBody({ ...(firstSettlement ? { storeName: storeName.trim() } : {}), payableTotal: numericPayable, amount: numericAmount, settledAt }),
        });
      }
      await onSaved(debtOnly ? 'مبلغ کل بدهی به‌روزرسانی شد.' : 'تسویه با موفقیت ثبت شد.');
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : 'ثبت تسویه انجام نشد.');
    } finally { setBusy(false); }
  }

  return <div className="overlay" onMouseDown={(event) => event.target === event.currentTarget && !busy && onClose()}>
    <section className="modal compact-modal supplier-settlement-modal" role="dialog" aria-modal="true" aria-labelledby="supplier-settlement-title">
      <div className="modal-head"><div><div className="eyebrow">{debtOnly ? (firstSettlement ? 'ثبت تعهد تأمین‌کننده' : 'اصلاح اطلاعات بدهی') : 'ثبت پرداخت به تأمین‌کننده'}</div><h2 id="supplier-settlement-title">{debtOnly ? (firstSettlement ? 'ثبت بدهی تأمین‌کننده' : 'ویرایش بدهی') : 'ثبت تسویهٔ کالا'}</h2><p>{product.title} · {product.driver.fullName}</p></div><button type="button" className="icon-button" onClick={onClose} disabled={busy} aria-label="بستن">×</button></div>
      <div className="supplier-settlement-context"><span>مبلغ فروش به راننده</span><b>{product.saleTotal === null ? 'ثبت نشده' : `${formatMoney(product.saleTotal)} تومان`}</b>{!firstSettlement && <><span>پرداخت‌شده تا امروز</span><b>{formatMoney(product.paidTotal)} تومان</b></>}</div>
      <form onSubmit={(event) => void submit(event)}>
        {(debtOnly || firstSettlement) && <label className="field">فروشگاه / تأمین‌کننده
          <select required autoFocus value={storeName} onChange={(event) => setStoreName(event.target.value)}>
            <option value="">انتخاب فروشگاه</option>
            {supplierStores.map((store) => <option key={store} value={store}>{store}</option>)}
          </select>
        </label>}
        {debtOnly ? <label className="field">مبلغ کل بدهی به تأمین‌کننده (تومان)
          <input required inputMode="numeric" value={payableTotal ? faDigits(formatMoney(payableTotal)) : ''} onChange={(event) => setPayableTotal(normalizeIntegerInput(event.target.value))} placeholder="مبلغ کل بدهی" />
          <small>پرداخت‌شده: {formatMoney(product.paidTotal)} تومان · مانده: {formatMoney(String(remaining))} تومان</small>
        </label> : <div className="field"><span>بدهی ثبت‌شده به تأمین‌کننده</span><div className="supplier-debt-readonly">{formatMoney(product.payableTotal ?? '0')} تومان</div><small>پرداخت‌شده: {formatMoney(product.paidTotal)} تومان · مانده: {formatMoney(String(remaining))} تومان</small></div>}
        {!debtOnly && <label className="field">مبلغ پرداخت این نوبت (تومان)
          <input required inputMode="numeric" value={amount ? faDigits(formatMoney(amount)) : ''} onChange={(event) => setAmount(normalizeIntegerInput(event.target.value))} placeholder="مبلغ پرداخت‌شده" />
          <small>حداکثر مبلغ قابل ثبت: {formatMoney(remaining)} تومان</small>
        </label>}
        {!debtOnly && <div className="field"><span>تاریخ پرداخت</span><PersianDatePicker value={settledAt} onChange={setSettledAt} disabled={busy} /></div>}
        {error && <div className="alert error" role="alert">{error}</div>}
        {debtOnly && firstSettlement && <p className="supplier-debt-hint">این مبلغ به‌عنوان بدهی ثبت می‌شود و هیچ پرداختی در سابقهٔ تسویه درج نمی‌کند.</p>}
        <div className="modal-actions"><button type="button" className="btn" onClick={onClose} disabled={busy}>انصراف</button><button type="submit" className="btn primary" disabled={busy}>{busy ? 'در حال ثبت…' : debtOnly ? firstSettlement ? 'ثبت بدهی' : 'ذخیره بدهی' : 'ثبت پرداخت'}</button></div>
      </form>
    </section>
  </div>;
}

export default function SupplierSettlementsPage({ notify, onOpenDossier }: { notify: (message: string) => void; onOpenDossier: (driverId: string, purchaseId?: string) => void }) {
  const [result, setResult] = useState<ProductPage>({ items: [], total: 0, page: 1, pageSize: 10, totalPages: 0, remainingDebtTotal: '0' });
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState(10);
  const [search, setSearch] = useState('');
  const [appliedSearch, setAppliedSearch] = useState('');
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [selectedProduct, setSelectedProduct] = useState<SupplierProduct | null>(null);
  const [editingProduct, setEditingProduct] = useState<SupplierProduct | null>(null);
  const [addProductOpen, setAddProductOpen] = useState(false);
  const [debtOnly, setDebtOnly] = useState(false);
  const [refresh, setRefresh] = useState(0);

  useEffect(() => {
    const timeout = window.setTimeout(() => setAppliedSearch(search.trim()), 250);
    return () => window.clearTimeout(timeout);
  }, [search]);

  async function load() {
    setLoading(true);
    setError('');
    try {
      const params = new URLSearchParams({ page: String(page), pageSize: String(pageSize) });
      if (appliedSearch) params.set('search', appliedSearch);
      setResult(await api<ProductPage>(`/supplier-settlements?${params.toString()}`));
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : 'دریافت فهرست تسویه‌ها انجام نشد.');
    } finally { setLoading(false); }
  }

  useEffect(() => { void load(); }, [page, pageSize, refresh, appliedSearch]);

  async function saved(message: string) {
    setSelectedProduct(null);
    setDebtOnly(false);
    notify(message);
    setRefresh((value) => value + 1);
  }

  async function productSaved(message: string) {
    setAddProductOpen(false);
    setEditingProduct(null);
    notify(message);
    setRefresh((value) => value + 1);
  }

  return <div className="page-stack supplier-settlements-page">
    <div className="page-heading"><div><div className="eyebrow">تعهد و پرداخت خریدها</div><h1>تسویه با تأمین‌کنندگان</h1><p>بدهی و پرداخت تأمین‌کننده را از مرحلهٔ قرارداد ثبت کنید؛ این ثبت، مرحلهٔ خرید راننده را جلو نمی‌برد و به‌معنای تحویل کالا نیست.</p></div><button type="button" className="btn primary" onClick={() => setAddProductOpen(true)}>افزودن قلم خرید</button></div>
    {error && <div className="alert error" role="alert">{error}<button type="button" className="text-button" onClick={() => void load()}>تلاش دوباره</button></div>}
    {!loading && !error && <section className="supplier-debt-summary" aria-label="مجموع باقیمانده تسویه با تأمین‌کنندگان"><div><strong>مجموع باقیمانده تسویه</strong><small>جمع ماندهٔ بدهی ثبت‌شده برای همهٔ کالاها</small></div><b>{formatMoney(result.remainingDebtTotal)} تومان</b></section>}
    <div className="toolbar supplier-settlement-toolbar"><label className="search-box"><span aria-hidden="true">⌕</span><input type="search" value={search} onChange={(event) => { setSearch(event.target.value); setPage(1); }} placeholder="جست‌وجوی راننده، موبایل، کالا یا تأمین‌کننده" aria-label="جست‌وجوی تسویه‌های تأمین‌کنندگان" /></label>{search && <button type="button" className="btn small" onClick={() => { setSearch(''); setPage(1); }}>پاک‌کردن</button>}</div>
    {loading ? <LoadingIndicator label="در حال دریافت کالاهای مرحلهٔ قرارداد و بعد از آن…" /> : !result.items.length ? <div className="empty-state">{appliedSearch ? <><b>نتیجه‌ای برای «{appliedSearch}» پیدا نشد.</b><span>نام راننده، شماره موبایل، عنوان کالا یا نام تأمین‌کننده را بررسی کنید.</span></> : <><b>هنوز کالایی در مرحلهٔ قرارداد یا مراحل بعد برای تسویه ثبت نشده است.</b><span>از «افزودن قلم خرید» برای ثبت دستی کالای پرونده‌های قدیمی استفاده کنید.</span></>}</div> : <>
      <div className="table-wrap supplier-settlement-table-wrap"><table className="data-table mobile-card-table supplier-settlement-table">
        <thead><tr><th>#</th><th>کالا</th><th>راننده</th><th>مبلغ فروش</th><th>فروشگاه / تأمین‌کننده</th><th>بدهی تأمین‌کننده</th><th>پرداخت‌شده</th><th>اقدام</th></tr></thead>
        <tbody>{result.items.map((product, index) => <tr key={product.id}>
          <td className="row-number" data-label="ردیف">{faNumber((page - 1) * pageSize + index + 1)}</td>
          <td data-label="کالا"><b>{product.title}</b><small className="supplier-product-quantity">{faNumber(product.quantity)} عدد</small></td>
          <td data-label="راننده"><button type="button" className="supplier-driver-link" onClick={() => onOpenDossier(product.driver.id, product.purchase.id)} aria-label={`مشاهدهٔ پروندهٔ ${product.driver.fullName}`}>{product.driver.fullName}</button><small className="supplier-product-quantity">{faDigits(product.driver.mobile)} · خرید {faNumber(product.purchase.sequence)} · {product.purchase.currentStage === 'CONTRACT_CHEQUE' ? 'مرحلهٔ قرارداد' : product.purchase.currentStage === 'DELIVERY_FINAL_DOCS' ? 'مرحلهٔ تحویل' : 'تکمیل‌شده'}{product.driver.archivedAt ? ' · آرشیو' : ''}</small></td>
          <td data-label="مبلغ فروش">{product.saleTotal === null ? 'ثبت نشده' : `${formatMoney(product.saleTotal)} تومان`}</td>
          <td data-label="فروشگاه / تأمین‌کننده">{product.supplierStoreName ?? '—'}</td>
          <td data-label="بدهی تأمین‌کننده">{product.payableTotal === null ? '—' : `${formatMoney(product.payableTotal)} تومان`}</td>
          <td data-label="پرداخت‌شده">{product.payableTotal === null ? '—' : `${formatMoney(product.paidTotal)} تومان`}</td>
          <td data-label="اقدام"><div className="supplier-settlement-actions">{product.purchase.currentStage !== 'CONTRACT_CHEQUE' && <button type="button" className="btn small" onClick={() => setEditingProduct(product)}>ویرایش کالا</button>}<button type="button" className="btn small primary" disabled={product.payableTotal !== null && product.remaining !== null && BigInt(product.remaining) <= 0n} onClick={() => { setDebtOnly(product.payableTotal === null); setSelectedProduct(product); }}>{product.payableTotal === null ? 'ثبت بدهی' : product.remaining !== null && BigInt(product.remaining) > 0n ? 'ثبت پرداخت' : 'تسویه کامل'}</button>
            {product.payableTotal !== null && <button type="button" className="btn small" onClick={() => { setDebtOnly(true); setSelectedProduct(product); }}>{product.supplierStoreName ? 'ویرایش بدهی' : 'ثبت بدهی'}</button>}</div>
            {product.settlements.length > 0 && <details className="supplier-payment-history"><summary>{faNumber(product.settlements.length)} پرداخت ثبت‌شده</summary><div>{product.settlements.map((settlement) => <p key={settlement.id}><b>{settlement.storeName}</b><span>{formatMoney(settlement.amount)} تومان · {displayDate(settlement.settledAt)}</span><small>ثبت‌کننده: {settlement.registeredBy.name}</small></p>)}</div></details>}
          </td>
        </tr>)}</tbody>
      </table></div>
      <TablePagination page={page} pageSize={pageSize} total={result.total} disabled={loading} itemLabel="قلم کالا" onPageChange={setPage} onPageSizeChange={(size) => { setPage(1); setPageSize(size); }} />
    </>}
    {selectedProduct && <RecordSettlementModal product={selectedProduct} debtOnly={debtOnly} onClose={() => setSelectedProduct(null)} onSaved={saved} />}
    {addProductOpen && <AddPurchaseProductModal onClose={() => setAddProductOpen(false)} onSaved={productSaved} />}
    {editingProduct && <AddPurchaseProductModal product={editingProduct} onClose={() => setEditingProduct(null)} onSaved={productSaved} />}
  </div>;
}
