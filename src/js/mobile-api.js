// Read-only HTTP API for the Android monitoring app.
//
// The server listens on loopback (127.0.0.1) only. Tailscale Serve exposes it
// to the owner's private tailnet over HTTPS, so no router port is ever opened
// and nothing on the shop Wi-Fi or the public internet can reach it.
//
// Only /api/auth/login and /api/auth/logout write anything (session rows and
// the audit log). Every business endpoint is a GET and uses the read-only
// helpers below, so the phone can never change shop data.

const http = require('http');
const crypto = require('crypto');
const path = require('path');
const { execFile } = require('child_process');
const bcrypt = require('bcryptjs');
const db = require('./database');

const DEFAULT_PORT = 47800;
const HOST = '127.0.0.1';
const TOKEN_DAYS = 30;
const MAX_BODY_BYTES = 32 * 1024;

function envInt(name, fallback) {
  const raw = process.env[name];
  if (raw === undefined || raw === '') return fallback;
  const n = Number(raw);
  return Number.isFinite(n) ? n : fallback;
}
const MAX_LOGIN_ATTEMPTS = Math.max(1, envInt('CASHER_MOBILE_MAX_ATTEMPTS', 5));
const LOGIN_LOCK_MS = Math.max(1, envInt('CASHER_MOBILE_LOCK_MS', 60)) * 1000;

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

// ====== Small helpers ======

function pad2(n) { return String(n).padStart(2, '0'); }

// Calendar day used by the existing reports (sales/expenses/returns compare
// date(created_at) against a UTC YYYY-MM-DD) - kept identical so mobile numbers
// match what the owner sees in the desktop report page.
function utcToday() {
  return new Date().toISOString().slice(0, 10);
}

// Local calendar day, matching attendance.work_date and the cash logs, which
// SQLite writes with datetime('now','localtime').
function localDayString(d) {
  const dt = d || new Date();
  return `${dt.getFullYear()}-${pad2(dt.getMonth() + 1)}-${pad2(dt.getDate())}`;
}

function parseDay(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return null;
  const d = new Date(value + 'T00:00:00Z');
  if (isNaN(d.getTime()) || d.toISOString().slice(0, 10) !== value) return null;
  return value;
}

function shiftDay(day, delta) {
  const d = new Date(day + 'T00:00:00Z');
  d.setUTCDate(d.getUTCDate() + delta);
  return d.toISOString().slice(0, 10);
}

function money(n) {
  const v = Number(n);
  if (!Number.isFinite(v)) return 0;
  return Math.round((v + Number.EPSILON) * 100) / 100;
}
function round2(n) { return money(n); }

function clampInt(value, min, max, fallback) {
  const n = parseInt(value, 10);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}

// Sales, expenses and attendance timestamps are stored as naive UTC. Drawer,
// treasury and shift timestamps are stored as naive local time. The API hands
// the phone real ISO instants so it can render them in the phone's timezone.
function utcIso(s) {
  if (!s) return null;
  const str = String(s);
  if (/[zZ]$|[+-]\d{2}:?\d{2}$/.test(str)) {
    const d = new Date(str);
    return isNaN(d.getTime()) ? null : d.toISOString();
  }
  const d = new Date(str.replace(' ', 'T') + 'Z');
  return isNaN(d.getTime()) ? null : d.toISOString();
}

function localIso(s) {
  if (!s) return null;
  const str = String(s);
  if (/[zZ]$|[+-]\d{2}:?\d{2}$/.test(str)) {
    const d = new Date(str);
    return isNaN(d.getTime()) ? null : d.toISOString();
  }
  const d = new Date(str.replace(' ', 'T'));
  return isNaN(d.getTime()) ? null : d.toISOString();
}

function rangeFromQuery(query, defaultDays) {
  const to = parseDay(query && query.to) || utcToday();
  const from = parseDay(query && query.from) || shiftDay(to, -(defaultDays - 1));
  if (from > to) throw new HttpError(400, 'الفترة غير صالحة');
  const days = (new Date(to + 'T00:00:00Z') - new Date(from + 'T00:00:00Z')) / 86400000;
  if (days > 366) throw new HttpError(400, 'الفترة أطول من سنة');
  return { from, to };
}

function shopInfo() {
  let cur = { code: 'EGP', symbol: 'ج.م' };
  try { cur = db.getDefaultCurrency() || cur; } catch (e) {}
  return {
    name: db.getSetting('shop_name') || 'نظام الكاشير',
    currencySymbol: cur.symbol || 'ج.م',
    currencyCode: cur.code || 'EGP',
  };
}

function publicUser(u) {
  return { id: u.id, username: u.username, full_name: u.full_name, role: u.role };
}

// ====== Data (read-only queries) ======

function cashBalances() {
  const latest = (table, where, params) => {
    const row = db.get(`SELECT balance FROM ${table} ${where} ORDER BY id DESC LIMIT 1`, params || []);
    return row ? Number(row.balance) || 0 : 0;
  };
  const drawers = {
    cash: latest('drawer_log', "WHERE drawer_type = 'نقدي'"),
    vodafone: latest('drawer_log', "WHERE drawer_type = 'فودافون كاش'"),
    instapay: latest('drawer_log', "WHERE drawer_type = 'انستاباي'"),
  };
  const treasury = latest('treasury_log', '');
  const drawersTotal = round2(drawers.cash + drawers.vodafone + drawers.instapay);
  return {
    drawers,
    drawersTotal,
    treasury: round2(treasury),
    total: round2(drawersTotal + treasury),
  };
}

function productSummary() {
  const r = db.get(`SELECT COUNT(*) AS total,
      COALESCE(SUM(CASE WHEN stock <= min_stock THEN 1 ELSE 0 END), 0) AS low,
      COALESCE(SUM(CASE WHEN stock <= 0 THEN 1 ELSE 0 END), 0) AS out
    FROM products`);
  return { total: r.total || 0, lowStock: r.low || 0, outOfStock: r.out || 0 };
}

