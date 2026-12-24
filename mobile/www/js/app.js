// Mobile monitoring app (read-only). Runs in Capacitor Android WebView and in
// a normal browser for testing. Talks only to window.API (src/mobile-api.js).
(function () {
  'use strict';

  const $ = (sel) => document.querySelector(sel);
  const AR = 'ar-EG-u-nu-latn';

  const LS = {
    server: 'casher_mobile_server',
    user: 'casher_mobile_user',
    shop: 'casher_mobile_shop',
    lastUser: 'casher_mobile_last_user',
    tokenFallback: 'casher_mobile_token'
  };

  const PAY_LABELS = { cash: 'نقدي', vodafone: 'فودافون كاش', instapay: 'انستاباي' };
  const SALE_TYPE_LABELS = { retail: 'تجزئة', wholesale: 'جملة' };
  const TOKEN_KEY = 'casher_token';

  const state = {
    screen: 'home',
    seq: 0,
    modalSeq: 0,
    modalOpen: false,
    user: null,
    shop: { name: 'نظام الكاشير', currencySymbol: 'ج.م', currencyCode: 'EGP' },
    stale: false,
    cachedAt: 0,
    lastRefresh: 0,
    dashboard: null,
    cash: null,
    shifts: null,
    sales: { period: '7', custom: null, report: null, rows: [], total: 0, hasMore: false, loadingMore: false },
    stock: { q: '', filter: 'all', rows: [], total: 0, summary: null, hasMore: false, loadingMore: false, loadedKey: { q: '', filter: 'all' }, debounce: null },
    expenses: { period: '30', rows: [], total: 0, count: 0 },
    attendance: { mode: 'today', rows: [], summary: null },
    chart: null,
    autoTimer: null
  };

  // ===== Capacitor / native helpers =====
  const CapExports = window.capacitorExports || {};
  const Capacitor = CapExports.Capacitor || null;
  const isNative = () => !!(Capacitor && typeof Capacitor.isNativePlatform === 'function' && Capacitor.isNativePlatform());

  function securePlugin() {
    const p = window.capacitorSecureStoragePlugin;
    return p && p.SecureStoragePlugin ? p.SecureStoragePlugin : null;
  }

  async function saveToken(token) {
    const p = securePlugin();
    if (p) {
      try {
        await p.set({ key: TOKEN_KEY, value: token });
        try { localStorage.removeItem(LS.tokenFallback); } catch (e) {}
        return;
      } catch (e) {}
    }
    try { localStorage.setItem(LS.tokenFallback, token); } catch (e) {}
  }

  async function loadToken() {
    const p = securePlugin();
    if (p) {
      try {
        const r = await p.get({ key: TOKEN_KEY });
        if (r && r.value) return r.value;
      } catch (e) {}
    }
    try { return localStorage.getItem(LS.tokenFallback) || ''; } catch (e) { return ''; }
  }

  async function clearToken() {
    const p = securePlugin();
    if (p) {
      try { await p.remove({ key: TOKEN_KEY }); } catch (e) {}
    }
    try { localStorage.removeItem(LS.tokenFallback); } catch (e) {}
  }

  function deviceName() {
    const ua = navigator.userAgent || '';
    const m = /Android[^;]*;\s*([^;)]+?)(?:\s+Build\/|\))/i.exec(ua);
    let model = m && m[1] ? m[1].trim() : '';
    if (!model) model = /Android/i.test(ua) ? 'تليفون أندرويد' : 'متصفح';
    return model.slice(0, 60);
  }

  // ===== Formatting =====
  function esc(s) {
    return String(s === null || s === undefined ? '' : s).replace(/[&<>"']/g, c => (
      { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]
    ));
  }
  const pad2 = n => String(n).padStart(2, '0');

  function fmtNum(n, digits) {
    const v = Number(n);
    if (!Number.isFinite(v)) return '0';
    return v.toLocaleString('en-US', { maximumFractionDigits: digits === undefined ? 2 : digits });
  }
  function money(n) {
    // Isolate the number so a negative sign never jumps to the wrong side in RTL text.
    return '\u2066' + fmtNum(n) + '\u2069 ' + (state.shop.currencySymbol || 'ج.م');
  }
  function signedMoney(n) {
    const v = Number(n) || 0;
    return '\u2066' + (v > 0 ? '+' : '') + fmtNum(v) + '\u2069 ' + (state.shop.currencySymbol || 'ج.م');
  }
  function utcDay(d) { return (d || new Date()).toISOString().slice(0, 10); }
  function addDays(dayStr, delta) {
    const d = new Date(dayStr + 'T00:00:00Z');
    d.setUTCDate(d.getUTCDate() + delta);
    return d.toISOString().slice(0, 10);
  }
  function localDay(d) {
    d = d || new Date();
    return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
  }
  function fmtDateLong(d) {
    try { return (d || new Date()).toLocaleDateString(AR, { weekday: 'long', day: 'numeric', month: 'long' }); }
    catch (e) { return ''; }
  }
  function fmtDay(dayStr) {
    if (!dayStr) return '—';
    const d = new Date(dayStr + 'T12:00:00');
    if (isNaN(d.getTime())) return dayStr;
    try { return d.toLocaleDateString(AR, { day: 'numeric', month: 'short', year: 'numeric' }); }
    catch (e) { return dayStr; }
  }
  function fmtShortDay(dayStr) {
    const d = new Date(dayStr + 'T12:00:00');
    if (isNaN(d.getTime())) return dayStr;
    try { return d.toLocaleDateString(AR, { day: 'numeric', month: 'short' }); }
    catch (e) { return dayStr; }
  }
  function fmtTime(iso) {
    if (!iso) return '—';
    const d = new Date(iso);
    if (isNaN(d.getTime())) return '—';
    try { return d.toLocaleTimeString(AR, { hour: '2-digit', minute: '2-digit' }); }
    catch (e) { return d.toTimeString().slice(0, 5); }
  }
  function fmtDateTime(iso) {
    if (!iso) return '—';
    const d = new Date(iso);
    if (isNaN(d.getTime())) return '—';
    try {
      return d.toLocaleDateString(AR, { day: 'numeric', month: 'short' }) + ' · ' +
        d.toLocaleTimeString(AR, { hour: '2-digit', minute: '2-digit' });
    } catch (e) { return d.toISOString(); }
  }
  function fmtClock(ts) {
    try { return new Date(ts).toLocaleTimeString(AR, { hour: '2-digit', minute: '2-digit' }); }
    catch (e) { return ''; }
  }
  function fmtDuration(min) {
    if (min === null || min === undefined) return '—';
    const m = Math.max(0, Math.round(Number(min) || 0));
    const h = Math.floor(m / 60);
    const r = m % 60;
    if (h && r) return `${h} س ${r} د`;
    if (h) return `${h} ساعة`;
    return `${r} دقيقة`;
  }
  function payLabel(m) { return PAY_LABELS[m] || m || 'نقدي'; }

  // ===== Toast =====
  function toast(msg, type) {
    const root = $('#toastRoot');
    if (!root) return;
    const el = document.createElement('div');
    el.className = 'toast' + (type ? ' ' + type : '');
    el.textContent = msg;
    root.appendChild(el);
    setTimeout(() => { try { el.remove(); } catch (e) {} }, type === 'error' ? 4000 : 2500);
  }

  // ===== Header / banners / navigation =====
  const HEADER_META = {
    home: { title: () => state.shop.name || 'نظام الكاشير', sub: () => fmtDateLong(new Date()) },
    sales: { title: () => 'الفواتير والمبيعات', sub: () => 'تقرير المبيعات والأرباح' },
    stock: { title: () => 'المخزون والتنبيهات', sub: () => 'الأصناف والنواقص' },
    cash: { title: () => 'الكاش والخزينة', sub: () => 'الأرصدة والحركات' },
    more: { title: () => 'المزيد', sub: () => 'أقسام المتابعة' },
    expenses: { title: () => 'المصروفات', sub: () => 'مصروفات الفترة' },
    shifts: { title: () => 'الورديات', sub: () => 'الورديات المفتوحة والمقفولة' },
    attendance: { title: () => 'الحضور والانصراف', sub: () => 'سجل حضور الموظفين' },
    settings: { title: () => 'الإعدادات', sub: () => 'الحساب والسيرفر والبيانات' }
  };

  function updateHeader() {
    const meta = HEADER_META[state.screen] || HEADER_META.home;
    $('#headerTitle').textContent = meta.title();
    $('#headerSub').textContent = meta.sub();
    const isSub = ['expenses', 'shifts', 'attendance', 'settings'].includes(state.screen);
    $('#backBtn').classList.toggle('hidden', !isSub);
    $('#headerLogo').classList.toggle('hidden', isSub);

    const groupMap = {
      home: 'home', sales: 'sales', stock: 'stock', cash: 'cash',
      more: 'more', expenses: 'more', shifts: 'more', attendance: 'more', settings: 'more'
    };
    document.querySelectorAll('.nav-item').forEach(btn => {
      btn.classList.toggle('active', btn.dataset.nav === groupMap[state.screen]);
    });
  }

  function updateBanners() {
    const st = $('#staleBanner');
    if (!st) return;
    if (state.stale) {
      const time = state.cachedAt ? ` (آخر حفظ: ${fmtClock(state.cachedAt)})` : '';
      st.textContent = `⚠️ مفيش اتصال بالسيرفر — دي آخر بيانات محفوظة${time}`;
      st.classList.remove('hidden');
    } else {
      st.classList.add('hidden');
    }
  }

  function destroyChart() {
    if (state.chart) {
      try { state.chart.destroy(); } catch (e) {}
      state.chart = null;
    }
  }

  async function navigate(screen) {
    if (!state.user) return;
    closeModal();
    destroyChart();
    state.seq++;
    state.screen = screen;
    state.stale = false;
    state.cachedAt = 0;
    updateHeader();
    updateBanners();
    try { window.scrollTo(0, 0); } catch (e) {}
    await loadCurrent({});
  }

  async function loadCurrent(opts) {
    opts = opts || {};
    if (!state.user) return;
    switch (state.screen) {
      case 'home': return loadHome(opts);
      case 'sales': return loadSales(opts);
      case 'stock': return loadStock(opts);
      case 'cash': return loadCash(opts);
      case 'expenses': return loadExpenses(opts);
      case 'shifts': return loadShifts(opts);
      case 'attendance': return loadAttendance(opts);
      case 'more': renderMore(); return;
      case 'settings': renderSettings(); return;
    }
  }

  function goBack() {
    if (state.modalOpen) { closeModal(); return; }
    if (['expenses', 'shifts', 'attendance', 'settings'].includes(state.screen)) { navigate('more'); return; }
    if (state.screen !== 'home') { navigate('home'); return; }
    if (isNative() && window.capacitorApp && window.capacitorApp.App) {
      try { window.capacitorApp.App.exitApp(); } catch (e) {}
    }
  }

  function skeleton() {
    return `<div class="skeleton-wrap">
      <div class="sk sk-hero"></div>
      <div class="stat-grid" style="margin:0">
        <div class="sk sk-card"></div><div class="sk sk-card"></div>
        <div class="sk sk-card"></div><div class="sk sk-card"></div>
      </div>
      <div class="sk sk-row"></div><div class="sk sk-row"></div><div class="sk sk-row"></div>
    </div>`;
  }

  function renderError(msg) {
    $('#content').innerHTML = `<div class="error-state">
      <span class="emoji">📡</span>
      <p>${esc(msg || 'تعذر تحميل البيانات')}</p>
      <button class="btn btn-primary" type="button" data-action="retry">🔄 إعادة المحاولة</button>
    </div>`;
  }

  function handleError(e, opts, seq) {
    if (seq !== state.seq) return;
    if (e instanceof API.ApiError && e.status === 401) return; // unauthorized handler runs
    const isNet = e instanceof API.NetworkError;
    const msg = isNet
      ? 'مفيش اتصال بالسيرفر. اتأكد إن الكمبيوتر شغال ومتصل بـ Tailscale.'
      : (e && e.message) || 'تعذر تحميل البيانات';
    if (opts && opts.silent) {
      toast(isNet ? 'مفيش اتصال بالسيرفر' : msg, 'error');
      return;
    }
    renderError(msg);
  }

  function applyStaleFlag(res) {
    state.stale = !!res.stale;
    state.cachedAt = res.stale ? (res.cachedAt || 0) : 0;
    state.lastRefresh = Date.now();
  }

  // ===== Auto refresh ====
  function startAutoRefresh() {
    stopAutoRefresh();
    state.autoTimer = setInterval(() => {
      if (!state.user) return;
      if (document.visibilityState && document.visibilityState !== 'visible') return;
      silentRefresh();
    }, 60000);
  }
  function stopAutoRefresh() {
    if (state.autoTimer) { clearInterval(state.autoTimer); state.autoTimer = null; }
  }
  async function silentRefresh() {
    if (!state.user) return;
    if (state.screen === 'more') return;
    if (state.screen === 'settings') { renderSettings(); return; }
    await loadCurrent({ silent: true });
  }
  async function manualRefresh(showOk) {
    if (!state.user) return;
    const btn = $('#refreshBtn');
    if (btn) btn.classList.add('spinning');
    try {
      if (state.screen === 'more') {
        renderMore();
      } else if (state.screen === 'settings') {
        renderSettings();
        if (showOk) toast('تم التحديث', 'success');
      } else {
        const isError = !!$('#content .error-state');
        await loadCurrent({ silent: !isError });
        if (state.stale) toast('مفيش اتصال — بتعرض آخر بيانات محفوظة', 'error');
        else if (showOk) toast('تم التحديث', 'success');
      }
    } finally {
      if (btn) btn.classList.remove('spinning');
    }
  }

  // ===== Home =====
  async function loadHome(opts) {
    const seq = ++state.seq;
    if (!opts.silent) {
      state.stale = false; state.cachedAt = 0;
      $('#content').innerHTML = skeleton();
      updateBanners();
    }
    try {
      const res = await API.getCached('/api/dashboard/today');
      if (seq !== state.seq) return;
      state.dashboard = res.data;
      applyStaleFlag(res);
      renderHome();
      updateBanners();
      updateHeader();
    } catch (e) {
      if (seq !== state.seq) return;
      handleError(e, opts, seq);
    }
  }

  function saleRowHtml(s, withDate) {
    const parts = [withDate ? fmtDateTime(s.created_at) : fmtTime(s.created_at)];
    if (s.user_name) parts.push(s.user_name);
    if (s.customer_name && s.customer_name !== 'عميل عام') parts.push(s.customer_name);
    const badge = Number(s.remaining_amount) > 0
      ? `<span class="badge amber">متبقي ${fmtNum(s.remaining_amount, 0)}</span>`
      : `<span class="badge green">${esc(payLabel(s.payment_method))}</span>`;
    return `<button class="list-row press" type="button" data-action="open-sale" data-id="${s.id}">
      <div class="inv-icon">🧾</div>
      <div class="grow">
        <div class="row-title">${esc(s.invoice_number)}</div>
        <div class="row-sub">${esc(parts.join(' · '))}</div>
      </div>
      <div class="row-end">
        <div class="row-amount">${money(s.net_amount)}</div>
        ${badge}
      </div>
    </button>`;
  }

  function profitClass(n) { return Number(n) >= 0 ? 'green' : 'red'; }

  function renderHome() {
    const d = state.dashboard;
    if (!d) return;
    const shift = d.shift;
    const att = d.attendance || {};

    const shiftCard = shift ? `
      <button class="card clickable" type="button" data-action="open-shift" data-id="${shift.id}">
        <div class="card-head" style="margin-bottom:6px">
          <h3>🕒 الوردية الشغالة</h3>
          <span class="badge green">مفتوحة · ${esc(fmtDuration(shift.duration_minutes))}</span>
        </div>
        <div class="row-sub" style="margin:0 0 2px">${esc(shift.user_name || '')} · بدأت ${esc(fmtTime(shift.start_time))}</div>
        <div class="shift-stats">
          <div><small>المبيعات</small><b>${money(shift.totals.total)}</b></div>
          <div><small>صافي الربح</small><b class="${profitClass(shift.totals.netProfit)}">${money(shift.totals.netProfit)}</b></div>
          <div><small>الفواتير</small><b>${fmtNum(shift.totals.count, 0)}</b></div>
        </div>
      </button>` : `
      <div class="card">
        <div class="card-head" style="margin-bottom:0">
          <h3>🕒 الوردية الشغالة</h3>
          <span class="badge gray">مفيش وردية مفتوحة</span>
        </div>
      </div>`;

    const topProducts = (d.topProducts || []).length ? d.topProducts.map((p, i) => `
      <div class="list-row">
        <div class="rank">${i + 1}</div>
        <div class="grow">
          <div class="row-title">${esc(p.name)}</div>
          <div class="row-sub">${fmtNum(p.quantity)} ${esc(p.unit || '')}</div>
        </div>
        <div class="row-amount">${money(p.total)}</div>
      </div>`).join('') : '<div class="empty-inline">مفيش مبيعات النهاردة لسه</div>';

    const recent = (d.recentSales || []).length
      ? d.recentSales.map(s => saleRowHtml(s, false)).join('')
      : '<div class="empty-inline">مفيش فواتير النهاردة لسه</div>';

    $('#content').innerHTML = `
      <div class="hero-card">
        <div class="hero-top">
          <span class="hero-label">صافي مبيعات اليوم</span>
          <span class="hero-date">${esc(fmtDateLong(new Date()))}</span>
        </div>
        <div class="hero-value">${money(d.sales.netSales)}</div>
        <div class="hero-sub">
          <div><span>${fmtNum(d.sales.count, 0)}</span><small>فاتورة</small></div>
          <div><span>${money(d.sales.avgInvoice)}</span><small>متوسط الفاتورة</small></div>
          <div><span>${money(d.sales.remaining)}</span><small>متبقي</small></div>
        </div>
        <div class="hero-mini">
          <span>إجمالي: ${money(d.sales.total)}</span>
          <span>خصم: ${money(d.sales.discount)}</span>
          <span>مدفوع: ${money(d.sales.paid)}</span>
        </div>
      </div>

      <div class="section-title">💰 الأرباح والمصروفات</div>
      <div class="stat-grid">
        <div class="stat-card">
          <span class="stat-label">صافي الربح</span>
          <span class="stat-value ${profitClass(d.profit.net)}">${money(d.profit.net)}</span>
          <span class="stat-sub">بعد المصروفات والمتبقي</span>
        </div>
        <div class="stat-card">
          <span class="stat-label">إجمالي الربح</span>
          <span class="stat-value ${profitClass(d.profit.gross)}">${money(d.profit.gross)}</span>
          <span class="stat-sub">هامش ${money(d.profit.margin)}</span>
        </div>
        <div class="stat-card">
          <span class="stat-label">المصروفات</span>
          <span class="stat-value red">${money(d.expenses.total)}</span>
          <span class="stat-sub">${fmtNum(d.expenses.count, 0)} مصروف</span>
        </div>
        <div class="stat-card">
          <span class="stat-label">المرتجعات</span>
          <span class="stat-value">${money(d.returns.amount)}</span>
          <span class="stat-sub">تكلفتها ${money(d.returns.cost)}</span>
        </div>
      </div>

      <div class="two-col">
        <button class="mini-card" type="button" data-action="go-cash">
          <span class="mini-icon">💵</span>
          <span class="mini-label">الكاش والخزينة</span>
          <span class="mini-value">${money(d.cash.total)}</span>
          <span class="mini-sub">درج ${money(d.cash.drawersTotal)}<br>خزنة ${money(d.cash.treasury)}</span>
        </button>
        <button class="mini-card" type="button" data-action="go-stock">
          <span class="mini-icon">📦</span>
          <span class="mini-label">المخزون</span>
          <span class="mini-value">${fmtNum(d.stock.total, 0)} صنف</span>
          <span class="mini-sub">ناقص ${fmtNum(d.stock.lowStock, 0)} · خلص ${fmtNum(d.stock.outOfStock, 0)}</span>
        </button>
      </div>

      ${shiftCard}

      <button class="card clickable" type="button" data-action="go-attendance">
        <div class="card-head" style="margin-bottom:6px">
          <h3>🧑‍💼 حضور اليوم</h3>
          <span class="badge blue">${fmtNum(att.present, 0)} / ${fmtNum(att.activeUsers, 0)} موظف</span>
        </div>
        <div class="att-mini">
          <div><b>${fmtNum(att.present, 0)}</b><small>حاضر</small></div>
          <div><b class="green">${fmtNum(att.open, 0)}</b><small>داخل دلوقتي</small></div>
          <div><b>${esc(fmtDuration(att.totalMinutes || 0))}</b><small>إجمالي الوقت</small></div>
        </div>
      </button>

      <div class="section-title">🔥 الأكثر مبيعاً النهاردة</div>
      <div class="card list-card">${topProducts}</div>

      <div class="section-title-row">
        <div class="section-title">🧾 آخر الفواتير</div>
        <button class="link-btn" type="button" data-action="go-sales">كل الفواتير ←</button>
      </div>
      <div class="card list-card">${recent}</div>
    `;
  }

  // ===== Date ranges =====
  function rangeForPeriod(period, custom) {
    const today = utcDay();
    let from = today;
    let to = today;
    if (period === 'yesterday') { from = addDays(today, -1); to = from; }
    else if (period === '7') { from = addDays(today, -6); }
    else if (period === '30') { from = addDays(today, -29); }
    else if (period === 'month') {
      const d = new Date();
      from = `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-01`;
    } else if (period === 'custom' && custom && custom.from && custom.to) {
      from = custom.from; to = custom.to;
    }
    return { from, to };
  }
  function salesRange() { return rangeForPeriod(state.sales.period, state.sales.custom); }
  function expensesRange() { return rangeForPeriod(state.expenses.period, null); }
  function rangeText(from, to) {
    if (!from || !to) return '';
    return from === to ? fmtDay(from) : `${fmtShortDay(from)} - ${fmtDay(to)}`;
  }

  // ===== Sales / invoices =====
  async function loadSales(opts) {
    const seq = ++state.seq;
    const s = state.sales;
    const { from, to } = salesRange();
    if (!opts.silent) {
      state.stale = false; state.cachedAt = 0;
      destroyChart();
      $('#content').innerHTML = skeleton();
      updateBanners();
    }
    try {
      const [rep, list] = await Promise.all([
        API.getCached(`/api/reports/sales?from=${from}&to=${to}`),
        API.getCached(`/api/sales?from=${from}&to=${to}&limit=20&offset=0`)
      ]);
      if (seq !== state.seq) return;
      s.report = rep.data;
      s.rows = list.data.rows || [];
      s.total = list.data.total || 0;
      s.hasMore = s.rows.length < s.total;
      s.loadingMore = false;
      const stale = rep.stale || list.stale;
      state.stale = stale;
      state.cachedAt = stale ? Math.min(rep.cachedAt || Infinity, list.cachedAt || Infinity) : 0;
      if (!Number.isFinite(state.cachedAt)) state.cachedAt = 0;
      state.lastRefresh = Date.now();
      renderSales();
      updateBanners();
    } catch (e) {
      if (seq !== state.seq) return;
      handleError(e, opts, seq);
    }
  }

  async function loadMoreSales() {
    const s = state.sales;
    if (s.loadingMore || !s.hasMore || !s.report) return;
    s.loadingMore = true;
    updateSalesList();
    const { from, to } = salesRange();
    try {
      const res = await API.getCached(`/api/sales?from=${from}&to=${to}&limit=20&offset=${s.rows.length}`);
      if (state.screen !== 'sales') return;
      const seen = new Set(s.rows.map(r => r.id));
      for (const r of (res.data.rows || [])) if (!seen.has(r.id)) s.rows.push(r);
      s.total = res.data.total || s.total;
      s.hasMore = s.rows.length < s.total;
      if (res.stale) {
        state.stale = true; state.cachedAt = state.cachedAt || res.cachedAt; updateBanners();
      }
    } catch (e) {
      toast(e instanceof API.NetworkError ? 'مفيش اتصال بالسيرفر' : (e.message || 'تعذر تحميل المزيد'), 'error');
    } finally {
      s.loadingMore = false;
      if (state.screen === 'sales') updateSalesList();
    }
  }

  function salesChipsHtml() {
    const s = state.sales;
    const chips = [
      ['today', 'النهاردة'], ['yesterday', 'أمس'], ['7', 'آخر 7 أيام'],
      ['30', 'آخر 30 يوم'], ['month', 'الشهر'], ['custom', 'مخصص']
    ];
    return `<div class="chip-row">${chips.map(([key, label]) =>
      `<button class="chip ${s.period === key ? 'active' : ''}" type="button" data-action="sales-range" data-range="${key}">${label}</button>`
    ).join('')}</div>`;
  }

  function salesRowsHtml() {
    const s = state.sales;
    if (!s.rows.length) return '<div class="empty-inline">مفيش فواتير في الفترة دي</div>';
    return s.rows.map(r => saleRowHtml(r, true)).join('');
  }

  function salesMoreHtml() {
    const s = state.sales;
    if (!s.hasMore) {
      return s.rows.length > 20 ? '<div class="empty-inline" style="padding-top:4px">تم عرض كل الفواتير</div>' : '';
    }
    const left = Math.max(0, s.total - s.rows.length);
    return `<button class="btn btn-outline btn-block" type="button" data-action="sales-more" ${s.loadingMore ? 'disabled' : ''}>
      ${s.loadingMore ? 'جاري التحميل...' : `عرض المزيد (${fmtNum(left, 0)})`}
    </button>`;
  }

  function updateSalesList() {
    const listEl = document.getElementById('salesList');
    if (listEl) listEl.innerHTML = salesRowsHtml();
    const moreEl = document.getElementById('salesMoreWrap');
    if (moreEl) moreEl.innerHTML = salesMoreHtml();
  }

  function renderSales() {
    const s = state.sales;
    const rep = s.report;
    if (!rep) return;
    destroyChart();
    const sum = rep.summary;
    const isCustom = s.period === 'custom';
    const custom = s.custom || { from: addDays(utcDay(), -6), to: utcDay() };

    const customBox = isCustom ? `
      <div class="custom-range">
        <div class="field"><label for="salesFrom">من</label><input type="date" id="salesFrom" value="${esc(custom.from)}"></div>
        <div class="field"><label for="salesTo">إلى</label><input type="date" id="salesTo" value="${esc(custom.to)}"></div>
        <button class="btn btn-primary" type="button" data-action="sales-apply-custom">عرض</button>
      </div>` : '';

    const chartCard = (rep.series || []).length >= 2 ? `
      <div class="card">
        <div class="card-head" style="margin-bottom:2px"><h3>📈 المبيعات والربح يوم بيوم</h3></div>
        <div class="chart-box"><canvas id="salesChart"></canvas></div>
      </div>` : '';

    const top = (rep.topProducts || []).slice(0, 5);
    const topCard = top.length ? `
      <div class="section-title">🔥 الأكثر مبيعاً في الفترة</div>
      <div class="card list-card">${top.map((p, i) => `
        <div class="list-row">
          <div class="rank">${i + 1}</div>
          <div class="grow">
            <div class="row-title">${esc(p.name)}</div>
            <div class="row-sub">${fmtNum(p.quantity)} ${esc(p.unit || '')} · ربح ${money(p.profit)}</div>
          </div>
          <div class="row-amount">${money(p.total)}</div>
        </div>`).join('')}
      </div>` : '';

    const methods = rep.paymentMethods || [];
    const methodsCard = methods.length ? `
      <div class="section-title">💳 طرق الدفع</div>
      <div class="card list-card">${methods.map(m => `
        <div class="list-row">
          <div class="grow">
            <div class="row-title">${esc(m.label || payLabel(m.method))}</div>
            <div class="row-sub">${fmtNum(m.count, 0)} فاتورة</div>
          </div>
          <div class="row-end">
            <div class="row-amount">${money(m.total)}</div>
            <span class="row-sub">مدفوع ${money(m.paid)}</span>
          </div>
        </div>`).join('')}
      </div>` : '';

    $('#content').innerHTML = `
      ${salesChipsHtml()}
      ${customBox}
      <div class="hero-card">
        <div class="hero-top">
          <span class="hero-label">صافي المبيعات</span>
          <span class="hero-date">${esc(rangeText(rep.from, rep.to))}</span>
        </div>
        <div class="hero-value">${money(sum.netSales)}</div>
        <div class="hero-sub">
          <div><span>${fmtNum(sum.invoiceCount, 0)}</span><small>فاتورة</small></div>
          <div><span>${money(sum.avgInvoice)}</span><small>متوسط الفاتورة</small></div>
          <div><span class="${Number(sum.netProfit) >= 0 ? '' : 'hero-neg'}">${money(sum.netProfit)}</span><small>صافي الربح</small></div>
        </div>
        <div class="hero-mini">
          <span>إجمالي: ${money(sum.total)}</span>
          <span>خصم: ${money(sum.discount)}</span>
          <span>مدفوع: ${money(sum.paid)}</span>
          <span>متبقي: ${money(sum.remaining)}</span>
        </div>
      </div>

      <div class="stat-grid">
        <div class="stat-card">
          <span class="stat-label">إجمالي الربح</span>
          <span class="stat-value ${profitClass(sum.grossProfit)}">${money(sum.grossProfit)}</span>
          <span class="stat-sub">هامش ${money(sum.margin)}</span>
        </div>
        <div class="stat-card">
          <span class="stat-label">صافي الربح</span>
          <span class="stat-value ${profitClass(sum.netProfit)}">${money(sum.netProfit)}</span>
          <span class="stat-sub">بعد المصروفات والمتبقي</span>
        </div>
        <div class="stat-card">
          <span class="stat-label">المصروفات</span>
          <span class="stat-value red">${money(sum.expenses)}</span>
          <span class="stat-sub">${fmtNum(sum.expensesCount, 0)} مصروف</span>
        </div>
        <div class="stat-card">
          <span class="stat-label">المرتجعات</span>
          <span class="stat-value">${money(sum.returns)}</span>
          <span class="stat-sub">تكلفتها ${money(sum.returnsCost)}</span>
        </div>
      </div>

      ${chartCard}
      ${topCard}
      ${methodsCard}

      <div class="section-title-row">
        <div class="section-title">🧾 الفواتير (${fmtNum(s.total, 0)})</div>
      </div>
      <div class="card list-card" id="salesList">${salesRowsHtml()}</div>
      <div id="salesMoreWrap">${salesMoreHtml()}</div>
    `;

    initSalesChart(rep);
  }

  function initSalesChart(rep) {
    if (!window.Chart || !rep || !Array.isArray(rep.series) || rep.series.length < 2) return;
    const canvas = document.getElementById('salesChart');
    if (!canvas) return;
    try {
      if (window.Chart.defaults && window.Chart.defaults.font) window.Chart.defaults.font.family = 'Cairo, sans-serif';
      state.chart = new window.Chart(canvas, {
        type: 'bar',
        data: {
          labels: rep.series.map(p => fmtShortDay(p.date)),
          datasets: [
            {
              label: 'صافي المبيعات',
              data: rep.series.map(p => Number(p.netSales) || 0),
              backgroundColor: 'rgba(26,115,232,.78)',
              borderRadius: 6,
              maxBarThickness: 20,
              order: 2
            },
            {
              label: 'الربح',
              data: rep.series.map(p => Number(p.profit) || 0),
              type: 'line',
              borderColor: '#0f9d58',
              backgroundColor: 'rgba(15,157,88,.12)',
              tension: .35,
              borderWidth: 2,
              pointRadius: 2.5,
              fill: true,
              order: 1
            }
          ]
        },
        options: {
          responsive: true,
          maintainAspectRatio: false,
          animation: { duration: 300 },
          interaction: { mode: 'index', intersect: false },
          plugins: {
            legend: {
              position: 'top',
              labels: { usePointStyle: true, pointStyle: 'circle', boxWidth: 8, font: { family: 'Cairo', size: 11 } }
            },
            tooltip: {
              rtl: true,
              titleFont: { family: 'Cairo' },
              bodyFont: { family: 'Cairo' },
              callbacks: {
                label: (ctx) => ` ${ctx.dataset.label}: ${fmtNum(ctx.parsed.y)} ${state.shop.currencySymbol || 'ج.م'}`
              }
            }
          },
          scales: {
            x: {
              grid: { display: false },
              ticks: { font: { family: 'Cairo', size: 10 }, maxRotation: 0, autoSkip: true, maxTicksLimit: 7 }
            },
            y: {
              beginAtZero: true,
              grid: { color: '#eef1f5' },
              border: { display: false },
              ticks: { font: { family: 'Cairo', size: 10 }, maxTicksLimit: 5, callback: v => fmtNum(v, 0) }
            }
          }
        }
      });
    } catch (e) {
      // Chart is decorative; never break the screen for it.
      state.chart = null;
    }
  }

  function setSalesPeriod(period) {
    const s = state.sales;
    if (period === 'custom') {
      s.period = 'custom';
      if (!s.custom) {
        const today = utcDay();
        s.custom = { from: addDays(today, -6), to: today };
      }
      renderSales();
      return;
    }
    s.period = period;
    loadSales({});
  }

  function applySalesCustom() {
    const fromEl = document.getElementById('salesFrom');
    const toEl = document.getElementById('salesTo');
    const from = fromEl ? fromEl.value : '';
    const to = toEl ? toEl.value : '';
    if (!/^\d{4}-\d{2}-\d{2}$/.test(from) || !/^\d{4}-\d{2}-\d{2}$/.test(to)) {
      toast('اختار تاريخ البداية والنهاية', 'error'); return;
    }
    if (from > to) { toast('تاريخ البداية لازم يكون قبل النهاية', 'error'); return; }
    const diff = (new Date(to + 'T00:00:00Z') - new Date(from + 'T00:00:00Z')) / 86400000;
    if (diff > 366) { toast('الفترة أطول من سنة', 'error'); return; }
    const s = state.sales;
    s.period = 'custom';
    s.custom = { from, to };
    loadSales({});
  }

  // ===== Stock =====
  function stockQuery(offset) {
    const s = state.stock;
    const p = new URLSearchParams();
    p.set('limit', '50');
    p.set('offset', String(offset || 0));
    if (s.q.trim()) p.set('q', s.q.trim());
    if (s.filter && s.filter !== 'all') p.set('filter', s.filter);
    return '/api/products?' + p.toString();
  }

  async function loadStock(opts) {
    opts = opts || {};
    const seq = ++state.seq;
    const s = state.stock;
    const preserve = !!document.getElementById('stockList') && (!!opts.preserveUI || !!opts.silent);
    if (!opts.silent) { state.stale = false; state.cachedAt = 0; }
    if (!preserve && !opts.silent) {
      $('#content').innerHTML = skeleton();
      updateBanners();
    }
    try {
      const res = await API.getCached(stockQuery(0));
      if (seq !== state.seq) return;
      s.rows = res.data.rows || [];
      s.total = res.data.total || 0;
      s.summary = res.data.summary || null;
      s.hasMore = s.rows.length < s.total;
      s.loadingMore = false;
      s.loadedKey = { q: s.q.trim(), filter: s.filter };
      applyStaleFlag(res);
      if (preserve) updateStockResults(); else renderStock();
      updateBanners();
    } catch (e) {
      if (seq !== state.seq) return;
      if (preserve && !(e instanceof API.ApiError && e.status === 401)) {
        s.q = s.loadedKey.q || '';
        s.filter = s.loadedKey.filter || 'all';
        const inp = document.getElementById('stockSearch');
        if (inp) inp.value = s.q;
        updateStockResults();
        const msg = e instanceof API.NetworkError
          ? 'مفيش اتصال — البحث والفلتر الجديد محتاجين نت'
          : (e.message || 'تعذر تحميل المخزون');
        toast(msg, 'error');
        return;
      }
      handleError(e, opts, seq);
    }
  }

  function stockSummaryHtml() {
    const sum = state.stock.summary || { total: 0, lowStock: 0, outOfStock: 0 };
    return `
      <div class="stat-card">
        <span class="stat-label">إجمالي الأصناف</span>
        <span class="stat-value">${fmtNum(sum.total, 0)}</span>
      </div>
      <div class="stat-card">
        <span class="stat-label">أصناف ناقصة</span>
        <span class="stat-value amber">${fmtNum(sum.lowStock, 0)}</span>
      </div>
      <div class="stat-card">
        <span class="stat-label">خلصت من المخزون</span>
        <span class="stat-value red">${fmtNum(sum.outOfStock, 0)}</span>
      </div>`;
  }

  function stockChipsHtml() {
    const f = state.stock.filter;
    const chips = [['all', 'الكل'], ['low', 'النواقص'], ['out', 'خلصان']];
    return chips.map(([key, label]) =>
      `<button class="chip ${f === key ? 'active' : ''}" type="button" data-action="stock-filter" data-filter="${key}">${label}</button>`
    ).join('');
  }

  function stockRowsHtml() {
    const s = state.stock;
    if (!s.rows.length) {
      let msg = 'مفيش أصناف';
      if (s.q.trim()) msg = 'مفيش نتائج للبحث ده';
      else if (s.filter === 'low') msg = 'مفيش أصناف ناقصة 👍';
      else if (s.filter === 'out') msg = 'مفيش أصناف خلصت 👍';
      return `<div class="empty-inline">${msg}</div>`;
    }
    return s.rows.map(p => {
      const cls = p.is_out ? 'bad' : p.is_low ? 'warn' : 'ok';
      const ico = p.is_out ? '✖' : p.is_low ? '!' : '✓';
      const badgeCls = p.is_out ? 'red' : p.is_low ? 'amber' : 'green';
      const badgeTxt = p.is_out ? 'خلص' : p.is_low ? 'ناقص' : 'متوفر';
      return `<div class="list-row">
        <div class="prod-icon ${cls}">${ico}</div>
        <div class="grow">
          <div class="row-title">${esc(p.name)}</div>
          <div class="row-sub">${esc(p.category_name || 'بدون تصنيف')} · الحد ${fmtNum(p.min_stock, 0)} · بيع ${fmtNum(p.sell_price)}</div>
        </div>
        <div class="row-end">
          <div class="row-amount">${fmtNum(p.stock, 3)} ${esc(p.unit || '')}</div>
          <span class="badge ${badgeCls}">${badgeTxt}</span>
        </div>
      </div>`;
    }).join('');
  }

  function stockMoreHtml() {
    const s = state.stock;
    if (!s.hasMore) {
      return s.rows.length > 50 ? '<div class="empty-inline" style="padding-top:4px">تم عرض كل الأصناف</div>' : '';
    }
    const left = Math.max(0, s.total - s.rows.length);
    return `<button class="btn btn-outline btn-block" type="button" data-action="stock-more" ${s.loadingMore ? 'disabled' : ''}>
      ${s.loadingMore ? 'جاري التحميل...' : `عرض المزيد (${fmtNum(left, 0)})`}
    </button>`;
  }

  function updateStockMore() {
    const w = document.getElementById('stockMoreWrap');
    if (w) w.innerHTML = stockMoreHtml();
  }

  function updateStockResults() {
    const s = state.stock;
    const sumEl = document.getElementById('stockSummary');
    if (sumEl) sumEl.innerHTML = stockSummaryHtml();
    const chipsEl = document.getElementById('stockChips');
    if (chipsEl) chipsEl.innerHTML = stockChipsHtml();
    const listEl = document.getElementById('stockList');
    if (listEl) listEl.innerHTML = stockRowsHtml();
    const moreEl = document.getElementById('stockMoreWrap');
    if (moreEl) moreEl.innerHTML = stockMoreHtml();
    if (s.loadingMore) updateStockMore();
  }

  function renderStock() {
    const s = state.stock;
    $('#content').innerHTML = `
      <div class="stat-grid three" id="stockSummary">${stockSummaryHtml()}</div>
      <div class="search-box">
        <span class="search-ico">🔍</span>
        <input type="search" id="stockSearch" placeholder="ابحث باسم الصنف أو الباركود..." value="${esc(s.q)}" autocomplete="off" enterkeyhint="search">
      </div>
      <div class="chip-row" id="stockChips">${stockChipsHtml()}</div>
      <div class="card list-card" id="stockList">${stockRowsHtml()}</div>
      <div id="stockMoreWrap">${stockMoreHtml()}</div>
    `;
    bindStockSearch();
  }

  function bindStockSearch() {
    const input = document.getElementById('stockSearch');
    if (!input) return;
    input.oninput = () => {
      clearTimeout(state.stock.debounce);
      state.stock.debounce = setTimeout(() => runStockSearch(input.value), 380);
    };
    input.onkeydown = (e) => {
      if (e.key === 'Enter') {
        e.preventDefault();
        clearTimeout(state.stock.debounce);
        input.blur();
        runStockSearch(input.value);
      }
    };
  }

  async function runStockSearch(val) {
    const s = state.stock;
    const q = String(val === undefined || val === null ? '' : val).trim();
    if (q === s.q.trim() && q === (s.loadedKey.q || '') && s.filter === (s.loadedKey.filter || 'all')) return;
    s.q = q;
    const listEl = document.getElementById('stockList');
    if (listEl) listEl.innerHTML = '<div class="empty-inline">جاري البحث...</div>';
    const moreEl = document.getElementById('stockMoreWrap');
    if (moreEl) moreEl.innerHTML = '';
    await loadStock({ preserveUI: true });
  }

  function setStockFilter(filter) {
    const s = state.stock;
    if (s.filter === filter) return;
    s.filter = filter;
    const chipsEl = document.getElementById('stockChips');
    if (chipsEl) chipsEl.innerHTML = stockChipsHtml();
    const listEl = document.getElementById('stockList');
    if (listEl) listEl.innerHTML = '<div class="empty-inline">جاري التحميل...</div>';
    const moreEl = document.getElementById('stockMoreWrap');
    if (moreEl) moreEl.innerHTML = '';
    loadStock({ preserveUI: true });
  }

  async function loadMoreStock() {
    const s = state.stock;
    if (s.loadingMore || !s.hasMore) return;
    s.loadingMore = true;
    updateStockMore();
    try {
      const res = await API.getCached(stockQuery(s.rows.length));
      if (state.screen !== 'stock') return;
      const seen = new Set(s.rows.map(r => r.id));
      for (const r of (res.data.rows || [])) if (!seen.has(r.id)) s.rows.push(r);
      s.total = res.data.total || s.total;
      s.hasMore = s.rows.length < s.total;
      if (res.stale) { state.stale = true; state.cachedAt = state.cachedAt || res.cachedAt; updateBanners(); }
      updateStockResults();
    } catch (e) {
      toast(e instanceof API.NetworkError ? 'مفيش اتصال بالسيرفر' : (e.message || 'تعذر تحميل المزيد'), 'error');
    } finally {
      s.loadingMore = false;
      if (state.screen === 'stock') updateStockMore();
    }
  }

  // ===== Cash =====
  async function loadCash(opts) {
    opts = opts || {};
    const seq = ++state.seq;
    if (!opts.silent) {
      state.stale = false; state.cachedAt = 0;
      $('#content').innerHTML = skeleton();
      updateBanners();
    }
    try {
      const res = await API.getCached('/api/cash');
      if (seq !== state.seq) return;
      state.cash = res.data;
      applyStaleFlag(res);
      renderCash();
      updateBanners();
    } catch (e) {
      if (seq !== state.seq) return;
      handleError(e, opts, seq);
    }
  }

  function renderCash() {
    const c = state.cash;
    if (!c) return;
    const b = c.balances;
    const today = c.today || { drawer: {}, treasury: {} };
    const netCls = v => Number(v) > 0 ? 'green' : Number(v) < 0 ? 'red' : '';

    const rows = (c.recent || []).length ? c.recent.map(m => {
      let ico = '🔐';
      if (m.source === 'drawer') {
        ico = m.drawer_type === 'نقدي' ? '💵' : String(m.drawer_type || '').includes('فودافون') ? '📱' : '🏦';
      }
      const positive = Number(m.amount) > 0;
      const srcLabel = m.source === 'treasury' ? 'الخزنة' : (m.drawer_type || 'الدرج');
      const sub = [m.user_name, fmtDateTime(m.created_at), srcLabel].filter(Boolean).join(' · ');
      return `<div class="list-row">
        <div class="inv-icon" style="background:#eef1f5">${ico}</div>
        <div class="grow">
          <div class="row-title">${esc(m.reason || (positive ? 'إيداع' : 'سحب'))}</div>
          <div class="row-sub">${esc(sub)}</div>
        </div>
        <div class="row-end">
          <div class="row-amount ${positive ? 'green' : 'red'}">${signedMoney(m.amount)}</div>
          <span class="row-sub">الرصيد ${money(m.balance)}</span>
        </div>
      </div>`;
    }).join('') : '<div class="empty-inline">مفيش حركات مالية لسه</div>';

    const miniCard = (title, t) => `
      <div class="mini-card">
        <span class="mini-label">${title} — الصافي</span>
        <span class="mini-value ${netCls(t.net)}">${signedMoney(t.net || 0)}</span>
        <span class="mini-sub">داخل ${money(t.inflow || 0)}<br>خارج ${money(t.outflow || 0)}</span>
      </div>`;

    $('#content').innerHTML = `
      <div class="hero-card">
        <div class="hero-top">
          <span class="hero-label">إجمالي الكاش والخزينة</span>
          <span class="hero-date">${esc(fmtDay(c.date))}</span>
        </div>
        <div class="hero-value">${money(b.total)}</div>
        <div class="hero-sub">
          <div><span>${money(b.drawers_total)}</span><small>إجمالي الدرج</small></div>
          <div><span>${money(b.treasury)}</span><small>الخزنة</small></div>
        </div>
      </div>

      <div class="section-title">🏦 الأرصدة الحالية</div>
      <div class="stat-grid">
        <div class="stat-card"><span class="stat-label">💵 درج نقدي</span><span class="stat-value">${money(b.drawer_cash)}</span></div>
        <div class="stat-card"><span class="stat-label">📱 فودافون كاش</span><span class="stat-value">${money(b.drawer_vodafone)}</span></div>
        <div class="stat-card"><span class="stat-label">🏧 انستاباي</span><span class="stat-value">${money(b.drawer_instapay)}</span></div>
        <div class="stat-card"><span class="stat-label">🔐 الخزنة</span><span class="stat-value">${money(b.treasury)}</span></div>
      </div>

      <div class="section-title">📊 حركة النهاردة</div>
      <div class="two-col">
        ${miniCard('الدرج', today.drawer || {})}
        ${miniCard('الخزنة', today.treasury || {})}
      </div>

      <div class="section-title">🧾 آخر الحركات المالية</div>
      <div class="card list-card">${rows}</div>
    `;
  }

  // ===== Expenses =====
  async function loadExpenses(opts) {
    opts = opts || {};
    const seq = ++state.seq;
    const e = state.expenses;
    const { from, to } = expensesRange();
    if (!opts.silent) {
      state.stale = false; state.cachedAt = 0;
      $('#content').innerHTML = skeleton();
      updateBanners();
    }
    try {
      const res = await API.getCached(`/api/expenses?from=${from}&to=${to}&limit=200`);
      if (seq !== state.seq) return;
      e.rows = res.data.rows || [];
      e.total = res.data.total || 0;
      e.count = res.data.count || 0;
      e.from = res.data.from;
      e.to = res.data.to;
      applyStaleFlag(res);
      renderExpenses();
      updateBanners();
    } catch (err) {
      if (seq !== state.seq) return;
      handleError(err, opts, seq);
    }
  }

  function renderExpenses() {
    const e = state.expenses;
    const chips = [['today', 'النهاردة'], ['yesterday', 'أمس'], ['7', 'آخر 7 أيام'], ['30', 'آخر 30 يوم'], ['month', 'الشهر']];
    const rows = e.rows.length ? e.rows.map(x => `
      <div class="list-row">
        <div class="inv-icon" style="background:#fce8e6;color:#b3261e">💸</div>
        <div class="grow">
          <div class="row-title">${esc(x.description || 'مصروف')}</div>
          <div class="row-sub">${esc(x.category || 'عام')}${x.user_name ? ' · ' + esc(x.user_name) : ''} · ${esc(fmtDateTime(x.created_at))}</div>
        </div>
        <div class="row-amount red">${money(x.amount)}</div>
      </div>`).join('') : '<div class="empty-inline">مفيش مصروفات في الفترة دي</div>';

    $('#content').innerHTML = `
      <div class="chip-row">${chips.map(([key, label]) =>
        `<button class="chip ${e.period === key ? 'active' : ''}" type="button" data-action="exp-range" data-range="${key}">${label}</button>`
      ).join('')}</div>

      <div class="hero-card" style="background:linear-gradient(135deg,#d93025,#a50e0e);box-shadow:0 8px 22px rgba(217,48,37,.25)">
        <div class="hero-top">
          <span class="hero-label">إجمالي المصروفات</span>
          <span class="hero-date">${esc(rangeText(e.from, e.to))}</span>
        </div>
        <div class="hero-value">${money(e.total)}</div>
        <div class="hero-sub" style="margin-bottom:0">
          <div><span>${fmtNum(e.count, 0)}</span><small>مصروف</small></div>
          <div><span>${money(e.count ? e.total / e.count : 0)}</span><small>متوسط المصروف</small></div>
        </div>
      </div>

      <div class="section-title">🧾 قائمة المصروفات</div>
      <div class="card list-card">${rows}</div>
      ${e.count > e.rows.length ? `<div class="empty-inline">بيتعرض أول ${fmtNum(e.rows.length, 0)} مصروف من أصل ${fmtNum(e.count, 0)}</div>` : ''}
    `;
  }

  function setExpensesPeriod(period) {
    state.expenses.period = period;
    loadExpenses({});
  }

  // ===== Shifts =====
  async function loadShifts(opts) {
    opts = opts || {};
    const seq = ++state.seq;
    if (!opts.silent) {
      state.stale = false; state.cachedAt = 0;
      $('#content').innerHTML = skeleton();
      updateBanners();
    }
    try {
      const res = await API.getCached('/api/shifts');
      if (seq !== state.seq) return;
      state.shifts = res.data;
      applyStaleFlag(res);
      renderShifts();
      updateBanners();
    } catch (e) {
      if (seq !== state.seq) return;
      handleError(e, opts, seq);
    }
  }

  function renderShifts() {
    const data = state.shifts || { active: null, shifts: [] };
    const active = data.active;
    const closed = (data.shifts || []).filter(s => !active || s.id !== active.id);

    const activeCard = active ? `
      <button class="card clickable" type="button" data-action="open-shift" data-id="${active.id}">
        <div class="card-head">
          <h3>🕒 الوردية الحالية</h3>
          <span class="badge green">مفتوحة · ${esc(fmtDuration(active.duration_minutes))}</span>
        </div>
        <div class="kv"><span class="k">الكاشير</span><span class="v">${esc(active.user_name || '')}</span></div>
        <div class="kv"><span class="k">وقت البداية</span><span class="v">${esc(fmtDateTime(active.start_time))}</span></div>
        <div class="kv"><span class="k">المبيعات</span><span class="v">${money(active.totals.total)} (${fmtNum(active.totals.count, 0)} فاتورة)</span></div>
        <div class="kv"><span class="k">المصروفات</span><span class="v red">${money(active.totals.expenses)}</span></div>
        <div class="kv"><span class="k">صافي الربح</span><span class="v ${profitClass(active.totals.netProfit)}">${money(active.totals.netProfit)}</span></div>
        <div class="shift-stats">
          <div><small>المبيعات</small><b>${money(active.totals.total)}</b></div>
          <div><small>ربح المبيعات</small><b>${money(active.totals.profit)}</b></div>
          <div><small>آجل / ديون</small><b class="${active.totals.remaining > 0 ? 'red' : ''}">${money(active.totals.remaining)}</b></div>
        </div>
        <div class="row-sub" style="text-align:center;margin-top:8px">اضغط لعرض كل التفاصيل</div>
      </button>` : `
      <div class="card">
        <div class="card-head" style="margin-bottom:0">
          <h3>🕒 الوردية الحالية</h3>
          <span class="badge gray">مفيش وردية مفتوحة</span>
        </div>
      </div>`;

    const closedRows = closed.length ? closed.map(sh => `
      <button class="list-row press" type="button" data-action="open-shift" data-id="${sh.id}">
        <div class="inv-icon" style="background:#eef1f5;color:#5f6368">🕒</div>
        <div class="grow">
          <div class="row-title">${esc(sh.user_name || '')} <span class="badge gray">${esc(sh.status === 'closed' ? 'مقفولة' : (sh.status || ''))}</span></div>
          <div class="row-sub">${esc(fmtDateTime(sh.start_time))} · ${esc(fmtDuration(sh.duration_minutes))}</div>
        </div>
        <div class="row-end">
          <div class="row-amount">${money(sh.totals.total)}</div>
          <span class="row-sub">${fmtNum(sh.totals.count, 0)} فاتورة</span>
        </div>
      </button>`).join('') : '<div class="empty-inline">مفيش ورديات سابقة</div>';

    $('#content').innerHTML = `
      ${activeCard}
      <div class="section-title">📋 الورديات السابقة (${fmtNum(closed.length, 0)})</div>
      <div class="card list-card">${closedRows}</div>
    `;
  }

  // ===== Attendance =====
  async function loadAttendance(opts) {
    opts = opts || {};
    const seq = ++state.seq;
    const a = state.attendance;
    let qs = 'limit=100';
    if (a.mode === 'today') qs += '&date=' + localDay();
    else if (a.mode === 'week') qs += '&from=' + addDays(localDay(), -6);
    if (!opts.silent) {
      state.stale = false; state.cachedAt = 0;
      $('#content').innerHTML = skeleton();
      updateBanners();
    }
    try {
      const res = await API.getCached('/api/attendance?' + qs);
      if (seq !== state.seq) return;
      a.rows = res.data.rows || [];
      a.summary = res.data.summary || {};
      a.today = res.data.today;
      applyStaleFlag(res);
      renderAttendance();
      updateBanners();
    } catch (e) {
      if (seq !== state.seq) return;
      handleError(e, opts, seq);
    }
  }

  function renderAttendance() {
    const a = state.attendance;
    const sum = a.summary || {};
    const chips = [['today', 'النهاردة'], ['week', 'آخر 7 أيام'], ['all', 'الكل']];
    const rows = a.rows.length ? a.rows.map(r => {
      let badge, bcls;
      if (r.live || r.status === 'present') { badge = 'داخل دلوقتي'; bcls = 'green'; }
      else if (r.status === 'missing_checkout') { badge = 'مفيش خروج'; bcls = 'amber'; }
      else { badge = 'انصرف'; bcls = 'gray'; }
      const initial = String(r.user_name || '؟').trim().charAt(0) || '؟';
      const times = r.check_out ? `${fmtTime(r.check_in)} ← ${fmtTime(r.check_out)}` : `دخول ${fmtTime(r.check_in)}`;
      return `<div class="list-row">
        <div class="avatar-sm">${esc(initial)}</div>
        <div class="grow">
          <div class="row-title">${esc(r.user_name || '')}</div>
          <div class="row-sub">${esc(fmtDay(r.work_date))} · ${esc(times)}</div>
        </div>
        <div class="row-end">
          <div class="row-amount">${esc(fmtDuration(r.duration_minutes))}</div>
          <span class="badge ${bcls}">${badge}</span>
        </div>
      </div>`;
    }).join('') : '<div class="empty-inline">مفيش سجلات حضور في الفترة دي</div>';

    $('#content').innerHTML = `
      <div class="stat-grid">
        <div class="stat-card">
          <span class="stat-label">حضور النهاردة</span>
          <span class="stat-value">${fmtNum(sum.present, 0)}</span>
          <span class="stat-sub">من ${fmtNum(sum.activeUsers, 0)} موظف نشط</span>
        </div>
        <div class="stat-card">
          <span class="stat-label">داخل دلوقتي</span>
          <span class="stat-value green">${fmtNum(sum.open, 0)}</span>
          <span class="stat-sub">لسه مسجلش خروج</span>
        </div>
        <div class="stat-card">
          <span class="stat-label">إجمالي ساعات اليوم</span>
          <span class="stat-value">${esc(fmtDuration(sum.totalMinutes || 0))}</span>
        </div>
        <div class="stat-card">
          <span class="stat-label">تاريخ اليوم</span>
          <span class="stat-value" style="font-size:14px;line-height:1.9">${esc(fmtDay(sum.date || localDay()))}</span>
        </div>
      </div>

      <div class="chip-row">${chips.map(([key, label]) =>
        `<button class="chip ${a.mode === key ? 'active' : ''}" type="button" data-action="att-mode" data-mode="${key}">${label}</button>`
      ).join('')}</div>

      <div class="card list-card">${rows}</div>
    `;
  }

  function setAttendanceMode(mode) {
    state.attendance.mode = mode;
    loadAttendance({});
  }

  // ===== More =====
  function renderMore() {
    $('#content').innerHTML = `
      <div class="menu-grid">
        <button class="menu-card" type="button" data-action="go-expenses">
          <span class="menu-emoji">💸</span>
          <span class="menu-title">المصروفات</span>
          <span class="menu-sub">مصروفات الفترة وإجماليها</span>
        </button>
        <button class="menu-card" type="button" data-action="go-shifts">
          <span class="menu-emoji">🕒</span>
          <span class="menu-title">الورديات</span>
          <span class="menu-sub">الوردية الشغالة والسابقة</span>
        </button>
        <button class="menu-card" type="button" data-action="go-attendance">
          <span class="menu-emoji">🧑‍💼</span>
          <span class="menu-title">الحضور والانصراف</span>
          <span class="menu-sub">سجل حضور الموظفين</span>
        </button>
        <button class="menu-card" type="button" data-action="go-settings">
          <span class="menu-emoji">⚙️</span>
          <span class="menu-title">الإعدادات</span>
          <span class="menu-sub">السيرفر والحساب والبيانات</span>
        </button>
      </div>
      <div class="card" style="margin-top:12px">
        <div class="card-head" style="margin-bottom:4px">
          <h3>ℹ️ عن التطبيق</h3>
          <span class="badge blue">قراءة فقط</span>
        </div>
        <div class="row-sub" style="white-space:normal;line-height:1.85">
          التطبيق ده لمتابعة الكاشير من الموبايل. البيانات بتتحدث تلقائياً كل دقيقة، ولو الكمبيوتر مش متصل بتظهر آخر بيانات محفوظة.
        </div>
      </div>
    `;
  }

  // ===== Settings =====
  function renderSettings() {
    if (!state.user) return;
    const stats = API.cacheStats();
    const last = state.stale && state.cachedAt ? state.cachedAt : state.lastRefresh;
    $('#content').innerHTML = `
      <div class="card">
        <div class="card-head"><h3>👤 الحساب</h3><span class="badge green">مدير</span></div>
        <div class="kv"><span class="k">الاسم</span><span class="v">${esc(state.user.full_name)}</span></div>
        <div class="kv"><span class="k">اسم المستخدم</span><span class="v" dir="ltr">${esc(state.user.username)}</span></div>
        <div class="kv"><span class="k">المحل</span><span class="v">${esc(state.shop.name || '')}</span></div>
      </div>

      <div class="card">
        <div class="card-head"><h3>🌐 السيرفر</h3></div>
        <div class="field" style="margin-bottom:8px">
          <label for="settingsServerUrl">عنوان السيرفر الحالي</label>
          <input type="url" id="settingsServerUrl" dir="ltr" value="${esc(API.serverUrl)}" autocomplete="off" spellcheck="false">
          <div class="hint">لو غيّرت العنوان هتحتاج تسجل دخول تاني.</div>
        </div>
        <button class="btn btn-outline btn-block" type="button" data-action="change-server">حفظ وتغيير السيرفر</button>
      </div>

      <div class="card">
        <div class="card-head"><h3>💾 البيانات المحفوظة</h3><span class="badge gray">${fmtNum(stats.count, 0)} عنصر</span></div>
        <div class="kv"><span class="k">آخر تحديث</span><span class="v">${last ? esc(fmtDateTime(new Date(last).toISOString())) : '—'}</span></div>
        <div class="kv"><span class="k">حجم البيانات</span><span class="v">${fmtNum(stats.kb, 0)} ك.ب</span></div>
        <div class="kv"><span class="k">التحديث التلقائي</span><span class="v">كل دقيقة</span></div>
        <div style="display:flex;gap:8px;margin-top:10px">
          <button class="btn btn-primary" style="flex:1" type="button" data-action="refresh-now">🔄 تحديث الآن</button>
          <button class="btn btn-outline" style="flex:1" type="button" data-action="clear-cache">🧹 مسح الكاش</button>
        </div>
      </div>

      <div class="card">
        <div class="card-head"><h3>📱 عن التطبيق</h3></div>
        <div class="kv"><span class="k">الإصدار</span><span class="v">1.0.0</span></div>
        <div class="kv"><span class="k">الاتصال</span><span class="v">Tailscale · قراءة فقط</span></div>
        <div class="row-sub" style="white-space:normal;line-height:1.85;margin-top:6px">
          لازم برنامج الكاشير على الكمبيوتر يفضل شغال ومتصل بالإنترنت، والكمبيوتر والتليفون يكونوا داخلين بنفس حساب Tailscale.
        </div>
      </div>

      <button class="btn btn-danger btn-block" type="button" data-action="logout">🚪 تسجيل الخروج</button>
    `;
  }

  async function changeServer() {
    const input = document.getElementById('settingsServerUrl');
    const url = API.normalizeServerUrl(input ? input.value : '');
    if (!url || !/^https?:\/\/[^\s/]+/i.test(url)) {
      toast('اكتب عنوان سيرفر صحيح', 'error'); return;
    }
    if (url === API.serverUrl) { toast('ده نفس العنوان الحالي'); return; }
    const ok = await confirmDialog('تغيير السيرفر هيسجل خروجك ويمسح البيانات المحفوظة. تكمل؟', 'تغيير', true);
    if (!ok) return;
    try { localStorage.setItem(LS.server, url); } catch (e) {}
    API.serverUrl = url;
    await doLogout(false);
  }

  async function clearCacheConfirm() {
    const ok = await confirmDialog('مسح البيانات المحفوظة؟ لو الكمبيوتر مش متصل مش هتعرف تشوف حاجة لحد ما تتصل تاني.', 'مسح', true);
    if (!ok) return;
    API.clearCache();
    renderSettings();
    toast('تم مسح البيانات المحفوظة', 'success');
  }

  async function logoutConfirm() {
    const ok = await confirmDialog('تسجيل الخروج من التطبيق؟', 'خروج', true);
    if (!ok) return;
    await doLogout(true);
    toast('تم تسجيل الخروج', 'success');
  }

  async function doLogout(callApi) {
    if (callApi) {
      try { await API.request('POST', '/api/auth/logout', { body: {}, timeout: 4000, noUnauthorized: true }); } catch (e) {}
    }
    await clearToken();
    API.token = '';
    state.user = null;
    try {
      localStorage.removeItem(LS.user);
      localStorage.removeItem(LS.shop);
    } catch (e) {}
    API.clearCache();
    stopAutoRefresh();
    destroyChart();
    closeModal();
    showLogin();
  }

  // ===== Modals =====
  function showSheet(bodyHtml, title) {
    const root = $('#modalRoot');
    root.innerHTML = `<div class="modal-overlay" id="sheetOverlay">
      <div class="modal-sheet" role="dialog" aria-modal="true">
        <div class="modal-head">
          <div class="modal-title">${esc(title)}</div>
          <button class="modal-close" type="button" data-action="close-modal" aria-label="إغلاق">✕</button>
        </div>
        <div class="modal-body">${bodyHtml}</div>
      </div>
    </div>`;
    state.modalOpen = true;
  }

  function closeModal() {
    state.modalSeq++;
    state.modalOpen = false;
    const root = $('#modalRoot');
    if (root) root.innerHTML = '';
  }

  function confirmDialog(message, confirmText, danger) {
    return new Promise(resolve => {
      const root = $('#modalRoot');
      root.innerHTML = `<div class="modal-overlay" id="confirmOverlay">
        <div class="modal-sheet small" role="alertdialog" aria-modal="true">
          <div class="modal-body" style="text-align:center;padding-top:24px">
            <div style="font-size:34px;margin-bottom:8px">${danger ? '⚠️' : '❓'}</div>
            <div style="font-size:13.5px;font-weight:600;line-height:1.85">${esc(message)}</div>
          </div>
          <div class="modal-actions">
            <button class="btn btn-ghost" type="button" id="confirmNo">إلغاء</button>
            <button class="btn ${danger ? 'btn-danger-solid' : 'btn-primary'}" type="button" id="confirmYes">${esc(confirmText || 'تأكيد')}</button>
          </div>
        </div>
      </div>`;
      state.modalOpen = true;
      const done = v => {
        if (!state.modalOpen) return;
        state.modalOpen = false;
        root.innerHTML = '';
        resolve(v);
      };
      $('#confirmNo').onclick = () => done(false);
      $('#confirmYes').onclick = () => done(true);
      $('#confirmOverlay').addEventListener('click', e => { if (e.target.id === 'confirmOverlay') done(false); });
    });
  }

  async function openSaleModal(id) {
    const mseq = ++state.modalSeq;
    showSheet('<div class="empty-inline">جاري تحميل الفاتورة...</div>', 'تفاصيل الفاتورة');
    try {
      const res = await API.getCached('/api/sales/' + id);
      if (mseq !== state.modalSeq || !state.modalOpen) return;
      renderSaleSheet(res.data, res.stale);
    } catch (e) {
      if (mseq !== state.modalSeq || !state.modalOpen) return;
      const msg = e instanceof API.NetworkError
        ? 'مفيش اتصال والفاتورة دي مش محفوظة على التليفون'
        : (e.message || 'تعذر تحميل الفاتورة');
      showSheet(`<div class="empty-inline">${esc(msg)}</div>`, 'تفاصيل الفاتورة');
    }
  }

  function renderSaleSheet(s, stale) {
    const items = s.items || [];
    const bd = s.payment_breakdown && typeof s.payment_breakdown === 'object'
      ? Object.entries(s.payment_breakdown).filter(([k, v]) => Number(v) > 0) : [];
    const itemsProfit = items.reduce((a, it) => a + (Number(it.profit) || 0), 0);

    const itemsHtml = items.length ? items.map(it => `
      <div class="item-line">
        <div class="grow">
          <div class="item-name">${esc(it.product_name)}</div>
          <div class="item-meta">${fmtNum(it.quantity, 3)} ${esc(it.unit || '')} × ${money(it.price)} · ربح ${money(it.profit)}</div>
        </div>
        <div class="item-total">${money(it.total)}</div>
      </div>`).join('') : '<div class="empty-inline">مفيش أصناف</div>';

    showSheet(`
      ${stale ? '<div class="banner-inline amber">⚠️ دي نسخة محفوظة — مش متصل بالسيرفر دلوقتي</div>' : ''}
      ${Number(s.returns_amount) > 0 ? `<div class="banner-inline amber">↩️ فيه مرتجع على الفاتورة دي بقيمة ${money(s.returns_amount)}</div>` : ''}
      <div class="kv"><span class="k">رقم الفاتورة</span><span class="v">${esc(s.invoice_number)}</span></div>
      <div class="kv"><span class="k">التاريخ</span><span class="v">${esc(fmtDateTime(s.created_at))}</span></div>
      <div class="kv"><span class="k">العميل</span><span class="v">${esc(s.customer_name || 'عميل عام')}</span></div>
      <div class="kv"><span class="k">الكاشير</span><span class="v">${esc(s.user_name || '—')}</span></div>
      <div class="kv"><span class="k">طريقة الدفع</span><span class="v">${esc(payLabel(s.payment_method))}</span></div>
      <div class="kv"><span class="k">نوع البيع</span><span class="v">${esc(SALE_TYPE_LABELS[s.sale_type] || s.sale_type || 'تجزئة')}</span></div>
      ${bd.length ? `<div class="kv"><span class="k">تفاصيل الدفع</span><span class="v">${bd.map(([k, v]) => `${esc(payLabel(k))}: ${money(v)}`).join(' · ')}</span></div>` : ''}

      <div class="sheet-section-title">🛒 الأصناف (${fmtNum(items.length, 0)})</div>
      <div>${itemsHtml}</div>

      <div class="sheet-section-title">💰 الإجماليات</div>
      <div class="kv"><span class="k">إجمالي الأصناف</span><span class="v">${money(s.total_amount)}</span></div>
      <div class="kv"><span class="k">الخصم</span><span class="v">${Number(s.discount) > 0 ? '- ' + money(s.discount) : money(0)}</span></div>
      <div class="kv"><span class="k">الصافي</span><span class="v blue" style="font-size:15px">${money(s.net_amount)}</span></div>
      <div class="kv"><span class="k">المدفوع</span><span class="v green">${money(s.paid_amount)}</span></div>
      <div class="kv"><span class="k">المتبقي</span><span class="v ${Number(s.remaining_amount) > 0 ? 'red' : ''}">${money(s.remaining_amount)}</span></div>
      ${Number(s.returns_amount) > 0 ? `<div class="kv"><span class="k">المرتجع</span><span class="v red">${money(s.returns_amount)}</span></div>` : ''}
      <div class="kv"><span class="k">ربح الأصناف</span><span class="v ${profitClass(itemsProfit)}">${money(itemsProfit)}</span></div>
    `, 'فاتورة ' + (s.invoice_number || ''));
  }

  function findShift(id) {
    const data = state.shifts;
    if (!data) return null;
    if (data.active && data.active.id === id) return data.active;
    return (data.shifts || []).find(x => x.id === id) || null;
  }

  function openShiftModal(id) {
    const sh = findShift(id);
    if (!sh) { toast('الوردية مش موجودة في البيانات الحالية', 'error'); return; }
    state.modalSeq++;
    const t = sh.totals || {};
    const isOpen = sh.status === 'open';
    showSheet(`
      <div class="card" style="background:#f8f9fb;box-shadow:none;margin-bottom:10px">
        <div class="card-head" style="margin-bottom:4px">
          <h3>${esc(sh.user_name || '')}</h3>
          <span class="badge ${isOpen ? 'green' : 'gray'}">${isOpen ? 'مفتوحة' : 'مقفولة'}</span>
        </div>
        <div class="kv"><span class="k">البداية</span><span class="v">${esc(fmtDateTime(sh.start_time))}</span></div>
        <div class="kv"><span class="k">النهاية</span><span class="v">${sh.end_time ? esc(fmtDateTime(sh.end_time)) : 'لسه شغالة'}</span></div>
        <div class="kv"><span class="k">المدة</span><span class="v">${esc(fmtDuration(sh.duration_minutes))}</span></div>
      </div>

      <div class="sheet-section-title">💰 الحسابات</div>
      <div class="kv"><span class="k">عدد الفواتير</span><span class="v">${fmtNum(t.count || 0, 0)}</span></div>
      <div class="kv"><span class="k">إجمالي المبيعات</span><span class="v">${money(t.total)}</span></div>
      ${t.discount !== undefined ? `<div class="kv"><span class="k">الخصم</span><span class="v">${money(t.discount)}</span></div>` : ''}
      <div class="kv"><span class="k">المدفوع</span><span class="v">${money(t.paid)}</span></div>
      <div class="kv"><span class="k">المتبقي (آجل)</span><span class="v ${Number(t.remaining) > 0 ? 'red' : ''}">${money(t.remaining)}</span></div>
      <div class="kv"><span class="k">تكلفة المبيعات</span><span class="v">${money(t.cost)}</span></div>
      <div class="kv"><span class="k">ربح المبيعات</span><span class="v ${profitClass(t.profit)}">${money(t.profit)}</span></div>
      <div class="kv"><span class="k">المصروفات</span><span class="v red">${money(t.expenses)}</span></div>
      <div class="kv"><span class="k">الديون</span><span class="v ${Number(t.debt) > 0 ? 'red' : ''}">${money(t.debt)}</span></div>
      ${t.paidDebt !== undefined ? `<div class="kv"><span class="k">تحصيل ديون</span><span class="v">${money(t.paidDebt)}</span></div>` : ''}
      <div class="kv" style="border-top:1px solid var(--line);margin-top:4px;padding-top:10px">
        <span class="k" style="font-weight:700;color:var(--text)">صافي الربح</span>
        <span class="v ${profitClass(t.netProfit)}" style="font-size:16px">${money(t.netProfit)}</span>
      </div>
      ${sh.notes ? `<div class="sheet-section-title">📝 ملاحظات</div><div class="row-sub" style="white-space:normal;line-height:1.85">${esc(sh.notes)}</div>` : ''}
    `, 'تفاصيل الوردية #' + sh.id);
  }

  // ===== Login / auth =====
  function setLoginError(msg) {
    const el = $('#loginError');
    if (!el) return;
    if (!msg) { el.textContent = ''; el.classList.add('hidden'); }
    else { el.textContent = msg; el.classList.remove('hidden'); }
  }

  function showLogin(errorMsg) {
    closeModal();
    destroyChart();
    state.seq++;
    state.user = null;
    $('#mainApp').classList.add('hidden');
    $('#loginScreen').classList.remove('hidden');
    try {
      $('#loginServer').value = localStorage.getItem(LS.server) || '';
      $('#loginUser').value = localStorage.getItem(LS.lastUser) || '';
    } catch (e) {}
    $('#loginPass').value = '';
    $('#loginPass').type = 'password';
    const eye = $('#togglePass');
    if (eye) eye.textContent = '👁️';
    setLoginError(errorMsg || '');
    const btn = $('#loginBtn');
    if (btn) { btn.disabled = false; btn.textContent = 'تسجيل الدخول'; }
    try { window.scrollTo(0, 0); } catch (e) {}
    setTimeout(() => {
      const srv = $('#loginServer'), usr = $('#loginUser'), pass = $('#loginPass');
      if (srv && !srv.value) srv.focus();
      else if (usr && !usr.value) usr.focus();
      else if (pass) pass.focus();
    }, 220);
  }

  async function handleLoginSubmit(e) {
    if (e) e.preventDefault();
    const rawServer = $('#loginServer').value;
    const username = $('#loginUser').value.trim();
    const password = $('#loginPass').value;
    const url = API.normalizeServerUrl(rawServer);
    if (!url || !/^https?:\/\/[^\s/]+/i.test(url)) {
      setLoginError('اكتب عنوان السيرفر صح، مثال: https://my-pc.tailxxxx.ts.net');
      return;
    }
    if (!username || !password) {
      setLoginError('اكتب اسم المستخدم وكلمة المرور');
      return;
    }
    setLoginError('');
    const btn = $('#loginBtn');
    btn.disabled = true;
    btn.textContent = 'جاري تسجيل الدخول...';
    API.serverUrl = url;
    API.token = '';
    try {
      const res = await API.request('POST', '/api/auth/login', {
        body: { username, password, device: deviceName() },
        noUnauthorized: true,
        timeout: 12000
      });
      let prevServer = '';
      try { prevServer = API.normalizeServerUrl(localStorage.getItem(LS.server) || ''); } catch (e) {}
      if (prevServer !== url) API.clearCache();
      await saveToken(res.token);
      API.token = res.token;
      state.user = res.user;
      state.shop = res.shop || state.shop;
      try {
        localStorage.setItem(LS.server, url);
        localStorage.setItem(LS.lastUser, username);
        localStorage.setItem(LS.user, JSON.stringify(state.user));
        localStorage.setItem(LS.shop, JSON.stringify(state.shop));
      } catch (e) {}
      enterApp();
    } catch (ex) {
      let msg = 'تعذر تسجيل الدخول';
      if (ex instanceof API.NetworkError) {
        msg = 'تعذر الاتصال بالسيرفر. اتأكد من العنوان، وإن الكمبيوتر شغال ومتصل بـ Tailscale، وإن نت التليفون شغال.';
      } else if (ex instanceof API.ApiError) {
        if (ex.status === 401) msg = 'اسم المستخدم أو كلمة المرور غير صحيحة';
        else if (ex.status === 403) msg = 'التطبيق ده للمدير فقط';
        else msg = ex.message || msg;
      }
      setLoginError(msg);
      btn.disabled = false;
      btn.textContent = 'تسجيل الدخول';
    }
  }

  function enterApp() {
    closeModal();
    setLoginError('');
    $('#loginScreen').classList.add('hidden');
    $('#mainApp').classList.remove('hidden');
    state.screen = 'home';
    state.stale = false;
    state.cachedAt = 0;
    updateHeader();
    updateBanners();
    startAutoRefresh();
    navigate('home');
  }

  async function onUnauthorized() {
    if (!state.user) return;
    state.user = null;
    stopAutoRefresh();
    await clearToken();
    API.token = '';
    try { localStorage.removeItem(LS.user); } catch (e) {}
    showLogin('انتهت الجلسة — سجل دخول تاني');
    toast('انتهت الجلسة', 'error');
  }

  // ===== Event wiring =====
  function onContentClick(e) {
    const el = e.target.closest('[data-action]');
    if (!el) return;
    const action = el.dataset.action;
    switch (action) {
      case 'retry': loadCurrent({}); break;
      case 'go-sales': navigate('sales'); break;
      case 'go-stock': navigate('stock'); break;
      case 'go-cash': navigate('cash'); break;
      case 'go-expenses': navigate('expenses'); break;
      case 'go-shifts': navigate('shifts'); break;
      case 'go-attendance': navigate('attendance'); break;
      case 'go-settings': navigate('settings'); break;
      case 'open-sale': openSaleModal(Number(el.dataset.id)); break;
      case 'open-shift': openShiftModal(Number(el.dataset.id)); break;
      case 'close-modal': closeModal(); break;
      case 'sales-range': setSalesPeriod(el.dataset.range); break;
      case 'sales-apply-custom': applySalesCustom(); break;
      case 'sales-more': loadMoreSales(); break;
      case 'stock-filter': setStockFilter(el.dataset.filter); break;
      case 'stock-more': loadMoreStock(); break;
      case 'exp-range': setExpensesPeriod(el.dataset.range); break;
      case 'att-mode': setAttendanceMode(el.dataset.mode); break;
      case 'change-server': changeServer(); break;
      case 'refresh-now': manualRefresh(true); break;
      case 'clear-cache': clearCacheConfirm(); break;
      case 'logout': logoutConfirm(); break;
    }
  }

  function onModalClick(e) {
    if (e.target && e.target.classList && e.target.classList.contains('modal-overlay')) {
      closeModal();
      return;
    }
    const el = e.target.closest ? e.target.closest('[data-action]') : null;
    if (el && el.dataset.action === 'close-modal') closeModal();
  }

  function bindStaticHandlers() {
    $('#loginForm').addEventListener('submit', handleLoginSubmit);
    $('#togglePass').addEventListener('click', () => {
      const p = $('#loginPass');
      p.type = p.type === 'password' ? 'text' : 'password';
      $('#togglePass').textContent = p.type === 'password' ? '👁️' : '🙈';
    });
    $('#refreshBtn').addEventListener('click', () => manualRefresh(false));
    $('#backBtn').addEventListener('click', goBack);
    document.querySelectorAll('.nav-item').forEach(btn => {
      btn.addEventListener('click', () => {
        const target = btn.dataset.nav;
        if (target === state.screen) {
          try { window.scrollTo({ top: 0, behavior: 'smooth' }); } catch (e) { window.scrollTo(0, 0); }
          if (target !== 'more' && target !== 'settings') manualRefresh(false);
          return;
        }
        navigate(target);
      });
    });
    $('#content').addEventListener('click', onContentClick);
    $('#modalRoot').addEventListener('click', onModalClick);

    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState !== 'visible' || !state.user) return;
      if (Date.now() - state.lastRefresh > 30000) silentRefresh();
    });
    window.addEventListener('online', () => { if (state.user) silentRefresh(); });
  }

  function setupNative() {
    if (!isNative()) return;
    try {
      const App = window.capacitorApp && window.capacitorApp.App;
      if (App) {
        App.addListener('backButton', () => goBack());
        App.addListener('appStateChange', (st) => {
          if (st && st.isActive && state.user && Date.now() - state.lastRefresh > 30000) silentRefresh();
        });
      }
    } catch (e) {}
    try {
      const SB = window.capacitorStatusBar && window.capacitorStatusBar.StatusBar;
      if (SB) {
        SB.setStyle({ style: 'DARK' });
        SB.setBackgroundColor({ color: '#1a73e8' });
      }
    } catch (e) {}
  }

  function parseJson(raw) {
    if (!raw) return null;
    try { const v = JSON.parse(raw); return v && typeof v === 'object' ? v : null; } catch (e) { return null; }
  }

  // ===== Boot =====
  async function boot() {
    setupNative();
    bindStaticHandlers();
    API.onUnauthorized = onUnauthorized;
    try {
      API.serverUrl = API.normalizeServerUrl(localStorage.getItem(LS.server) || '');
      const savedUser = parseJson(localStorage.getItem(LS.user));
      const savedShop = parseJson(localStorage.getItem(LS.shop));
      if (savedShop) state.shop = savedShop;
      const token = await loadToken();
      if (!token || !API.serverUrl || !savedUser) {
        showLogin();
        return;
      }
      API.token = token;
      state.user = savedUser;
      $('#loginScreen').classList.add('hidden');
      $('#mainApp').classList.remove('hidden');
      updateHeader();
      updateBanners();
      startAutoRefresh();

      let sessionOk = true;
      try {
        const me = await API.request('GET', '/api/me', { timeout: 8000, noUnauthorized: true });
        state.user = me.user;
        state.shop = me.shop || state.shop;
        try {
          localStorage.setItem(LS.user, JSON.stringify(state.user));
          localStorage.setItem(LS.shop, JSON.stringify(state.shop));
        } catch (e) {}
        updateHeader();
      } catch (e) {
        if (e instanceof API.ApiError && (e.status === 401 || e.status === 403)) {
          sessionOk = false;
          await clearToken();
          API.token = '';
          state.user = null;
          try { localStorage.removeItem(LS.user); } catch (err) {}
          stopAutoRefresh();
          showLogin(e.status === 403 ? 'التطبيق ده للمدير فقط' : 'انتهت الجلسة — سجل دخول تاني');
        }
        // NetworkError / server down: stay in the app and show cached data.
      }
      if (sessionOk && state.user) await navigate('home');
    } catch (e) {
      showLogin();
    }
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', boot);
  } else {
    boot();
  }
})();