function attendanceSummary(day) {
  const rows = db.all('SELECT check_in, check_out, duration FROM attendance WHERE work_date = ?', [day]);
  const now = Date.now();
  let open = 0;
  let totalMinutes = 0;
  for (const r of rows) {
    if (!r.check_out) {
      open++;
      const start = new Date(String(r.check_in).replace(' ', 'T') + 'Z').getTime();
      if (Number.isFinite(start) && now > start) totalMinutes += Math.round((now - start) / 60000);
    } else if (r.duration != null) {
      totalMinutes += Number(r.duration) || 0;
    }
  }
  const users = db.get('SELECT COUNT(*) AS c FROM users WHERE is_active = 1');
  return {
    date: day,
    present: rows.length,
    open,
    totalMinutes,
    activeUsers: users ? users.c : 0,
  };
}

function shiftDurationMinutes(startTime, endTime) {
  const a = new Date(String(startTime || '').replace(' ', 'T')).getTime();
  const b = endTime ? new Date(String(endTime).replace(' ', 'T')).getTime() : Date.now();
  if (!Number.isFinite(a) || !Number.isFinite(b)) return 0;
  return Math.max(0, Math.floor((b - a) / 60000));
}

// Mirrors the live queries on shifts.html: an open shift's totals come from the
// sales/expenses that user rang up since start_time.
function activeShift() {
  const s = db.get("SELECT * FROM shifts WHERE status = 'open' ORDER BY id DESC LIMIT 1");
  if (!s) return null;
  const stats = db.get(`SELECT COUNT(*) AS cnt, COALESCE(SUM(total_amount), 0) AS total,
      COALESCE(SUM(discount), 0) AS discount, COALESCE(SUM(paid_amount), 0) AS paid,
      COALESCE(SUM(remaining_amount), 0) AS remaining
    FROM sales WHERE user_id = ? AND datetime(created_at, 'localtime') >= ?`, [s.user_id, s.start_time]);
  const cost = db.get(`SELECT COALESCE(SUM(si.quantity * COALESCE(NULLIF(si.buy_price, 0), p.buy_price)), 0) AS total
    FROM sale_items si JOIN products p ON si.product_id = p.id JOIN sales s2 ON si.sale_id = s2.id
    WHERE s2.user_id = ? AND datetime(s2.created_at, 'localtime') >= ?`, [s.user_id, s.start_time]);
  const exp = db.get("SELECT COALESCE(SUM(amount), 0) AS total FROM expenses WHERE user_id = ? AND datetime(created_at, 'localtime') >= ?", [s.user_id, s.start_time]);
  const debt = db.get("SELECT COALESCE(SUM(remaining_amount), 0) AS total FROM sales WHERE user_id = ? AND datetime(created_at, 'localtime') >= ? AND remaining_amount > 0", [s.user_id, s.start_time]);
  const paidDebt = db.get("SELECT COALESCE(SUM(amount), 0) AS total FROM customer_debt_entries WHERE user_id = ? AND datetime(created_at, 'localtime') >= ?", [s.user_id, s.start_time]);
  const total = money(stats.total);
  const costTotal = money(cost.total);
  const expTotal = money(exp.total);
  const debtTotal = money(debt.total);
  const profit = round2(total - costTotal);
  return {
    id: s.id,
    user_id: s.user_id,
    user_name: s.user_name,
    status: 'open',
    start_time: localIso(s.start_time),
    end_time: null,
    duration_minutes: shiftDurationMinutes(s.start_time),
    totals: {
      count: stats.cnt || 0,
      total,
      discount: money(stats.discount),
      paid: money(stats.paid),
      remaining: money(stats.remaining),
      cost: costTotal,
      profit,
      expenses: expTotal,
      debt: debtTotal,
      paidDebt: money(paidDebt.total),
      netProfit: round2(profit - expTotal - debtTotal),
    },
  };
}

function closedShift(s) {
  const total = money(s.total_amount);
  const cost = money(s.total_cost);
  const expenses = money(s.total_expenses);
  const debt = money(s.total_debt);
  const profit = round2(total - cost);
  return {
    id: s.id,
    user_id: s.user_id,
    user_name: s.user_name,
    status: s.status,
    start_time: localIso(s.start_time),
    end_time: localIso(s.end_time),
    duration_minutes: s.duration != null ? Number(s.duration) : shiftDurationMinutes(s.start_time, s.end_time),
    totals: {
      count: s.total_sales || 0,
      total,
      paid: money(s.total_paid),
      remaining: money(s.total_remaining),
      cost,
      profit,
      expenses,
      debt,
      paidDebt: money(s.total_paid_debt),
      netProfit: round2(profit - expenses - debt),
      notes: s.notes || '',
    },
  };
}

function saleRow(r) {
  return {
    id: r.id,
    invoice_number: r.invoice_number,
    created_at: utcIso(r.created_at),
    customer_name: r.customer_name || 'عميل عام',
    user_name: r.user_name || '',
    total_amount: money(r.total_amount),
    discount: money(r.discount),
    net_amount: round2(r.total_amount - r.discount),
    paid_amount: money(r.paid_amount),
    remaining_amount: money(r.remaining_amount),
    payment_method: r.payment_method || 'cash',
    sale_type: r.sale_type || 'retail',
  };
}

function dashboardToday(query) {
  const day = parseDay(query && query.date) || utcToday();

  const sales = db.get(`SELECT COUNT(*) AS count, COALESCE(SUM(total_amount), 0) AS total,
      COALESCE(SUM(discount), 0) AS discount, COALESCE(SUM(paid_amount), 0) AS paid,
      COALESCE(SUM(remaining_amount), 0) AS remaining
    FROM sales WHERE date(created_at) = ?`, [day]);
  const items = db.get(`SELECT COALESCE(SUM(si.total), 0) AS items_total,
      COALESCE(SUM(si.quantity * COALESCE(NULLIF(si.buy_price, 0), p.buy_price)), 0) AS cost
    FROM sale_items si JOIN products p ON si.product_id = p.id JOIN sales s ON si.sale_id = s.id
    WHERE date(s.created_at) = ?`, [day]);
  const ret = db.get("SELECT COALESCE(SUM(amount), 0) AS amount FROM returns WHERE date(created_at) = ? AND (type IS NULL OR type = 'sale')", [day]);
  const retCost = db.get("SELECT COALESCE(SUM(r.quantity * COALESCE(p.buy_price, 0)), 0) AS cost FROM returns r LEFT JOIN products p ON r.product_id = p.id WHERE date(r.created_at) = ? AND (r.type IS NULL OR r.type = 'sale')", [day]);
  const exp = db.get('SELECT COUNT(*) AS count, COALESCE(SUM(amount), 0) AS total FROM expenses WHERE date(created_at) = ?', [day]);

  const total = money(sales.total);
  const discount = money(sales.discount);
  const netSales = round2(total - discount);
  const returnsAmount = money(ret.amount);
  const returnsCost = money(retCost.cost);
  const margin = round2(items.items_total - items.cost);
  // Same formulas as reports.html so the dashboard reconciles with the desktop.
  const grossProfit = round2(margin - discount - returnsAmount + returnsCost);
  const expensesTotal = money(exp.total);
  const remaining = money(sales.remaining);
  const netProfit = round2(grossProfit - expensesTotal - remaining);
  const count = sales.count || 0;

  const topProducts = db.all(`SELECT si.product_id, COALESCE(p.name, 'منتج محذوف') AS name, COALESCE(p.unit, 'قطعة') AS unit,
      SUM(si.quantity) AS qty, SUM(si.total) AS total
    FROM sale_items si LEFT JOIN products p ON p.id = si.product_id JOIN sales s ON s.id = si.sale_id
    WHERE date(s.created_at) = ? GROUP BY si.product_id ORDER BY total DESC LIMIT 5`, [day]);

  const recentSales = db.all(`SELECT s.id, s.invoice_number, s.created_at, s.total_amount, s.discount, s.paid_amount,
      s.remaining_amount, s.payment_method, s.sale_type, c.name AS customer_name, u.full_name AS user_name
    FROM sales s LEFT JOIN customers c ON c.id = s.customer_id LEFT JOIN users u ON u.id = s.user_id
    WHERE date(s.created_at) = ? ORDER BY s.created_at DESC, s.id DESC LIMIT 5`, [day]);

  return {
    date: day,
    generatedAt: new Date().toISOString(),
    sales: {
      count,
      total,
      discount,
      netSales,
      paid: money(sales.paid),
      remaining,
      avgInvoice: count ? round2(netSales / count) : 0,
    },
    profit: {
      margin,
      gross: grossProfit,
      net: netProfit,
      cost: money(items.cost),
    },
    returns: { amount: returnsAmount, cost: returnsCost },
    expenses: { count: exp.count || 0, total: expensesTotal },
    cash: cashBalances(),
    stock: productSummary(),
    shift: activeShift(),
    attendance: attendanceSummary(localDayString()),
    topProducts: topProducts.map(t => ({
      product_id: t.product_id, name: t.name, unit: t.unit,
      quantity: Number(t.qty) || 0, total: money(t.total),
    })),
    recentSales: recentSales.map(saleRow),
  };
}

function salesReport(query) {
  const { from, to } = rangeFromQuery(query, 30);

  const sales = db.get(`SELECT COUNT(*) AS count, COALESCE(SUM(total_amount), 0) AS total,
      COALESCE(SUM(discount), 0) AS discount, COALESCE(SUM(paid_amount), 0) AS paid,
      COALESCE(SUM(remaining_amount), 0) AS remaining
    FROM sales WHERE date(created_at) BETWEEN ? AND ?`, [from, to]);
  const items = db.get(`SELECT COALESCE(SUM(si.total), 0) AS items_total,
      COALESCE(SUM(si.quantity * COALESCE(NULLIF(si.buy_price, 0), p.buy_price)), 0) AS cost
    FROM sale_items si JOIN products p ON si.product_id = p.id JOIN sales s ON si.sale_id = s.id
    WHERE date(s.created_at) BETWEEN ? AND ?`, [from, to]);
  const ret = db.get("SELECT COALESCE(SUM(amount), 0) AS amount FROM returns WHERE date(created_at) BETWEEN ? AND ? AND (type IS NULL OR type = 'sale')", [from, to]);
  const retCost = db.get("SELECT COALESCE(SUM(r.quantity * COALESCE(p.buy_price, 0)), 0) AS cost FROM returns r LEFT JOIN products p ON r.product_id = p.id WHERE date(r.created_at) BETWEEN ? AND ? AND (r.type IS NULL OR r.type = 'sale')", [from, to]);
  const exp = db.get('SELECT COUNT(*) AS count, COALESCE(SUM(amount), 0) AS total FROM expenses WHERE date(created_at) BETWEEN ? AND ?', [from, to]);

  const total = money(sales.total);
  const discount = money(sales.discount);
  const netSales = round2(total - discount);
  const returnsAmount = money(ret.amount);
  const returnsCost = money(retCost.cost);
  const margin = round2(items.items_total - items.cost);
  const grossProfit = round2(margin - discount - returnsAmount + returnsCost);
  const expensesTotal = money(exp.total);
  const remaining = money(sales.remaining);
  const netProfit = round2(grossProfit - expensesTotal - remaining);
  const count = sales.count || 0;

  // Daily series, zero-filled across the whole range so the chart has no gaps.
  const salesByDay = new Map(db.all(
    `SELECT date(created_at) AS day, COUNT(*) AS count, COALESCE(SUM(total_amount), 0) AS total,
       COALESCE(SUM(discount), 0) AS discount
     FROM sales WHERE date(created_at) BETWEEN ? AND ? GROUP BY date(created_at)`, [from, to]
  ).map(r => [r.day, r]));
  const profitByDay = new Map(db.all(
    `SELECT date(s.created_at) AS day, COALESCE(SUM(si.total), 0) AS items_total,
       COALESCE(SUM(si.quantity * COALESCE(NULLIF(si.buy_price, 0), p.buy_price)), 0) AS cost
     FROM sale_items si JOIN products p ON si.product_id = p.id JOIN sales s ON s.id = si.sale_id
     WHERE date(s.created_at) BETWEEN ? AND ? GROUP BY date(s.created_at)`, [from, to]
  ).map(r => [r.day, r]));
  const expensesByDay = new Map(db.all(
    'SELECT date(created_at) AS day, COALESCE(SUM(amount), 0) AS total FROM expenses WHERE date(created_at) BETWEEN ? AND ? GROUP BY date(created_at)', [from, to]
  ).map(r => [r.day, r]));
  const returnsByDay = new Map(db.all(
    "SELECT date(created_at) AS day, COALESCE(SUM(amount), 0) AS total FROM returns WHERE date(created_at) BETWEEN ? AND ? AND (type IS NULL OR type = 'sale') GROUP BY date(created_at)", [from, to]
  ).map(r => [r.day, r]));

  const series = [];
  for (let day = from; day <= to; day = shiftDay(day, 1)) {
    const s = salesByDay.get(day);
    const p = profitByDay.get(day);
    const e = expensesByDay.get(day);
    const r = returnsByDay.get(day);
    const dTotal = s ? money(s.total) : 0;
    const dDiscount = s ? money(s.discount) : 0;
    series.push({
      date: day,
      count: s ? s.count : 0,
      total: dTotal,
      discount: dDiscount,
      netSales: round2(dTotal - dDiscount),
      profit: p ? round2(p.items_total - p.cost) : 0,
      expenses: e ? money(e.total) : 0,
      returns: r ? money(r.total) : 0,
    });
  }

  const topProducts = db.all(
    `SELECT si.product_id, COALESCE(p.name, 'منتج محذوف') AS name, COALESCE(p.unit, 'قطعة') AS unit,
       SUM(si.quantity) AS qty, SUM(si.total) AS total,
       SUM(si.total - (si.quantity * COALESCE(NULLIF(si.buy_price, 0), p.buy_price))) AS profit
     FROM sale_items si LEFT JOIN products p ON p.id = si.product_id JOIN sales s ON s.id = si.sale_id
     WHERE date(s.created_at) BETWEEN ? AND ? GROUP BY si.product_id ORDER BY total DESC LIMIT 10`, [from, to]
  ).map(t => ({
    product_id: t.product_id, name: t.name, unit: t.unit,
    quantity: Number(t.qty) || 0, total: money(t.total), profit: money(t.profit),
  }));

  const methodLabels = { cash: 'نقدي', vodafone: 'فودافون كاش', instapay: 'انستاباي' };
  const paymentMethods = db.all(
    `SELECT payment_method, COUNT(*) AS count, COALESCE(SUM(total_amount), 0) AS total,
       COALESCE(SUM(paid_amount), 0) AS paid
     FROM sales WHERE date(created_at) BETWEEN ? AND ? GROUP BY payment_method ORDER BY total DESC`, [from, to]
  ).map(m => ({
    method: m.payment_method || 'cash',
    label: methodLabels[m.payment_method] || m.payment_method || 'نقدي',
    count: m.count,
    total: money(m.total),
    paid: money(m.paid),
  }));

  return {
    from,
    to,
    generatedAt: new Date().toISOString(),
    summary: {
      invoiceCount: count,
      total,
      discount,
      netSales,
      paid: money(sales.paid),
      remaining,
      returns: returnsAmount,
      returnsCost,
      margin,
      grossProfit,
      expenses: expensesTotal,
      expensesCount: exp.count || 0,
      netProfit,
      avgInvoice: count ? round2(netSales / count) : 0,
    },
    series,
    topProducts,
    paymentMethods,
  };
}

function listSales(query) {
  const { from, to } = rangeFromQuery(query, 30);
  const limit = clampInt(query.limit, 1, 100, 30);
  const offset = clampInt(query.offset, 0, 1000000, 0);
  const cnt = db.get('SELECT COUNT(*) AS c, COALESCE(SUM(total_amount - discount), 0) AS net FROM sales WHERE date(created_at) BETWEEN ? AND ?', [from, to]);
  const rows = db.all(
    `SELECT s.id, s.invoice_number, s.created_at, s.total_amount, s.discount, s.paid_amount, s.remaining_amount,
       s.payment_method, s.sale_type, c.name AS customer_name, u.full_name AS user_name
     FROM sales s LEFT JOIN customers c ON c.id = s.customer_id LEFT JOIN users u ON u.id = s.user_id
     WHERE date(s.created_at) BETWEEN ? AND ? ORDER BY s.created_at DESC, s.id DESC LIMIT ? OFFSET ?`,
    [from, to, limit, offset]
  );
  return { from, to, total: cnt.c || 0, netSales: money(cnt.net), limit, offset, rows: rows.map(saleRow) };
}

function saleDetail(id) {
  const saleId = parseInt(id, 10);
  if (!Number.isInteger(saleId) || saleId <= 0) throw new HttpError(400, 'رقم فاتورة غير صالح');
  const sale = db.get(
    `SELECT s.*, c.name AS customer_name, u.full_name AS user_name
     FROM sales s LEFT JOIN customers c ON c.id = s.customer_id LEFT JOIN users u ON u.id = s.user_id
     WHERE s.id = ?`, [saleId]
  );
  if (!sale) throw new HttpError(404, 'الفاتورة مش موجودة');
  const items = db.all(
    `SELECT si.id, si.product_id, COALESCE(p.name, 'منتج محذوف') AS product_name, COALESCE(p.unit, 'قطعة') AS unit,
       si.quantity, si.price, si.total, COALESCE(NULLIF(si.buy_price, 0), p.buy_price, 0) AS cost_price
     FROM sale_items si LEFT JOIN products p ON p.id = si.product_id
     WHERE si.sale_id = ? ORDER BY si.id`, [saleId]
  );
  let breakdown = null;
  if (sale.payment_breakdown) {
    try { breakdown = JSON.parse(sale.payment_breakdown); } catch (e) { breakdown = null; }
  }
  const returns = db.get("SELECT COALESCE(SUM(amount), 0) AS amount FROM returns WHERE sale_id = ? AND (type IS NULL OR type = 'sale')", [saleId]);
  return {
    id: sale.id,
    invoice_number: sale.invoice_number,
    created_at: utcIso(sale.created_at),
    customer_name: sale.customer_name || 'عميل عام',
    user_name: sale.user_name || '',
    total_amount: money(sale.total_amount),
    discount: money(sale.discount),
    net_amount: round2(sale.total_amount - sale.discount),
    paid_amount: money(sale.paid_amount),
    remaining_amount: money(sale.remaining_amount),
    payment_method: sale.payment_method || 'cash',
    payment_breakdown: breakdown,
    sale_type: sale.sale_type || 'retail',
    returns_amount: money(returns.amount),
    items: items.map(it => {
      const qty = Number(it.quantity) || 0;
      const cost = money(it.cost_price);
      return {
        id: it.id,
        product_id: it.product_id,
        product_name: it.product_name,
        unit: it.unit,
        quantity: qty,
        price: money(it.price),
        total: money(it.total),
        cost_price: cost,
        profit: round2(it.total - qty * cost),
      };
    }),
  };
}

function listProducts(query) {
  const q = String(query.q || '').trim();
  const filter = String(query.filter || (query.lowStock === '1' || query.lowStock === 'true' ? 'low' : '')).toLowerCase();
  const limit = clampInt(query.limit, 1, 200, 50);
  const offset = clampInt(query.offset, 0, 1000000, 0);

  let where = ' WHERE 1=1';
  const params = [];
  if (q) {
    where += ` AND (p.name LIKE ? OR p.barcode LIKE ? OR EXISTS (
      SELECT 1 FROM product_barcodes pb WHERE pb.product_id = p.id AND pb.barcode LIKE ?))`;
    const like = '%' + q + '%';
    params.push(like, like, like);
  }
  if (filter === 'low') where += ' AND p.stock <= p.min_stock';
  else if (filter === 'out') where += ' AND p.stock <= 0';

  const cnt = db.get('SELECT COUNT(*) AS c FROM products p' + where, params);
  const rows = db.all(
    `SELECT p.id, p.name, p.barcode, p.category_id, c.name AS category_name, p.unit, p.stock, p.min_stock,
       p.buy_price, p.sell_price, p.wholesale_price
     FROM products p LEFT JOIN categories c ON c.id = p.category_id` + where +
    ' ORDER BY (p.stock <= p.min_stock) DESC, p.name COLLATE NOCASE ASC LIMIT ? OFFSET ?',
    [...params, limit, offset]
  );
  return {
    total: cnt.c || 0,
    limit,
    offset,
    summary: productSummary(),
    rows: rows.map(p => {
      const stock = Number(p.stock) || 0;
      const minStock = p.min_stock == null ? 5 : Number(p.min_stock);
      return {
        id: p.id,
        name: p.name,
        barcode: p.barcode || '',
        category_id: p.category_id || null,
        category_name: p.category_name || '',
        unit: p.unit || 'قطعة',
        stock,
        min_stock: minStock,
        buy_price: money(p.buy_price),
        sell_price: money(p.sell_price),
        wholesale_price: money(p.wholesale_price),
        is_low: stock <= minStock,
        is_out: stock <= 0,
      };
    }),
  };
}

function listExpenses(query) {
  const { from, to } = rangeFromQuery(query, 30);
  const limit = clampInt(query.limit, 1, 200, 100);
  const offset = clampInt(query.offset, 0, 1000000, 0);
  const totals = db.get('SELECT COUNT(*) AS count, COALESCE(SUM(amount), 0) AS total FROM expenses WHERE date(created_at) BETWEEN ? AND ?', [from, to]);
  const rows = db.all(
    `SELECT e.id, e.description, e.amount, e.category, e.user_id, e.created_at, u.full_name AS user_name
     FROM expenses e LEFT JOIN users u ON u.id = e.user_id
     WHERE date(e.created_at) BETWEEN ? AND ? ORDER BY e.created_at DESC, e.id DESC LIMIT ? OFFSET ?`,
    [from, to, limit, offset]
  );
  return {
    from,
    to,
    count: totals.count || 0,
    total: money(totals.total),
    limit,
    offset,
    rows: rows.map(e => ({
      id: e.id,
      description: e.description || '',
      amount: money(e.amount),
      category: e.category || '',
      user_name: e.user_name || '',
      created_at: utcIso(e.created_at),
    })),
  };
}

function cashOverview(query) {
  const day = localDayString();
  const limit = clampInt(query && query.limit, 1, 200, 60);
  const drawerToday = db.get(`SELECT COALESCE(SUM(amount), 0) AS net,
      COALESCE(SUM(CASE WHEN amount > 0 THEN amount ELSE 0 END), 0) AS inflow,
      COALESCE(SUM(CASE WHEN amount < 0 THEN -amount ELSE 0 END), 0) AS outflow
    FROM drawer_log WHERE date(created_at) = ?`, [day]);
  const treasuryToday = db.get(`SELECT COALESCE(SUM(amount), 0) AS net,
      COALESCE(SUM(CASE WHEN amount > 0 THEN amount ELSE 0 END), 0) AS inflow,
      COALESCE(SUM(CASE WHEN amount < 0 THEN -amount ELSE 0 END), 0) AS outflow
    FROM treasury_log WHERE date(created_at) = ?`, [day]);
  const rows = db.all(
    `SELECT id, source, drawer_type, amount, balance, reason, user_id, created_at FROM (
       SELECT id, 'drawer' AS source, drawer_type AS drawer_type, amount, balance, reason, user_id, created_at FROM drawer_log
       UNION ALL
       SELECT id, 'treasury' AS source, '' AS drawer_type, amount, balance, reason, user_id, created_at FROM treasury_log
     ) ORDER BY created_at DESC, id DESC LIMIT ?`, [limit]
  );
  const names = new Map(db.all('SELECT id, full_name FROM users').map(u => [u.id, u.full_name]));
  const balance = cashBalances();
  return {
    date: day,
    balances: {
      drawer_cash: balance.drawers.cash,
      drawer_vodafone: balance.drawers.vodafone,
      drawer_instapay: balance.drawers.instapay,
      drawers_total: balance.drawersTotal,
      treasury: balance.treasury,
      total: balance.total,
    },
    today: {
      drawer: { net: money(drawerToday.net), inflow: money(drawerToday.inflow), outflow: money(drawerToday.outflow) },
      treasury: { net: money(treasuryToday.net), inflow: money(treasuryToday.inflow), outflow: money(treasuryToday.outflow) },
    },
    recent: rows.map(r => ({
      id: r.id,
      source: r.source,
      drawer_type: r.drawer_type || '',
      amount: money(r.amount),
      balance: money(r.balance),
      reason: r.reason || '',
      user_name: names.get(r.user_id) || '',
      created_at: localIso(r.created_at),
    })),
  };
}

function shiftsOverview() {
  const active = activeShift();
  const rows = db.all('SELECT * FROM shifts ORDER BY id DESC LIMIT 50');
  const shifts = rows.map(s => {
    if (s.status === 'open' && active && s.id === active.id) return active;
    return closedShift(s);
  });
  return { active, shifts };
}

function attendanceList(query) {
  const today = localDayString();
  const q = String(query.q || '').trim();
  const date = parseDay(query.date);
  const from = parseDay(query.from);
  const to = parseDay(query.to);
  const limit = clampInt(query.limit, 1, 200, 50);
  const offset = clampInt(query.offset, 0, 1000000, 0);

  let where = ' WHERE 1=1';
  const params = [];
  if (date) { where += ' AND work_date = ?'; params.push(date); }
  if (from) { where += ' AND work_date >= ?'; params.push(from); }
  if (to) { where += ' AND work_date <= ?'; params.push(to); }
  if (q) { where += ' AND user_name LIKE ?'; params.push('%' + q + '%'); }

  const cnt = db.get('SELECT COUNT(*) AS c FROM attendance' + where, params);
  const rows = db.all('SELECT * FROM attendance' + where + ' ORDER BY work_date DESC, check_in DESC, id DESC LIMIT ? OFFSET ?', [...params, limit, offset]);
  const now = Date.now();
  return {
    today,
    total: cnt.c || 0,
    limit,
    offset,
    summary: attendanceSummary(today),
    rows: rows.map(r => {
      const open = !r.check_out;
      let duration = r.duration != null ? Number(r.duration) : null;
      const live = open && r.work_date === today;
      if (live) {
        const start = new Date(String(r.check_in).replace(' ', 'T') + 'Z').getTime();
        duration = Number.isFinite(start) ? Math.max(0, Math.round((now - start) / 60000)) : null;
      }
      return {
        id: r.id,
        user_id: r.user_id,
        user_name: r.user_name,
        work_date: r.work_date,
        check_in: utcIso(r.check_in),
        check_out: utcIso(r.check_out),
        duration_minutes: duration,
        open,
        live,
        status: open ? (r.work_date === today ? 'present' : 'missing_checkout') : 'checked_out',
        notes: r.notes || '',
      };
    }),
  };
}

// ====== Auth & sessions ======

const loginAttempts = new Map();

function hashToken(token) {
  return crypto.createHash('sha256').update(token).digest('hex');
}

function pruneSessions() {
  try { db.run("DELETE FROM mobile_sessions WHERE expires_at <= datetime('now')"); } catch (e) {}
}

function deviceLabel(value) {
  const clean = String(value || '').replace(/[\u0000-\u001f]/g, '').trim().slice(0, 80);
  return clean || 'تليفون';
}

function handleLogin(body, ip) {
  const uname = String(body.username || '').trim();
  const password = String(body.password || '');
  const device = deviceLabel(body.device);
  if (!uname || !password) throw new HttpError(400, 'اكتب اسم المستخدم وكلمة المرور');

  const key = uname.toLowerCase();
  const rec = loginAttempts.get(key);
  if (rec && rec.until > Date.now()) {
    const secs = Math.ceil((rec.until - Date.now()) / 1000);
    throw new HttpError(429, `محاولات كثيرة. استنى ${secs} ثانية وحاول تاني`);
  }
  const fail = () => {
    const prev = loginAttempts.get(key) || { count: 0, until: 0 };
    const count = prev.count + 1;
    loginAttempts.set(key, { count, until: count >= MAX_LOGIN_ATTEMPTS ? Date.now() + LOGIN_LOCK_MS : 0 });
    throw new HttpError(401, 'اسم المستخدم أو كلمة المرور غير صحيحة');
  };

  const user = db.get('SELECT * FROM users WHERE username = ? AND is_active = 1', [uname]);
  if (!user) return fail();
  let valid = false;
  try { valid = bcrypt.compareSync(password, user.password); } catch (e) { return fail(); }
  if (!valid) return fail();
  loginAttempts.delete(key);

  if (user.role !== 'admin') throw new HttpError(403, 'التطبيق ده للمدير فقط');

  pruneSessions();
  const token = crypto.randomBytes(32).toString('hex');
  db.run(
    "INSERT INTO mobile_sessions (token_hash, user_id, device_name, expires_at) VALUES (?, ?, ?, datetime('now', ?))",
    [hashToken(token), user.id, device, `+${TOKEN_DAYS} days`]
  );
  try { db.auditLog(user.id, 'دخول من التطبيق', `تسجيل دخول من تطبيق الموبايل (${device}) - ${ip || ''}`.trim()); } catch (e) {}

  return {
    success: true,
    token,
    expiresInDays: TOKEN_DAYS,
    user: publicUser(user),
    shop: shopInfo(),
    serverTime: new Date().toISOString(),
  };
}

function authenticate(req) {
  const header = String(req.headers.authorization || '').trim();
  const m = /^Bearer\s+([a-f0-9]{64})$/i.exec(header);
  if (!m) throw new HttpError(401, 'محتاج تسجيل دخول');
  const row = db.get(
    `SELECT ms.id AS session_id, ms.expires_at, u.id, u.username, u.full_name, u.role, u.is_active
     FROM mobile_sessions ms JOIN users u ON u.id = ms.user_id
     WHERE ms.token_hash = ?`, [hashToken(m[1])]
  );
  if (!row) throw new HttpError(401, 'انتهت الجلسة - سجل دخول تاني');
  const expiry = db.get("SELECT (datetime(?) <= datetime('now')) AS expired", [row.expires_at]);
  if (expiry && expiry.expired) {
    db.run('DELETE FROM mobile_sessions WHERE id = ?', [row.session_id]);
    throw new HttpError(401, 'انتهت الجلسة - سجل دخول تاني');
  }
  if (!row.is_active || row.role !== 'admin') {
    db.run('DELETE FROM mobile_sessions WHERE id = ?', [row.session_id]);
    throw new HttpError(403, 'التطبيق ده للمدير فقط');
  }
  // Sliding expiry: using the app keeps the login alive.
  db.run("UPDATE mobile_sessions SET last_used_at = datetime('now'), expires_at = datetime('now', ?) WHERE id = ?", [`+${TOKEN_DAYS} days`, row.session_id]);
  return row;
}

function handleLogout(user, req) {
  const header = String(req.headers.authorization || '').trim();
  const m = /^Bearer\s+([a-f0-9]{64})$/i.exec(header);
  if (m) db.run('DELETE FROM mobile_sessions WHERE token_hash = ?', [hashToken(m[1])]);
  try { db.auditLog(user.id, 'خروج من التطبيق', 'تسجيل خروج من تطبيق الموبايل'); } catch (e) {}
  return { success: true };
}

function listSessions() {
  pruneSessions();
  const rows = db.all(
    `SELECT ms.id, ms.user_id, ms.device_name, ms.created_at, ms.last_used_at, ms.expires_at,
       u.full_name AS user_name, u.username
     FROM mobile_sessions ms JOIN users u ON u.id = ms.user_id
     ORDER BY ms.last_used_at DESC`
  );
  return rows.map(r => ({
    id: r.id,
    user_id: r.user_id,
    user_name: r.user_name,
    username: r.username,
    device_name: r.device_name || '',
    created_at: utcIso(r.created_at),
    last_used_at: utcIso(r.last_used_at),
    expires_at: utcIso(r.expires_at),
  }));
}

function revokeSession(id) {
  const sid = parseInt(id, 10);
  if (!Number.isInteger(sid) || sid <= 0) throw new Error('جلسة غير صالحة');
  const info = db.run('DELETE FROM mobile_sessions WHERE id = ?', [sid]);
  return { success: true, removed: (info && info.changes) || 0 };
}

function revokeUserSessions(userId) {
  if (!userId) return;
  try { db.run('DELETE FROM mobile_sessions WHERE user_id = ?', [userId]); } catch (e) {}
}

function revokeAllSessions() {
  db.run('DELETE FROM mobile_sessions');
  return { success: true };
}

// ====== HTTP plumbing ======

function isAllowedOrigin(origin) {
  if (!origin) return false;
  if (/^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(origin)) return true;
  if (/^(capacitor|ionic):\/\/localhost$/.test(origin)) return true;
  if (/^https:\/\/[a-z0-9-]+(\.[a-z0-9-]+)*\.ts\.net$/i.test(origin)) return true;
  return false;
}

function sendJson(res, status, payload) {
  if (res.writableEnded) return;
  const body = Buffer.from(JSON.stringify(payload));
  res.statusCode = status;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Content-Length', body.length);
  res.setHeader('Cache-Control', 'no-store');
  res.end(body);
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    let done = false;
    const chunks = [];
    const finish = (fn, value) => { if (!done) { done = true; fn(value); } };
    req.on('data', chunk => {
      if (done) return;
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        finish(reject, new HttpError(413, 'الطلب أكبر من المسموح'));
        req.resume();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (done) return;
      if (!chunks.length) return finish(resolve, {});
      try {
        const text = Buffer.concat(chunks).toString('utf8');
        if (!text.trim()) return finish(resolve, {});
        const data = JSON.parse(text);
        if (!data || typeof data !== 'object' || Array.isArray(data)) {
          return finish(reject, new HttpError(400, 'بيانات غير صالحة'));
        }
        finish(resolve, data);
      } catch (e) {
        finish(reject, new HttpError(400, 'صيغة البيانات غير صالحة'));
      }
    });
    req.on('error', () => finish(reject, new HttpError(400, 'تعذر قراءة الطلب')));
  });
}

async function handleRequest(req, res) {
  const origin = req.headers.origin;
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'no-referrer');
  if (isAllowedOrigin(origin)) {
    res.setHeader('Access-Control-Allow-Origin', origin);
    res.setHeader('Vary', 'Origin');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
    res.setHeader('Access-Control-Max-Age', '600');
  }
  if (req.method === 'OPTIONS') {
    res.statusCode = 204;
    res.end();
    return;
  }

  try {
    const url = new URL(req.url, 'http://127.0.0.1');
    const pathname = url.pathname.replace(/\/+$/, '') || '/';
    if (!pathname.startsWith('/api/')) throw new HttpError(404, 'غير موجود');
    const query = Object.fromEntries(url.searchParams.entries());
    const method = req.method || 'GET';
    const ip = (req.socket && req.socket.remoteAddress) || '';

    if (pathname === '/api/health' && method === 'GET') {
      return sendJson(res, 200, {
        ok: true,
        app: 'casher',
        version: 1,
        readOnly: true,
        requiresAuth: true,
        serverTime: new Date().toISOString(),
      });
    }

    if (pathname === '/api/auth/login' && method === 'POST') {
      const body = await readJsonBody(req);
      return sendJson(res, 200, handleLogin(body, ip));
    }

    const user = authenticate(req);

    if (pathname === '/api/auth/logout' && method === 'POST') {
      return sendJson(res, 200, handleLogout(user, req));
    }
    if (pathname === '/api/me' && method === 'GET') {
      return sendJson(res, 200, { user: publicUser(user), shop: shopInfo(), serverTime: new Date().toISOString() });
    }
    if (pathname === '/api/dashboard/today' && method === 'GET') {
      return sendJson(res, 200, dashboardToday(query));
    }
    if (pathname === '/api/reports/sales' && method === 'GET') {
      return sendJson(res, 200, salesReport(query));
    }
    if (pathname === '/api/sales' && method === 'GET') {
      return sendJson(res, 200, listSales(query));
    }
    const saleMatch = /^\/api\/sales\/(\d+)$/.exec(pathname);
    if (saleMatch && method === 'GET') {
      return sendJson(res, 200, saleDetail(saleMatch[1]));
    }
    if (pathname === '/api/products' && method === 'GET') {
      return sendJson(res, 200, listProducts(query));
    }
    if (pathname === '/api/expenses' && method === 'GET') {
      return sendJson(res, 200, listExpenses(query));
    }
    if (pathname === '/api/cash' && method === 'GET') {
      return sendJson(res, 200, cashOverview(query));
    }
    if (pathname === '/api/shifts' && method === 'GET') {
      return sendJson(res, 200, shiftsOverview());
    }
    if (pathname === '/api/attendance' && method === 'GET') {
      return sendJson(res, 200, attendanceList(query));
    }

    throw new HttpError(404, 'غير موجود');
  } catch (e) {
    if (e instanceof HttpError) {
      return sendJson(res, e.status, { success: false, error: e.message, message: e.message });
    }
    console.error('[mobile-api]', e);
    return sendJson(res, 500, { success: false, error: 'خطأ غير متوقع في السيرفر', message: 'خطأ غير متوقع في السيرفر' });
  }
}

// ====== Server lifecycle ======

let server = null;
let rt = { port: null, startedAt: null, error: null };

function validPort(p) {
  const n = Number(p);
  return Number.isInteger(n) && n >= 1024 && n <= 65535;
}

function configuredPort() {
  try {
    const raw = parseInt(db.getSetting('mobile_api_port'), 10);
    return validPort(raw) ? raw : DEFAULT_PORT;
  } catch (e) {
    return DEFAULT_PORT;
  }
}

function isEnabled() {
  try { return db.getSetting('mobile_api_enabled') !== '0'; } catch (e) { return true; }
}

function start(portOverride) {
  if (server) return Promise.resolve(status());
  const port = portOverride != null ? Number(portOverride) : configuredPort();
  if (!validPort(port)) return Promise.reject(new Error('رقم بورت غير صالح (1024 - 65535)'));
  return new Promise((resolve, reject) => {
    const srv = http.createServer((req, res) => {
      handleRequest(req, res).catch(err => {
        console.error('[mobile-api] unhandled', err);
        if (!res.headersSent) sendJson(res, 500, { success: false, error: 'خطأ غير متوقع في السيرفر' });
        else { try { res.end(); } catch (e) {} }
      });
    });
    srv.headersTimeout = 15000;
    srv.requestTimeout = 20000;
    srv.on('error', (err) => {
      const msg = err && err.code === 'EADDRINUSE' ? 'البورت مستخدم من برنامج تاني' : ((err && err.message) || 'تعذر تشغيل السيرفر');
      rt = { port: null, startedAt: null, error: msg };
      if (server === srv) server = null;
      reject(new Error(msg));
    });
    srv.listen(port, HOST, () => {
      server = srv;
      rt = { port, startedAt: new Date().toISOString(), error: null };
      console.log(`[mobile-api] listening on http://${HOST}:${port}`);
      resolve(status());
    });
  });
}

function stop() {
  return new Promise(resolve => {
    if (!server) {
      rt = { port: null, startedAt: null, error: null };
      return resolve(status());
    }
    const srv = server;
    server = null;
    let settled = false;
    const done = () => {
      if (settled) return;
      settled = true;
      rt = { port: null, startedAt: null, error: null };
      resolve(status());
    };
    try {
      srv.close(done);
      setTimeout(() => { try { if (srv.closeAllConnections) srv.closeAllConnections(); } catch (e) {} }, 150);
      setTimeout(done, 1500);
    } catch (e) {
      done();
    }
  });
}

function status() {
  let sessions = 0;
  try {
    const row = db.get("SELECT COUNT(*) AS c FROM mobile_sessions WHERE expires_at > datetime('now')");
    sessions = (row && row.c) || 0;
  } catch (e) {}
  return {
    running: !!server,
    host: HOST,
    port: server ? rt.port : null,
    configuredPort: configuredPort(),
    startedAt: rt.startedAt,
    error: rt.error,
    enabled: isEnabled(),
    sessions,
  };
}

// ====== Tailscale detection ======

function tailscaleCandidates() {
  const list = [];
  if (process.env.TAILSCALE_BIN) list.push(process.env.TAILSCALE_BIN);
  if (process.platform === 'win32') {
    list.push('tailscale');
    const pf = process.env.ProgramFiles || 'C:\\Program Files';
    list.push(path.join(pf, 'Tailscale', 'tailscale.exe'));
    list.push(path.join(pf + ' (x86)', 'Tailscale', 'tailscale.exe'));
  } else if (process.platform === 'darwin') {
    list.push('tailscale');
    list.push('/Applications/Tailscale.app/Contents/MacOS/Tailscale');
  } else {
    list.push('tailscale');
  }
  return [...new Set(list)];
}

function runTailscale(args) {
  return new Promise(resolve => {
    const candidates = tailscaleCandidates();
    let i = 0;
    const tryNext = () => {
      if (i >= candidates.length) return resolve({ ok: false, stdout: '', error: 'Tailscale غير متسطّب' });
      const bin = candidates[i++];
      execFile(bin, args, { timeout: 5000, windowsHide: true, maxBuffer: 256 * 1024 }, (err, stdout) => {
        if (err) {
          if (err.code === 'ENOENT') return tryNext();
          return resolve({ ok: false, stdout: String(stdout || ''), error: err.message || String(err) });
        }
        resolve({ ok: true, stdout: String(stdout || '') });
      });
    };
    try { tryNext(); } catch (e) { resolve({ ok: false, stdout: '', error: e.message }); }
  });
}

async function tailscaleInfo() {
  const port = status().port || configuredPort();
  const suggestedCommand = `tailscale serve --bg http://127.0.0.1:${port}`;
  const empty = {
    installed: false, connected: false, ip: null, dnsName: null, backendState: null,
    serveUrl: null, suggestedCommand, error: null,
  };
  const res = await runTailscale(['status', '--json']);
  if (!res.ok) return { ...empty, error: res.error };
  let data;
  try { data = JSON.parse(res.stdout); } catch (e) { return { ...empty, installed: true, error: 'تعذر قراءة حالة Tailscale' }; }
  const self = data.Self || {};
  const dnsName = String(self.DNSName || '').replace(/\.$/, '');
  const ips = Array.isArray(self.TailscaleIPs) ? self.TailscaleIPs : [];
  const ipv4 = ips.find(ip => /^\d+\.\d+\.\d+\.\d+$/.test(ip)) || null;
  const backendState = self.BackendState || data.BackendState || null;
  const connected = backendState ? backendState === 'Running' : !!(dnsName && self.Online !== false);
  return {
    installed: true,
    connected: !!connected && !!dnsName,
    ip: ipv4 || ips[0] || null,
    dnsName: dnsName || null,
    backendState,
    serveUrl: dnsName ? `https://${dnsName}` : null,
    suggestedCommand,
    error: null,
  };
}

module.exports = {
  DEFAULT_PORT,
  HOST,
  start,
  stop,
  status,
  configuredPort,
  validPort,
  isEnabled,
  tailscaleInfo,
  listSessions,
  revokeSession,
  revokeUserSessions,
  revokeAllSessions,
};
