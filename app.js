'use strict';

/* Версия приложения. При каждом выпуске менять здесь и в sw.js (VERSION), и дописывать CHANGELOG.md. */
const APP_VERSION = '1.6';
const APP_DATE = '04.12.2026';

/* ================= хранилище (IndexedDB) ================= */
const DB_NAME = 'expense-tracker';
const STORES = ['tx', 'categories', 'accounts', 'settings'];
let dbp = null;

function openDb() {
  if (dbp) return dbp;
  dbp = new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, 2);
    req.onupgradeneeded = () => {
      const db = req.result;
      const has = (n) => db.objectStoreNames.contains(n);
      if (!has('tx')) db.createObjectStore('tx', { keyPath: 'id' });
      if (!has('categories')) db.createObjectStore('categories', { keyPath: 'id' });
      if (!has('accounts')) db.createObjectStore('accounts', { keyPath: 'id' });
      if (!has('settings')) db.createObjectStore('settings', { keyPath: 'key' });
      /* версия 2: очередь изменений, которые ещё не ушли в облако */
      if (!has('outbox')) db.createObjectStore('outbox', { keyPath: 'k' });
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
  return dbp;
}

async function dbTx(stores, mode, fn) {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const t = db.transaction(stores, mode);
    let out;
    t.oncomplete = () => resolve(out);
    t.onerror = () => reject(t.error);
    t.onabort = () => reject(t.error || new Error('Не удалось сохранить данные'));
    out = fn(t);
  });
}
const dbAll = (store) => dbTx([store], 'readonly', (t) => {
  const r = t.objectStore(store).getAll();
  const box = [];
  r.onsuccess = () => box.push(...r.result);
  return box;
});

/* Очередь для облака. Каждое изменение записи отмечается в той же транзакции,
   поэтому без сети ничего не теряется: отметка лежит, пока запись не уйдёт в облако. */
const SYNCED_SETTINGS = ['usdRate', 'merchantRules'];
function mark(t, store, id, deleted, mtime) {
  if (store === 'settings' && !SYNCED_SETTINGS.includes(id)) return;
  t.objectStore('outbox').put({ k: store + '|' + id, store, id, mtime: mtime || Date.now(), deleted: !!deleted });
}
function syncKick() { if (window.Sync) window.Sync.kick(); }
const dbPut = (store, value) => dbTx([store, 'outbox'], 'readwrite', (t) => {
  t.objectStore(store).put(value);
  mark(t, store, store === 'settings' ? value.key : value.id);
}).then(syncKick);
const dbDel = (store, key) => dbTx([store, 'outbox'], 'readwrite', (t) => {
  t.objectStore(store).delete(key);
  mark(t, store, key, true);
}).then(syncKick);
/* запись настройки без отметки для облака (служебные данные самой синхронизации) */
const dbPutRaw = (store, value) => dbTx([store], 'readwrite', (t) => { t.objectStore(store).put(value); });

/* ================= состояние ================= */
const S = {
  tx: [], categories: [], accounts: [], settings: {},
  input: '', date: todayStr(), tab: 'add', kind: 'expense',
  period: 'month', cursor: todayStr(), listLimit: 150,
  filterAcc: '', query: '', openCat: '',
};

const DEFAULT_CATEGORIES = [
  ['Продукты', '🛒'], ['Кафе', '🍽️'], ['Транспорт', '🚕'], ['Дом', '🏠'],
  ['Связь', '📱'], ['Здоровье', '💊'], ['Одежда', '👕'], ['Развлечения', '🎬'],
  ['Подарки', '🎁'], ['Красота', '💈'], ['Обучение', '📚'], ['Другое', '📦'],
];
/* категории доходов: постоянные id, чтобы два устройства не создали дубли при синхронизации */
const INCOME_CATEGORIES = [['inc-salary', 'Зарплата', '💰', '#81C784'], ['inc-refund', 'Возврат', '↩️', '#4FC3F7'], ['inc-other', 'Прочий доход', '➕', '#4DB6AC']];
const DEFAULT_ACCOUNTS = ['Наличные', 'МБАНК'];
const DEFAULT_RATE = 87.5;
const PALETTE = ['#FF8A65', '#FFC531', '#4FC3F7', '#81C784', '#BA68C8', '#F06292', '#4DB6AC', '#9575CD', '#FFB74D', '#7986CB', '#A1887F', '#90A4AE'];
const catColor = (c) => (c && /^#[0-9a-f]{6}$/i.test(c.color || '') ? c.color : c && c.id ? PALETTE[(c.order || 0) % PALETTE.length] : '#8C999F');
const WIDE = window.matchMedia('(min-width: 900px)');

function uid() {
  return Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
}
function pad(n) { return String(n).padStart(2, '0'); }
function dateStr(d) { return d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate()); }
function todayStr() { return dateStr(new Date()); }
function parseDate(s) { const [y, m, d] = s.split('-').map(Number); return new Date(y, m - 1, d); }
function round2(n) { return Math.round((n + Number.EPSILON) * 100) / 100; }

async function setSetting(key, value) {
  S.settings[key] = value;
  await dbPut('settings', { key, value });
}

async function load() {
  const [tx, categories, accounts, settings] = await Promise.all(STORES.map(dbAll));
  S.tx = tx; S.categories = categories; S.accounts = accounts;
  S.settings = {};
  for (const s of settings) S.settings[s.key] = s.value;

  if (!S.settings.seeded) {
    if (!S.categories.length) {
      S.categories = DEFAULT_CATEGORIES.map(([name, emoji], i) => ({ id: uid() + i, name, emoji, order: i }));
    }
    if (!S.accounts.length) {
      S.accounts = DEFAULT_ACCOUNTS.map((name, i) => ({ id: uid() + i, name, order: i }));
    }
    await dbTx(['categories', 'accounts', 'settings'], 'readwrite', (t) => {
      S.categories.forEach((c) => t.objectStore('categories').put(c));
      S.accounts.forEach((a) => t.objectStore('accounts').put(a));
      t.objectStore('settings').put({ key: 'seeded', value: true });
      t.objectStore('settings').put({ key: 'usdRate', value: DEFAULT_RATE });
    });
    S.settings.seeded = true;
    S.settings.usdRate = DEFAULT_RATE;
  }
  if (!S.settings.incomeSeeded) {
    const add = INCOME_CATEGORIES.filter(([id]) => !S.categories.some((c) => c.id === id))
      .map(([id, name, emoji, color], i) => ({ id, name, emoji, color, kind: 'income', order: 1000 + i }));
    await dbTx(['categories', 'settings', 'outbox'], 'readwrite', (t) => {
      /* Отметка для облака нужна только уже вошедшему устройству (до входа всё локальное отправит первое слияние).
         Время отметки старое: если в облаке эти категории уже есть или удалены, облако главнее. */
      add.forEach((c) => { t.objectStore('categories').put(c); if (S.settings.syncUser) mark(t, 'categories', c.id, false, 1); });
      t.objectStore('settings').put({ key: 'incomeSeeded', value: true });
    });
    S.categories.push(...add);
    S.settings.incomeSeeded = true;
  }
  if (!S.settings.usdRate) S.settings.usdRate = DEFAULT_RATE;
  if (!activeAccounts().some((a) => a.id === S.settings.account)) {
    S.settings.account = (activeAccounts()[0] || {}).id;
  }
  if (S.settings.currency !== 'USD') S.settings.currency = 'KGS';
}

const activeAccounts = () => S.accounts.filter((a) => !a.archived).sort((a, b) => a.order - b.order);
const catKind = (c) => (c && c.kind === 'income' ? 'income' : 'expense');
const activeCategories = (kind) => S.categories.filter((c) => !c.archived && catKind(c) === (kind || 'expense'));

/* ================= типы операций и баланс =================
   type: нет или 'expense' — расход, 'income' — доход,
   'transfer' — перевод (accountId → toAccountId, зачислено toAmount в toCurrency, если валюта другая),
   'adjust' — поправка при сверке остатка (dir: 1 или -1).
   Баланс нигде не хранится: он всегда считается из операций. */
const txType = (t) => t.type || 'expense';
const isExpense = (t) => !t.type || t.type === 'expense';
const expenses = () => S.tx.filter(isExpense);
function txEffects(t) {
  const k = txType(t);
  if (k === 'expense') return [[t.accountId, t.currency, -t.amount]];
  if (k === 'income') return [[t.accountId, t.currency, t.amount]];
  if (k === 'adjust') return [[t.accountId, t.currency, (t.dir < 0 ? -1 : 1) * t.amount]];
  const out = [];
  if (t.accountId) out.push([t.accountId, t.currency, -t.amount]);
  if (t.toAccountId) out.push([t.toAccountId, t.toCurrency || t.currency, t.toAmount > 0 ? t.toAmount : t.amount]);
  return out;
}
/* { id счёта: { KGS, USD, tracked } }; upTo — дата включительно, если нужен остаток на день */
function balances(upTo) {
  const b = {};
  const get = (id) => b[id] || (b[id] = { KGS: 0, USD: 0, tracked: false });
  for (const t of S.tx) {
    const fx = txEffects(t);
    if (!isExpense(t)) fx.forEach(([id]) => { get(id).tracked = true; });
    if (upTo && t.date > upTo) continue;
    for (const [id, cur, d] of fx) get(id)[cur] += d;
  }
  for (const id in b) { b[id].KGS = round2(b[id].KGS); b[id].USD = round2(b[id].USD); }
  return b;
}
const accBalance = (id, all) => (all || balances())[id] || { KGS: 0, USD: 0, tracked: false };
function balanceText(x) {
  const parts = [];
  if (x.KGS || !x.USD) parts.push(money(x.KGS, 'KGS'));
  if (x.USD) parts.push(money(x.USD, 'USD'));
  return parts.join(' · ');
}
const catById = (id) => S.categories.find((c) => c.id === id) || { name: 'Без категории', emoji: '❔' };
const accById = (id) => S.accounts.find((a) => a.id === id) || { name: 'Без счёта' };

/* Категории: чаще используемые за 60 дней выше, при равенстве — недавние. */
function sortedCategories(kind) {
  const since = dateStr(new Date(Date.now() - 60 * 864e5));
  const count = {}, last = {};
  for (const t of S.tx) {
    if (!t.categoryId) continue;
    if (t.date >= since) count[t.categoryId] = (count[t.categoryId] || 0) + 1;
    if (!last[t.categoryId] || t.ts > last[t.categoryId]) last[t.categoryId] = t.ts;
  }
  return activeCategories(kind).sort((a, b) =>
    (count[b.id] || 0) - (count[a.id] || 0) || (last[b.id] || 0) - (last[a.id] || 0) || a.order - b.order);
}

/* ================= форматирование ================= */
const NBSP = ' ';
function fmt(n) {
  const neg = n < 0; n = Math.abs(round2(n));
  let [i, f] = n.toFixed(2).split('.');
  i = i.replace(/\B(?=(\d{3})+(?!\d))/g, NBSP);
  return (neg ? '−' : '') + i + (f === '00' ? '' : ',' + f);
}
const curSign = (c) => (c === 'USD' ? '$' : 'с');
const money = (n, c) => fmt(n) + NBSP + curSign(c);
function parseNum(s) {
  const n = parseFloat(String(s).replace(/\s/g, '').replace(',', '.'));
  return Number.isFinite(n) ? n : NaN;
}
function esc(s) {
  return String(s == null ? '' : s).replace(/[&<>"']/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch]));
}
const MONTHS = ['январь', 'февраль', 'март', 'апрель', 'май', 'июнь', 'июль', 'август', 'сентябрь', 'октябрь', 'ноябрь', 'декабрь'];
const MONTHS_GEN = ['января', 'февраля', 'марта', 'апреля', 'мая', 'июня', 'июля', 'августа', 'сентября', 'октября', 'ноября', 'декабря'];
const WEEKDAYS = ['вс', 'пн', 'вт', 'ср', 'чт', 'пт', 'сб'];
function dayLabel(s) {
  const today = todayStr();
  if (s === today) return 'Сегодня';
  const y = new Date(); y.setDate(y.getDate() - 1);
  if (s === dateStr(y)) return 'Вчера';
  const d = parseDate(s);
  const year = d.getFullYear() === new Date().getFullYear() ? '' : ' ' + d.getFullYear();
  return d.getDate() + ' ' + MONTHS_GEN[d.getMonth()] + year + ', ' + WEEKDAYS[d.getDay()];
}
function sumKgs(list) { return round2(list.reduce((a, t) => a + t.amountKgs, 0)); }
const signed = (n, c) => (n > 0 ? '+' : '') + money(n, c);

const $ = (id) => document.getElementById(id);

/* ================= экран ввода ================= */
function renderAdd() {
  $('accounts').innerHTML = activeAccounts().map((a) =>
    `<button type="button" class="chip${a.id === S.settings.account ? ' on' : ''}" role="radio" aria-checked="${a.id === S.settings.account}" data-acc="${esc(a.id)}">${esc(a.name)}</button>`
  ).join('') + '<button type="button" class="chip add" data-acc-add aria-label="Добавить счёт">+ счёт</button>';

  document.querySelectorAll('#currency button').forEach((b) => {
    const on = b.dataset.cur === S.settings.currency;
    b.classList.toggle('on', on);
    b.setAttribute('aria-checked', on);
  });

  const income = S.kind === 'income';
  $('kind-chip').textContent = income ? 'Доход' : 'Расход';
  $('kind-chip').classList.toggle('income', income);
  $('kind-chip').setAttribute('aria-pressed', income);
  $('amount').classList.toggle('income', income);
  $('cats').setAttribute('aria-label', income ? 'Категория дохода. Нажатие сохраняет доход' : 'Категория. Нажатие сохраняет расход');
  const bal = accBalance(S.settings.account);
  $('acc-balance').hidden = !bal.tracked;
  $('acc-balance').textContent = 'Остаток: ' + balanceText(bal);

  $('cats').innerHTML = sortedCategories(S.kind).map((c) =>
    `<button type="button" class="cat" data-cat="${esc(c.id)}" style="--c:${catColor(c)}"><span class="em">${esc(c.emoji || '•')}</span><span class="nm">${esc(c.name)}</span></button>`
  ).join('');

  const isToday = S.date === todayStr();
  $('date-label').textContent = isToday ? 'Сегодня' : dayLabel(S.date).replace(/, ..$/, '');
  $('date-chip').classList.toggle('other', !isToday);
  $('date-input').value = S.date;
  $('date-input').max = todayStr();

  const today = todayStr();
  $('sum-today').textContent = money(sumKgs(expenses().filter((t) => t.date === today)), 'KGS');
  const mName = MONTHS[new Date().getMonth()];
  $('sum-month-label').textContent = mName[0].toUpperCase() + mName.slice(1);
  $('sum-month').textContent = money(sumKgs(expenses().filter((t) => t.date.startsWith(today.slice(0, 7)))), 'KGS');
  renderAmount();
}

function renderAmount() {
  const usd = S.settings.currency === 'USD';
  const raw = S.input;
  let shown = '0';
  if (raw) {
    const [i, f] = raw.split(',');
    shown = (i || '0').replace(/\B(?=(\d{3})+(?!\d))/g, NBSP) + (raw.includes(',') ? ',' + (f || '') : '');
  }
  $('amount-num').textContent = shown;
  $('amount-cur').textContent = curSign(S.settings.currency);
  const el = $('amount');
  el.classList.toggle('zero', !raw);
  el.classList.toggle('usd', usd);
  el.classList.toggle('long', shown.length > 8);
  const rl = $('rate-line');
  rl.hidden = !usd;
  if (usd) {
    const n = parseNum(raw) || 0;
    rl.textContent = (n ? '≈ ' + money(n * S.settings.usdRate, 'KGS') + ', ' : '') + 'курс ' + fmt(S.settings.usdRate);
  }
}

function pressKey(k) {
  let v = S.input;
  if (k === 'back') v = v.slice(0, -1);
  else if (k === ',') { if (!v.includes(',')) v = (v || '0') + ','; }
  else {
    const [i, f] = v.split(',');
    if (v.includes(',')) { if (f.length >= 2) return; }
    else if (i.length >= 9) return;
    v = v === '0' ? k : v + k;
  }
  S.input = v;
  renderAmount();
}

async function saveQuick(categoryId) {
  const amount = round2(parseNum(S.input));
  if (!(amount > 0)) {
    const el = $('amount');
    el.classList.remove('shake'); void el.offsetWidth; el.classList.add('shake');
    toast('Сначала введите сумму');
    return;
  }
  const currency = S.settings.currency;
  const rate = currency === 'USD' ? S.settings.usdRate : 1;
  const income = S.kind === 'income';
  const t = {
    id: uid(), amount, currency, rate, amountKgs: round2(amount * rate),
    categoryId, accountId: S.settings.account, date: S.date, ts: Date.now(),
    note: $('note').value.trim(),
  };
  if (income) t.type = 'income';
  try {
    await dbPut('tx', t);
  } catch (e) {
    toast('Не сохранилось: ' + (e && e.message || 'ошибка хранилища'));
    return;
  }
  S.tx.push(t);
  S.input = '';
  S.kind = 'expense'; /* доход вводится редко: после него экран снова готов к расходам */
  $('note').value = '';
  $('note').blur();
  refresh();
  toast((income ? 'Доход: +' : 'Сохранено: ') + money(amount, currency) + ', ' + catById(categoryId).name, 'Отменить', async () => {
    await dbDel('tx', t.id);
    S.tx = S.tx.filter((x) => x.id !== t.id);
    S.input = String(amount).replace('.', ',');
    S.kind = income ? 'income' : 'expense';
    refresh();
    toast(income ? 'Доход отменён' : 'Расход отменён');
  });
}

/* ================= плашка ================= */
let toastTimer = 0;
function toast(text, actionLabel, action) {
  const el = $('toast');
  el.innerHTML = '';
  const span = document.createElement('span');
  span.textContent = text;
  el.appendChild(span);
  if (actionLabel) {
    const b = document.createElement('button');
    b.type = 'button'; b.textContent = actionLabel;
    b.onclick = () => { el.hidden = true; action(); };
    el.appendChild(b);
  }
  el.hidden = true; void el.offsetWidth; el.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { el.hidden = true; }, actionLabel ? 5000 : 2200);
}

/* ================= форма в выезжающей панели ================= */
let sheetCtx = null;
function openSheet({ title, fields, saveLabel, onSave, deleteLabel, onDelete, extras, note }) {
  sheetCtx = { fields, onSave, onDelete, extras };
  const html = [`<h3>${esc(title)}</h3>`];
  const one = (f) => {
    let control;
    if (f.type === 'swatches') {
      return `<div class="field"><span>${esc(f.label)}</span></div><div class="swatches" role="radiogroup" aria-label="${esc(f.label)}">` + f.options.map((v) =>
        `<label style="--c:${v}"><input type="radio" name="${f.name}" value="${v}"${v === f.value ? ' checked' : ''} aria-label="Цвет ${v}"><i></i></label>`).join('') + '</div>';
    }
    if (f.type === 'select') {
      control = `<select name="${f.name}">` + f.options.map(([v, l]) =>
        `<option value="${esc(v)}"${v === f.value ? ' selected' : ''}>${esc(l)}</option>`).join('') + '</select>';
    } else {
      const attrs = f.type === 'decimal' ? 'type="text" inputmode="decimal"' : f.type === 'date' ? `type="date" max="${todayStr()}"`
        : f.type === 'email' ? 'type="email" inputmode="email" autocapitalize="none" autocorrect="off" spellcheck="false"'
        : f.type === 'password' ? 'type="password"' : 'type="text"';
      control = `<input name="${f.name}" ${attrs} value="${esc(f.value)}" autocomplete="${f.autocomplete || 'off'}"${f.maxlength ? ` maxlength="${f.maxlength}"` : ''}${f.placeholder ? ` placeholder="${esc(f.placeholder)}"` : ''}>`;
    }
    return `<label class="field"><span>${esc(f.label)}</span>${control}</label>`;
  };
  for (const f of fields) {
    html.push(Array.isArray(f) ? `<div class="two">${f.map(one).join('')}</div>` : one(f));
  }
  if (note) html.push(`<p class="hint">${esc(note)}</p>`);
  html.push('<div class="err" id="sheet-err" hidden></div>');
  html.push(`<button class="btn" type="submit">${esc(saveLabel || 'Сохранить')}</button>`);
  if (onDelete) html.push(`<button class="btn danger" type="button" data-sheet-delete>${esc(deleteLabel || 'Удалить')}</button>`);
  (extras || []).forEach((x, i) => html.push(`<button class="btn light" type="button" data-sheet-extra="${i}">${esc(x.label)}</button>`));
  html.push('<button class="btn light" type="button" data-sheet-close>Отмена</button>');
  $('sheet').innerHTML = html.join('');
  $('sheet-back').hidden = false;
}
function closeSheet() { $('sheet-back').hidden = true; sheetCtx = null; syncKick(); }
function sheetValues() {
  const values = {};
  new FormData($('sheet')).forEach((v, k) => { values[k] = String(v).trim(); });
  return values;
}
let sheetBusy = false;
async function sheetRun(fn) {
  if (sheetBusy) return;
  sheetBusy = true;
  $('sheet-err').hidden = true;
  try {
    const err = await fn(sheetValues());
    if (err) sheetError(err); else if (err !== false) closeSheet();
  } finally { sheetBusy = false; }
}
function sheetError(msg) { const e = $('sheet-err'); e.textContent = msg; e.hidden = false; }

$('sheet').addEventListener('submit', async (ev) => {
  ev.preventDefault();
  if (sheetCtx) await sheetRun(sheetCtx.onSave);
});
$('sheet-back').addEventListener('click', async (ev) => {
  if (ev.target === $('sheet-back') || ev.target.closest('[data-sheet-close]')) return closeSheet();
  const extra = ev.target.closest('[data-sheet-extra]');
  if (extra && sheetCtx) return sheetRun(sheetCtx.extras[Number(extra.dataset.sheetExtra)].onClick);
  if (ev.target.closest('[data-sheet-delete]') && sheetCtx) {
    const done = await sheetCtx.onDelete();
    if (done !== false) closeSheet();
  }
});

/* ================= история ================= */
function txSorted() {
  return S.tx.slice().sort((a, b) => (a.date < b.date ? 1 : a.date > b.date ? -1 : b.ts - a.ts));
}
const OUTSIDE = 'вне учёта';
function txTitle(t) {
  const k = txType(t);
  return k === 'transfer' ? 'Перевод' : k === 'adjust' ? 'Сверка остатка' : catById(t.categoryId).name;
}
function txRow(t) {
  const k = txType(t);
  const usd = t.currency === 'USD';
  let c = catById(t.categoryId), sub, sum, cls = '';
  if (k === 'transfer') {
    c = { emoji: '🔁', color: '#90A4AE', id: 'x' };
    const from = t.accountId ? accById(t.accountId).name : OUTSIDE, to = t.toAccountId ? accById(t.toAccountId).name : OUTSIDE;
    sub = [from + ' → ' + to, t.note].filter(Boolean).join(', ');
    sum = money(t.amount, t.currency) + (t.toAmount > 0 ? `<small>→ ${money(t.toAmount, t.toCurrency)}</small>` : '');
    cls = ' muted';
  } else if (k === 'adjust') {
    c = { emoji: '⚖️', color: '#90A4AE', id: 'x' };
    sub = [accById(t.accountId).name, t.note].filter(Boolean).join(', ');
    sum = signed((t.dir < 0 ? -1 : 1) * t.amount, t.currency);
    cls = ' muted';
  } else {
    sub = [accById(t.accountId).name, t.note].filter(Boolean).join(', ');
    sum = (k === 'income' ? '+' : '') + money(t.amount, t.currency) + (usd ? `<small>${money(t.amountKgs, 'KGS')}</small>` : '');
    if (k === 'income') cls = ' plus';
  }
  return `<button type="button" class="row" data-tx="${esc(t.id)}">
    <span class="em" style="--c:${catColor(c)}">${esc(c.emoji || '•')}</span>
    <span class="mid"><span class="t">${esc(txTitle(t))}</span><span class="s">${esc(sub)}</span></span>
    <span class="sum${cls}">${sum}</span>
  </button>`;
}
function renderList() {
  const v = $('view-list');
  if (!S.tx.length) {
    v.innerHTML = '<h1>История</h1><div class="empty"><b>Пока пусто</b>Введите сумму и нажмите категорию. Расход появится здесь.</div>';
    return;
  }
  if (S.filterAcc && !S.accounts.some((a) => a.id === S.filterAcc)) S.filterAcc = '';
  const accs = S.accounts.filter((a) => !a.archived || a.id === S.filterAcc).sort((a, b) => a.order - b.order);
  v.innerHTML = `<h1>История</h1>
    <input type="search" id="search" class="search" placeholder="Поиск по категории или заметке" value="${esc(S.query)}" autocomplete="off" enterkeyhint="search">
    <div class="chips filters">
      <button type="button" class="chip${S.filterAcc ? '' : ' on'}" data-facc="">Все счета</button>
      ${accs.map((a) => `<button type="button" class="chip${a.id === S.filterAcc ? ' on' : ''}" data-facc="${esc(a.id)}">${esc(a.name)}</button>`).join('')}
    </div>
    <div id="list-body"></div>`;
  renderListBody();
}
function renderListBody() {
  const q = S.query.trim().toLowerCase();
  const all = txSorted().filter((t) =>
    (!S.filterAcc || t.accountId === S.filterAcc || t.toAccountId === S.filterAcc) &&
    (!q || txTitle(t).toLowerCase().includes(q) || (t.note || '').toLowerCase().includes(q)));
  const body = $('list-body');
  if (!all.length) {
    body.innerHTML = '<div class="empty"><b>Ничего не найдено</b>Измените поиск или выберите «Все счета».</div>';
    return;
  }
  const totals = {};
  for (const t of all) if (isExpense(t)) totals[t.date] = (totals[t.date] || 0) + t.amountKgs;
  const shown = all.slice(0, S.listLimit);
  const out = [];
  let day = null;
  for (const t of shown) {
    if (t.date !== day) {
      if (day !== null) out.push('</div>');
      day = t.date;
      out.push(`<div class="day-head"><span>${esc(dayLabel(day))}</span><b>${totals[day] ? money(totals[day], 'KGS') : ''}</b></div><div class="card">`);
    }
    out.push(txRow(t));
  }
  out.push('</div>');
  if (all.length > shown.length) out.push('<p></p><button type="button" class="btn light" data-more>Показать ещё</button>');
  body.innerHTML = out.join('');
}

function editTx(id) {
  const t = S.tx.find((x) => x.id === id);
  if (!t) return;
  const kind = txType(t);
  if (kind === 'transfer') return editTransfer(t);
  if (kind === 'adjust') return editAdjust(t);
  const income = kind === 'income';
  const W = income ? ['доход', 'Доход'] : ['расход', 'Расход'];
  const cats = S.categories.filter((c) => (!c.archived && catKind(c) === kind) || c.id === t.categoryId).sort((a, b) => a.order - b.order);
  const accs = S.accounts.filter((a) => !a.archived || a.id === t.accountId).sort((a, b) => a.order - b.order);
  openSheet({
    title: 'Изменить ' + W[0],
    fields: [
      [{ name: 'amount', label: 'Сумма', type: 'decimal', value: String(t.amount).replace('.', ',') },
       { name: 'currency', label: 'Валюта', type: 'select', value: t.currency, options: [['KGS', 'Сом'], ['USD', 'Доллар']] }],
      { name: 'rate', label: 'Курс доллара (нужен только для сумм в $)', type: 'decimal', value: String(t.currency === 'USD' ? t.rate : S.settings.usdRate).replace('.', ',') },
      [{ name: 'categoryId', label: 'Категория', type: 'select', value: t.categoryId, options: cats.map((c) => [c.id, (c.emoji ? c.emoji + ' ' : '') + c.name]) },
       { name: 'accountId', label: 'Счёт', type: 'select', value: t.accountId, options: accs.map((a) => [a.id, a.name]) }],
      { name: 'date', label: 'Дата', type: 'date', value: t.date },
      { name: 'note', label: 'Заметка', type: 'text', value: t.note || '', maxlength: 120 },
    ],
    onSave: async (v) => {
      const amount = round2(parseNum(v.amount));
      if (!(amount > 0)) return 'Введите сумму больше нуля.';
      let rate = 1;
      if (v.currency === 'USD') {
        rate = parseNum(v.rate);
        if (!(rate > 0)) return 'Введите курс доллара, например 87,5.';
      }
      if (!/^\d{4}-\d{2}-\d{2}$/.test(v.date)) return 'Выберите дату.';
      const next = Object.assign({}, t, {
        amount, currency: v.currency, rate, amountKgs: round2(amount * rate),
        categoryId: v.categoryId, accountId: v.accountId, date: v.date, note: v.note,
      });
      await dbPut('tx', next);
      S.tx[S.tx.indexOf(t)] = next;
      refresh();
      toast('Изменения сохранены');
    },
    deleteLabel: 'Удалить ' + W[0],
    onDelete: async () => {
      await dbDel('tx', t.id);
      S.tx = S.tx.filter((x) => x.id !== t.id);
      refresh();
      toast(W[1] + ' удалён', 'Вернуть', async () => {
        await dbPut('tx', t);
        S.tx.push(t);
        refresh();
      });
    },
  });
}

/* ================= счета и баланс ================= */
function renderAccounts() {
  const v = $('view-accounts');
  const all = balances();
  const accs = activeAccounts();
  const tot = { KGS: 0, USD: 0 };
  accs.forEach((a) => { const b = accBalance(a.id, all); if (b.tracked) { tot.KGS += b.KGS; tot.USD += b.USD; } });
  tot.KGS = round2(tot.KGS); tot.USD = round2(tot.USD);
  const any = accs.some((a) => accBalance(a.id, all).tracked);
  const rows = accs.map((a) => {
    const b = accBalance(a.id, all);
    return `<div class="row acc-row">
      <button type="button" class="mid" data-acc-open="${esc(a.id)}" aria-label="История по счёту ${esc(a.name)}">
        <span class="t">${esc(a.name)}</span>
        <span class="s">${b.tracked ? 'Операции по счёту' : 'Остаток не задан'}</span>
      </button>
      ${b.tracked ? `<span class="sum${b.KGS < 0 || b.USD < 0 ? ' neg' : ''}">${money(b.KGS, 'KGS')}${b.USD ? `<small class="usd">${money(b.USD, 'USD')}</small>` : ''}</span>` : ''}
      <button type="button" class="chip" data-reconcile="${esc(a.id)}">${b.tracked ? 'Сверить' : 'Указать остаток'}</button>
    </div>`;
  }).join('');
  v.innerHTML = `<h1>Счета</h1>
    <div class="total-card">
      <small>Всего на счетах</small>
      ${any ? `<b>${money(tot.KGS, 'KGS')}</b>${tot.USD ? `<b class="usd">${money(tot.USD, 'USD')}</b><small>вместе примерно ${money(tot.KGS + tot.USD * S.settings.usdRate, 'KGS')} по курсу ${fmt(S.settings.usdRate)}</small>` : ''}`
        : '<b class="none">остатки не заданы</b>'}
    </div>
    <div class="card">${rows}
      <button type="button" class="row" data-acc-add><span class="mid"><span class="t">+ Добавить счёт или банк</span></span></button>
    </div>
    <p></p>
    <button type="button" class="btn light" data-transfer>Перевод между счетами</button>
    <p class="hint">${any ? 'Остаток считается сам: стартовая сумма плюс доходы минус расходы. Если он разошёлся с реальным, нажмите «Сверить» и введите, сколько на счёте на самом деле.'
      : 'Нажмите «Указать остаток» и введите, сколько сейчас на счёте. Дальше остаток будет считаться сам: плюс доходы, минус расходы.'} Перевод (например, сняли наличные с карты) не считается расходом.</p>`;
}

/* поправка остатка: одна запись на валюту, только если есть разница (или остаток задаётся впервые) */
function adjustTx(accountId, currency, delta, date, note) {
  const amount = round2(Math.abs(delta));
  const rate = currency === 'USD' ? S.settings.usdRate : 1;
  return {
    id: uid(), type: 'adjust', dir: delta < 0 ? -1 : 1, amount, currency, rate, amountKgs: round2(amount * rate),
    accountId, date: date || todayStr(), ts: Date.now(), note: note || '',
  };
}
async function saveTxs(list) {
  if (!list.length) return;
  await dbTx(['tx', 'outbox'], 'readwrite', (t) => {
    list.forEach((x) => { t.objectStore('tx').put(x); mark(t, 'tx', x.id); });
  });
  S.tx.push(...list);
  syncKick();
}
function reconcile(id) {
  const a = S.accounts.find((x) => x.id === id);
  if (!a) return;
  const b = accBalance(id);
  const show = (n) => String(n).replace('.', ',');
  openSheet({
    title: (b.tracked ? 'Сверить: ' : 'Остаток: ') + a.name,
    saveLabel: b.tracked ? 'Сверить' : 'Сохранить остаток',
    fields: [[
      { name: 'kgs', label: 'Сейчас на счёте, сом', type: 'decimal', value: b.tracked ? show(b.KGS) : '', placeholder: '0' },
      { name: 'usd', label: 'Сейчас на счёте, $', type: 'decimal', value: b.tracked && b.USD ? show(b.USD) : '', placeholder: '0' },
    ]],
    note: b.tracked ? 'Введите, сколько на счёте на самом деле. Разница запишется в историю как «Сверка остатка» и не попадёт в расходы и доходы.'
      : 'Введите, сколько на счёте прямо сейчас. Уже записанные расходы в этой сумме учтены, дважды они не вычтутся. Доллары можно не заполнять.',
    onSave: async (v) => {
      const list = [];
      for (const [key, cur] of [['kgs', 'KGS'], ['usd', 'USD']]) {
        if (v[key] === '') continue;
        const n = round2(parseNum(v[key]));
        if (!Number.isFinite(n)) return 'Введите сумму числом, например 12500.';
        const delta = round2(n - b[cur]);
        if (delta) list.push(adjustTx(id, cur, delta, null, b.tracked ? '' : 'Стартовый остаток'));
      }
      /* остаток задаётся впервые и совпал с расчётным: нулевая запись, чтобы счёт считался настроенным */
      if (!list.length && !b.tracked) list.push(adjustTx(id, 'KGS', 0, null, 'Стартовый остаток'));
      await saveTxs(list);
      refresh();
      toast(!list.length ? 'Остаток совпадает, поправка не нужна'
        : b.tracked ? 'Остаток исправлен: ' + list.map((x) => signed(x.dir * x.amount, x.currency)).join(', ') : 'Остаток сохранён');
    },
  });
}
function editAdjust(t) {
  openSheet({
    title: 'Сверка остатка',
    fields: [
      { name: 'delta', label: 'Поправка, ' + (t.currency === 'USD' ? '$' : 'сом') + ' (с минусом, если денег оказалось меньше)', type: 'text', value: String((t.dir < 0 ? -1 : 1) * t.amount).replace('.', ',') },
      { name: 'date', label: 'Дата', type: 'date', value: t.date },
    ],
    note: 'Счёт: ' + accById(t.accountId).name + '. Эта запись меняет только остаток счёта.',
    onSave: async (v) => {
      const d = round2(parseNum(v.delta.replace('−', '-')));
      if (!Number.isFinite(d)) return 'Введите поправку числом, например -500.';
      if (!/^\d{4}-\d{2}-\d{2}$/.test(v.date)) return 'Выберите дату.';
      const next = Object.assign({}, t, { dir: d < 0 ? -1 : 1, amount: Math.abs(d), amountKgs: round2(Math.abs(d) * (t.rate || 1)), date: v.date });
      await dbPut('tx', next);
      S.tx[S.tx.indexOf(t)] = next;
      refresh();
      toast('Изменения сохранены');
    },
    deleteLabel: 'Удалить поправку',
    onDelete: () => removeTx(t, 'Поправка удалена'),
  });
}
async function removeTx(t, text) {
  await dbDel('tx', t.id);
  S.tx = S.tx.filter((x) => x.id !== t.id);
  refresh();
  toast(text, 'Вернуть', async () => {
    await dbPut('tx', t);
    S.tx.push(t);
    refresh();
  });
}

/* перевод между счетами; t — существующая запись или null */
function editTransfer(t) {
  const accs = S.accounts.filter((a) => !a.archived || (t && (a.id === t.accountId || a.id === t.toAccountId))).sort((a, b) => a.order - b.order);
  const opts = accs.map((a) => [a.id, a.name]);
  if (t && (!t.accountId || !t.toAccountId)) opts.push(['', 'Вне учёта']);
  const from = t ? t.accountId : S.settings.account;
  const to = t ? t.toAccountId : (accs.find((a) => a.id !== from) || accs[0]).id;
  const show = (n) => (n ? String(n).replace('.', ',') : '');
  openSheet({
    title: t ? 'Изменить перевод' : 'Перевод между счетами',
    saveLabel: t ? 'Сохранить' : 'Перевести',
    fields: [
      [{ name: 'from', label: 'Откуда', type: 'select', value: from, options: opts },
       { name: 'to', label: 'Куда', type: 'select', value: to, options: opts }],
      [{ name: 'amount', label: 'Сумма', type: 'decimal', value: t ? show(t.amount) : '' },
       { name: 'currency', label: 'Валюта', type: 'select', value: t ? t.currency : 'KGS', options: [['KGS', 'Сом'], ['USD', 'Доллар']] }],
      { name: 'toAmount', label: 'Получено в другой валюте (только при обмене)', type: 'decimal', value: t ? show(t.toAmount) : '', placeholder: 'Пусто, если валюта та же' },
      { name: 'date', label: 'Дата', type: 'date', value: t ? t.date : todayStr() },
      { name: 'note', label: 'Заметка', type: 'text', value: t ? t.note || '' : '', maxlength: 120 },
    ],
    note: 'Перевод не считается расходом. При обмене валюты укажите, сколько отдали и сколько получили: например, 8 750 сом и 100 долларов.',
    onSave: async (v) => {
      const amount = round2(parseNum(v.amount));
      if (!(amount > 0)) return 'Введите сумму больше нуля.';
      let toAmount = 0;
      if (v.toAmount !== '') {
        toAmount = round2(parseNum(v.toAmount));
        if (!(toAmount > 0)) return 'Сумма в другой валюте должна быть больше нуля. Оставьте поле пустым, если валюта та же.';
      }
      if (v.from === v.to && !toAmount) return 'Выберите разные счета. Один и тот же счёт подходит только для обмена валюты.';
      if (!/^\d{4}-\d{2}-\d{2}$/.test(v.date)) return 'Выберите дату.';
      const rate = v.currency === 'USD' ? (t && t.currency === 'USD' ? t.rate : S.settings.usdRate) : 1;
      const next = Object.assign({}, t || { id: uid(), ts: Date.now() }, {
        type: 'transfer', amount, currency: v.currency, rate, amountKgs: round2(amount * rate),
        accountId: v.from, toAccountId: v.to, date: v.date, note: v.note,
      });
      delete next.toAmount; delete next.toCurrency; delete next.categoryId;
      if (toAmount) { next.toAmount = toAmount; next.toCurrency = v.currency === 'USD' ? 'KGS' : 'USD'; }
      await dbPut('tx', next);
      if (t) S.tx[S.tx.indexOf(t)] = next; else S.tx.push(next);
      refresh();
      toast(t ? 'Изменения сохранены' : 'Перевод записан: ' + money(amount, v.currency));
    },
    deleteLabel: 'Удалить перевод',
    onDelete: t ? () => removeTx(t, 'Перевод удалён') : null,
  });
}

/* ================= аналитика ================= */
function periodRange() {
  const d = parseDate(S.cursor);
  let from, to, label;
  if (S.period === 'day') { from = to = S.cursor; label = dayLabel(S.cursor); }
  else if (S.period === 'week') {
    const a = new Date(d); a.setDate(d.getDate() - ((d.getDay() + 6) % 7));
    const b = new Date(a); b.setDate(a.getDate() + 6);
    from = dateStr(a); to = dateStr(b);
    label = (a.getMonth() === b.getMonth() ? a.getDate() : a.getDate() + ' ' + MONTHS_GEN[a.getMonth()]) + ' – ' + b.getDate() + ' ' + MONTHS_GEN[b.getMonth()];
  } else if (S.period === 'month') {
    from = dateStr(new Date(d.getFullYear(), d.getMonth(), 1)); to = dateStr(new Date(d.getFullYear(), d.getMonth() + 1, 0));
    label = MONTHS[d.getMonth()] + ' ' + d.getFullYear(); label = label[0].toUpperCase() + label.slice(1);
  } else { from = d.getFullYear() + '-01-01'; to = d.getFullYear() + '-12-31'; label = d.getFullYear() + ' год'; }
  return { from, to, label, atEnd: to >= todayStr() };
}
function shiftCursor(dir) {
  const d = parseDate(S.cursor);
  if (S.period === 'day') d.setDate(d.getDate() + dir);
  else if (S.period === 'week') d.setDate(d.getDate() + 7 * dir);
  else if (S.period === 'month') { d.setDate(1); d.setMonth(d.getMonth() + dir); }
  else { d.setDate(1); d.setFullYear(d.getFullYear() + dir); }
  S.cursor = dateStr(d) > todayStr() ? todayStr() : dateStr(d);
  S.openCat = '';
  renderStats();
}
function renderStats() {
  const v = $('view-stats');
  const { from, to, label, atEnd } = periodRange();
  const list = expenses().filter((t) => t.date >= from && t.date <= to);
  const total = sumKgs(list);
  const incomeSum = sumKgs(S.tx.filter((t) => t.type === 'income' && t.date >= from && t.date <= to));
  const usd = round2(list.filter((t) => t.currency === 'USD').reduce((a, t) => a + t.amount, 0));
  const sub = [];
  if (usd) sub.push('в долларах ' + money(usd, 'USD'));
  if (S.period !== 'day' && total) {
    const end = atEnd ? todayStr() : to;
    const days = Math.round((parseDate(end) - parseDate(from)) / 864e5) + 1;
    sub.push('в среднем ' + money(Math.round(total / days), 'KGS') + ' в день');
  }

  const sums = new Map();
  for (const t of list) sums.set(t.categoryId, (sums.get(t.categoryId) || 0) + t.amountKgs);
  const cats = [...sums.entries()].sort((a, b) => b[1] - a[1]).map(([id, sum]) => ({ id, sum, c: catById(id), pct: total ? (sum / total) * 100 : 0 }));

  let acc = 0;
  const gap = cats.length > 1 ? 0.7 : 0;
  const arcs = cats.map((x) => {
    const len = Math.max(x.pct - gap, 0.3);
    const el = `<circle cx="21" cy="21" r="15.9155" stroke="${catColor(x.c)}" stroke-width="5" stroke-dasharray="${len.toFixed(2)} ${(100 - len).toFixed(2)}" stroke-dashoffset="${(-acc).toFixed(2)}"/>`;
    acc += x.pct;
    return el;
  }).join('');
  const totalText = fmt(total);

  const catRows = cats.map((x) => {
    const open = S.openCat === x.id;
    const rows = open ? list.filter((t) => t.categoryId === x.id).sort((a, b) => (a.date < b.date ? 1 : a.date > b.date ? -1 : b.ts - a.ts)) : [];
    return `<button type="button" class="bar-row" data-open-cat="${esc(x.id)}" aria-expanded="${open}" style="--c:${catColor(x.c)}">
        <span class="bar-top"><span class="dot"></span><span class="t">${esc((x.c.emoji ? x.c.emoji + ' ' : '') + x.c.name)}</span><span class="v">${money(x.sum, 'KGS')}<small>${Math.round(x.pct)}%</small></span></span>
        <span class="bar" style="display:block"><i style="width:${Math.max(x.pct, 1.5).toFixed(1)}%"></i></span>
      </button>${open ? `<div class="sub-list">${rows.map((t) => txRow(Object.assign({}, t, { note: [dayLabel(t.date).replace(/, ..$/, ''), t.note].filter(Boolean).join(', ') }))).join('')}</div>` : ''}`;
  }).join('');

  const accSums = new Map();
  for (const t of list) accSums.set(t.accountId, (accSums.get(t.accountId) || 0) + t.amountKgs);
  const accRows = [...accSums.entries()].sort((a, b) => b[1] - a[1]).map(([id, sum]) => {
    const pct = total ? (sum / total) * 100 : 0;
    return `<div class="bar-row"><span class="bar-top"><span class="t">${esc(accById(id).name)}</span><span class="v">${money(sum, 'KGS')}<small>${Math.round(pct)}%</small></span></span></div>`;
  }).join('');

  const seg = [['day', 'День'], ['week', 'Неделя'], ['month', 'Месяц'], ['year', 'Год']];
  v.innerHTML = `
    <div class="period"><div class="seg" role="radiogroup" aria-label="Период">
      ${seg.map(([k, l]) => `<button type="button" data-period="${k}" class="${S.period === k ? 'on' : ''}">${l}</button>`).join('')}
    </div></div>
    <div class="nav">
      <button type="button" data-shift="-1" aria-label="Раньше">‹</button>
      <span class="lbl">${esc(label)}</span>
      <button type="button" data-shift="1" aria-label="Позже"${atEnd ? ' disabled' : ''}>›</button>
    </div>
    <div class="donut">
      <svg viewBox="0 0 42 42" aria-hidden="true"><circle cx="21" cy="21" r="15.9155" stroke="var(--surface2)" stroke-width="5"/>${arcs}</svg>
      <div class="hole"><b class="total${totalText.length > 9 ? ' long' : ''}">${totalText}${NBSP}с</b><small>${list.length ? plural(list.length, ['расход', 'расхода', 'расходов']) : 'расходов нет'}</small></div>
    </div>
    <div class="total-sub">${esc(sub.join(', '))}</div>
    ${incomeSum ? `<div class="income-line">Доходы за период: <b>+${money(incomeSum, 'KGS')}</b></div>` : ''}
    ${list.length ? `
      <h2>По категориям</h2>
      <div class="card">${catRows}</div>
      <h2>По счетам</h2>
      <div class="card">${accRows}</div>
    ` : '<div class="empty">За этот период расходов нет.</div>'}
  `;
}
function plural(n, forms) {
  const a = n % 10, b = n % 100;
  return n + ' ' + (a === 1 && b !== 11 ? forms[0] : a >= 2 && a <= 4 && (b < 10 || b >= 20) ? forms[1] : forms[2]);
}

/* ================= настройки ================= */
function renderSettings() {
  const v = $('view-settings');
  const last = S.settings.lastBackup;
  const cloud = !!(window.Sync && window.Sync.signedIn());
  const stale = !cloud && S.tx.length && (!last || Date.now() - last > 14 * 864e5);
  const lastText = last ? 'Последняя копия: ' + dayLabel(dateStr(new Date(last))).toLowerCase() + '.' : 'Копию ещё не делали.';
  v.innerHTML = `
    <h1>Настройки</h1>

    <h2>Облако</h2>
    <div id="cloud-box">${window.Sync ? window.Sync.html() : ''}</div>

    <h2>Курс доллара</h2>
    <div class="card">
      <button type="button" class="row" data-rate>
        <span class="mid"><span class="t">1 $ = ${fmt(S.settings.usdRate)} сом</span><span class="s">Применяется к новым расходам в долларах</span></span>
        <span class="chev">Изменить</span>
      </button>
    </div>

    <h2>Счета</h2>
    <div class="card">
      ${activeAccounts().map((a) => `<button type="button" class="row" data-edit-acc="${esc(a.id)}"><span class="mid"><span class="t">${esc(a.name)}</span></span><span class="chev">Изменить</span></button>`).join('')}
      <button type="button" class="row" data-acc-add><span class="mid"><span class="t">+ Добавить счёт или банк</span></span></button>
    </div>

    <h2>Категории</h2>
    <div class="card">
      ${activeCategories().sort((a, b) => a.order - b.order).map((c) => `<button type="button" class="row" data-edit-cat="${esc(c.id)}"><span class="em" style="--c:${catColor(c)}">${esc(c.emoji || '•')}</span><span class="mid"><span class="t">${esc(c.name)}</span></span><span class="chev">Изменить</span></button>`).join('')}
      <button type="button" class="row" data-cat-add><span class="mid"><span class="t">+ Добавить категорию</span></span></button>
    </div>

    <h2>Категории доходов</h2>
    <div class="card">
      ${activeCategories('income').sort((a, b) => a.order - b.order).map((c) => `<button type="button" class="row" data-edit-cat="${esc(c.id)}"><span class="em" style="--c:${catColor(c)}">${esc(c.emoji || '•')}</span><span class="mid"><span class="t">${esc(c.name)}</span></span><span class="chev">Изменить</span></button>`).join('')}
      <button type="button" class="row" data-cat-add="income"><span class="mid"><span class="t">+ Добавить категорию дохода</span></span></button>
    </div>

    <h2>Выписка из банка</h2>
    <button type="button" class="btn light" data-statement>Импорт выписки МБАНК</button>
    <p class="hint">В приложении МБАНК сформируйте выписку по счёту в формате Excel (.xls) и выберите её здесь. Перед сохранением вы увидите список операций и сможете поправить категории. Зачисления попадут в доходы. Файл никуда не отправляется.</p>

    <h2>Резервная копия</h2>
    ${stale ? '<div class="warn">Данные хранятся только в этом телефоне. Сохраните копию, чтобы не потерять их.</div>' : ''}
    <button type="button" class="btn" data-export>Сохранить копию в файл</button>
    <button type="button" class="btn light" data-import>Восстановить из файла</button>
    <p class="hint">${esc(lastText)} Файл удобно класть в «Файлы» или iCloud Drive. Записей в приложении: ${S.tx.length}.</p>

    <h2>О приложении</h2>
    <div class="card">
      <div class="row"><span class="mid"><span class="t">Версия ${APP_VERSION}</span><span class="s">от ${APP_DATE}</span></span></div>
      <button type="button" class="row" data-update><span class="mid"><span class="t">Проверить обновление</span><span class="s">Скачает новую версию, если она вышла. Данные не затрагиваются</span></span></button>
    </div>
  `;
}

function editRate() {
  openSheet({
    title: 'Курс доллара',
    fields: [{ name: 'rate', label: 'Сколько сомов за 1 доллар', type: 'decimal', value: String(S.settings.usdRate).replace('.', ',') }],
    onSave: async (v) => {
      const r = parseNum(v.rate);
      if (!(r > 0)) return 'Введите число, например 87,5.';
      await setSetting('usdRate', round2(r));
      refresh();
      toast('Курс обновлён. Старые расходы не пересчитываются');
    },
  });
}

function editAccount(id) {
  const a = id ? S.accounts.find((x) => x.id === id) : null;
  openSheet({
    title: a ? 'Счёт' : 'Новый счёт',
    saveLabel: a ? 'Сохранить' : 'Добавить счёт',
    fields: [{ name: 'name', label: 'Название', type: 'text', value: a ? a.name : '', maxlength: 24, placeholder: 'Например, Оптима Банк' }],
    onSave: async (v) => {
      if (!v.name) return 'Введите название счёта.';
      if (activeAccounts().some((x) => x !== a && x.name.toLowerCase() === v.name.toLowerCase())) return 'Счёт с таким названием уже есть.';
      if (a) { a.name = v.name; await dbPut('accounts', a); }
      else {
        const n = { id: uid(), name: v.name, order: Math.max(-1, ...S.accounts.map((x) => x.order)) + 1 };
        await dbPut('accounts', n);
        S.accounts.push(n);
        await setSetting('account', n.id);
      }
      refresh();
    },
    deleteLabel: 'Удалить счёт',
    onDelete: a ? async () => {
      if (activeAccounts().length <= 1) { sheetError('Должен остаться хотя бы один счёт.'); return false; }
      const used = S.tx.some((t) => t.accountId === a.id || t.toAccountId === a.id);
      if (!confirm(used ? `Удалить счёт «${a.name}»? Прошлые операции по нему останутся в истории.` : `Удалить счёт «${a.name}»?`)) return false;
      if (used) { a.archived = true; await dbPut('accounts', a); }
      else { await dbDel('accounts', a.id); S.accounts = S.accounts.filter((x) => x !== a); }
      if (S.settings.account === a.id) await setSetting('account', activeAccounts()[0].id);
      refresh();
    } : null,
  });
}

function editCategory(id, newKind) {
  const c = id ? S.categories.find((x) => x.id === id) : null;
  const kind = c ? catKind(c) : newKind === 'income' ? 'income' : 'expense';
  openSheet({
    title: c ? (kind === 'income' ? 'Категория дохода' : 'Категория') : kind === 'income' ? 'Новая категория дохода' : 'Новая категория',
    saveLabel: c ? 'Сохранить' : 'Добавить категорию',
    fields: [
      { name: 'name', label: 'Название', type: 'text', value: c ? c.name : '', maxlength: 20, placeholder: kind === 'income' ? 'Например, Подработка' : 'Например, Бензин' },
      { name: 'emoji', label: 'Значок (эмодзи)', type: 'text', value: c ? c.emoji : '', maxlength: 8, placeholder: kind === 'income' ? '💵' : '⛽' },
      { name: 'color', label: 'Цвет', type: 'swatches', value: c ? catColor(c) : PALETTE[S.categories.length % PALETTE.length], options: PALETTE },
    ],
    onSave: async (v) => {
      if (!v.name) return 'Введите название категории.';
      if (S.categories.some((x) => !x.archived && x !== c && x.name.toLowerCase() === v.name.toLowerCase())) return 'Такая категория уже есть.';
      if (c) { c.name = v.name; c.emoji = v.emoji; c.color = v.color; await dbPut('categories', c); }
      else {
        const n = { id: uid(), name: v.name, emoji: v.emoji, color: v.color, order: Math.max(-1, ...S.categories.map((x) => x.order)) + 1 };
        if (kind === 'income') n.kind = 'income';
        await dbPut('categories', n);
        S.categories.push(n);
      }
      refresh();
    },
    deleteLabel: 'Удалить категорию',
    onDelete: c ? async () => {
      if (activeCategories(kind).length <= 1) { sheetError('Должна остаться хотя бы одна категория.'); return false; }
      const used = S.tx.some((t) => t.categoryId === c.id);
      if (!confirm(used ? `Удалить категорию «${c.name}»? Прошлые записи по ней останутся в истории.` : `Удалить категорию «${c.name}»?`)) return false;
      if (used) { c.archived = true; await dbPut('categories', c); }
      else { await dbDel('categories', c.id); S.categories = S.categories.filter((x) => x !== c); }
      refresh();
    } : null,
  });
}

/* ================= резервная копия ================= */
async function exportBackup() {
  const data = {
    app: 'expense-tracker', version: 1, exportedAt: new Date().toISOString(),
    settings: { usdRate: S.settings.usdRate, merchantRules: S.settings.merchantRules || {} },
    accounts: S.accounts, categories: S.categories, tx: S.tx,
  };
  const name = 'rashody-' + todayStr() + '.json';
  const json = JSON.stringify(data, null, 1);
  let done = false;
  try {
    const file = new File([json], name, { type: 'application/json' });
    if (navigator.canShare && navigator.canShare({ files: [file] })) {
      await navigator.share({ files: [file] });
      done = true;
    }
  } catch (e) {
    if (e && e.name === 'AbortError') return;
  }
  if (!done) {
    const url = URL.createObjectURL(new Blob([json], { type: 'application/json' }));
    const a = document.createElement('a');
    a.href = url; a.download = name;
    document.body.appendChild(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 30000);
  }
  await setSetting('lastBackup', Date.now());
  renderSettings();
  toast('Копия сохранена: ' + name);
}

function validBackup(d) {
  const okTx = (t) => t && typeof t.id === 'string' && typeof t.amount === 'number' && (t.amount > 0 || (t.type === 'adjust' && t.amount === 0)) &&
    typeof t.amountKgs === 'number' && /^\d{4}-\d{2}-\d{2}$/.test(t.date) && (t.currency === 'KGS' || t.currency === 'USD');
  const okNamed = (x) => x && typeof x.id === 'string' && typeof x.name === 'string';
  return d && d.app === 'expense-tracker' && Array.isArray(d.tx) && Array.isArray(d.accounts) && Array.isArray(d.categories) &&
    d.accounts.length > 0 && d.categories.length > 0 && d.tx.every(okTx) && d.accounts.every(okNamed) && d.categories.every(okNamed);
}

async function importBackup(file) {
  let d;
  try { d = JSON.parse(await file.text()); } catch (e) { d = null; }
  if (!validBackup(d)) { toast('Это не файл копии этого приложения'); return; }
  const msg = `В файле ${plural(d.tx.length, ['запись', 'записи', 'записей'])}. ` +
    (S.tx.length ? `Сейчас в приложении ${S.tx.length}. Текущие данные будут заменены данными из файла. Продолжить?` : 'Восстановить?');
  if (!confirm(msg)) return;
  const rate = d.settings && d.settings.usdRate > 0 ? d.settings.usdRate : S.settings.usdRate;
  await dbTx([...STORES, 'outbox'], 'readwrite', (t) => {
    for (const s of ['tx', 'accounts', 'categories']) {
      const os = t.objectStore(s);
      os.clear();
      /* для облака: то, чего нет в файле, удаляется, остальное заменяется */
      const keep = new Set(d[s].map((x) => x.id));
      S[s].forEach((x) => { if (!keep.has(x.id)) mark(t, s, x.id, true); });
      d[s].forEach((x, i) => {
        os.put(s === 'tx' ? Object.assign({ ts: 0, rate: 1, note: '' }, x) : Object.assign({ order: i }, x));
        mark(t, s, x.id);
      });
    }
    t.objectStore('settings').put({ key: 'usdRate', value: rate });
    const mr = d.settings && d.settings.merchantRules;
    t.objectStore('settings').put({ key: 'merchantRules', value: mr && typeof mr === 'object' && !Array.isArray(mr) ? mr : {} });
    mark(t, 'settings', 'usdRate');
    mark(t, 'settings', 'merchantRules');
    t.objectStore('settings').put({ key: 'lastBackup', value: Date.now() });
  });
  await dbPutRaw('settings', { key: 'incomeSeeded', value: false }); /* в старых копиях нет категорий доходов */
  await load();
  refresh();
  syncKick();
  toast('Данные восстановлены');
}

/* ================= навигация и события ================= */
function refresh() {
  renderAdd();
  if (S.tab === 'list') renderList();
  if (S.tab === 'accounts') renderAccounts();
  if (S.tab === 'stats') renderStats();
  if (S.tab === 'settings') renderSettings();
}
function showTab(tab) {
  if (WIDE.matches && tab === 'add') tab = 'list';
  S.tab = tab;
  for (const name of ['add', 'list', 'accounts', 'stats', 'settings']) $('view-' + name).hidden = name !== tab;
  document.querySelectorAll('#tabs button').forEach((b) => b.classList.toggle('on', b.dataset.tab === tab));
  if (tab === 'list') S.listLimit = 150;
  if (tab === 'stats') { S.cursor = todayStr(); S.openCat = ''; }
  refresh();
  if (tab !== 'add') $('view-' + tab).scrollTop = 0;
}
WIDE.addEventListener('change', () => showTab(!WIDE.matches && S.tab === 'list' ? 'add' : S.tab));
$('summary').addEventListener('click', () => { S.period = 'month'; showTab('stats'); });

$('tabs').addEventListener('click', (e) => {
  const b = e.target.closest('[data-tab]');
  if (b) showTab(b.dataset.tab);
});
$('keypad').addEventListener('click', (e) => {
  const b = e.target.closest('[data-k]');
  if (b) pressKey(b.dataset.k);
});
/* удержание «стереть» очищает сумму целиком */
let holdTimer = 0;
$('keypad').addEventListener('pointerdown', (e) => {
  if (e.target.closest('[data-k="back"]')) holdTimer = setTimeout(() => { S.input = ''; renderAmount(); }, 500);
});
for (const ev of ['pointerup', 'pointerleave', 'pointercancel']) $('keypad').addEventListener(ev, () => clearTimeout(holdTimer));

$('cats').addEventListener('click', (e) => {
  const b = e.target.closest('[data-cat]');
  if (b) saveQuick(b.dataset.cat);
});
$('accounts').addEventListener('click', async (e) => {
  if (e.target.closest('[data-acc-add]')) return editAccount(null);
  const b = e.target.closest('[data-acc]');
  if (b) { await setSetting('account', b.dataset.acc); renderAdd(); }
});
$('kind-chip').addEventListener('click', () => { S.kind = S.kind === 'income' ? 'expense' : 'income'; renderAdd(); });
$('view-accounts').addEventListener('click', (e) => {
  const t = e.target;
  let m;
  if ((m = t.closest('[data-reconcile]'))) reconcile(m.dataset.reconcile);
  else if (t.closest('[data-transfer]')) editTransfer(null);
  else if (t.closest('[data-acc-add]')) editAccount(null);
  else if ((m = t.closest('[data-acc-open]'))) { S.filterAcc = m.dataset.accOpen; S.query = ''; showTab('list'); }
});
$('currency').addEventListener('click', async (e) => {
  const b = e.target.closest('[data-cur]');
  if (b) { await setSetting('currency', b.dataset.cur); renderAdd(); }
});
$('rate-line').addEventListener('click', editRate);
$('date-input').addEventListener('change', (e) => {
  const v = e.target.value;
  S.date = v && v <= todayStr() ? v : todayStr();
  renderAdd();
});
$('note').addEventListener('keydown', (e) => { if (e.key === 'Enter') e.target.blur(); });

$('view-list').addEventListener('click', (e) => {
  const row = e.target.closest('[data-tx]');
  if (row) return editTx(row.dataset.tx);
  const f = e.target.closest('[data-facc]');
  if (f) { S.filterAcc = f.dataset.facc; S.listLimit = 150; return renderList(); }
  if (e.target.closest('[data-more]')) { S.listLimit += 300; renderListBody(); }
});
$('view-list').addEventListener('input', (e) => {
  if (e.target.id === 'search') { S.query = e.target.value; S.listLimit = 150; renderListBody(); }
});
$('view-stats').addEventListener('click', (e) => {
  const row = e.target.closest('[data-tx]');
  if (row) return editTx(row.dataset.tx);
  const p = e.target.closest('[data-period]');
  if (p) { S.period = p.dataset.period; S.cursor = todayStr(); S.openCat = ''; return renderStats(); }
  const s = e.target.closest('[data-shift]');
  if (s && !s.disabled) return shiftCursor(Number(s.dataset.shift));
  const c = e.target.closest('[data-open-cat]');
  if (c) { S.openCat = S.openCat === c.dataset.openCat ? '' : c.dataset.openCat; renderStats(); }
});
$('view-settings').addEventListener('click', (e) => {
  const t = e.target;
  let m;
  if (t.closest('[data-rate]')) editRate();
  else if (t.closest('[data-acc-add]')) editAccount(null);
  else if ((m = t.closest('[data-edit-acc]'))) editAccount(m.dataset.editAcc);
  else if ((m = t.closest('[data-cat-add]'))) editCategory(null, m.dataset.catAdd);
  else if ((m = t.closest('[data-edit-cat]'))) editCategory(m.dataset.editCat);
  else if (t.closest('[data-update]')) checkUpdate();
  else if ((m = t.closest('[data-cloud]'))) window.Sync.action(m.dataset.cloud);
  else if (t.closest('[data-statement]')) $('statement-file').click();
  else if (t.closest('[data-export]')) exportBackup();
  else if (t.closest('[data-import]')) $('import-file').click();
});
$('import-file').addEventListener('change', async (e) => {
  const f = e.target.files[0];
  e.target.value = '';
  if (f) await importBackup(f);
});

/* ---------- обновление ---------- */
const hadController = 'serviceWorker' in navigator && !!navigator.serviceWorker.controller;
let reloading = false;
function reloadOnce() { if (!reloading) { reloading = true; location.reload(); } }
if ('serviceWorker' in navigator) {
  /* новая версия установилась: перезагружаемся сами, если не идёт ввод суммы */
  navigator.serviceWorker.addEventListener('controllerchange', () => {
    if (hadController && !S.input && $('sheet-back').hidden) reloadOnce();
  });
}
async function checkUpdate() {
  if (!('serviceWorker' in navigator)) return reloadOnce();
  toast('Проверяю обновление…');
  try {
    const reg = await navigator.serviceWorker.getRegistration();
    if (reg) await reg.update();
  } catch (e) { /* нет сети: просто перезагрузим то, что есть */ }
  setTimeout(reloadOnce, 2500);
}

/* ---------- высота экрана в установленном приложении на iPhone ----------
   Со статус-баром поверх содержимого часть версий iOS считает высоту страницы
   короче экрана на высоту статус-бара, и внизу остаётся пустая полоса. */
function fixStandaloneHeight() {
  if (!navigator.standalone) return;
  const portrait = window.innerHeight >= window.innerWidth;
  const full = portrait ? Math.max(screen.height, screen.width) : Math.min(screen.height, screen.width);
  const h = window.innerHeight < full ? full + 'px' : '';
  document.documentElement.style.height = h;
  document.body.style.height = h;
}
fixStandaloneHeight();
window.addEventListener('resize', fixStandaloneHeight);
window.addEventListener('orientationchange', () => setTimeout(fixStandaloneHeight, 300));

/* при возврате в приложение на следующий день дата снова «сегодня» */
let lastSeenDay = todayStr();
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState !== 'visible') return;
  if (todayStr() !== lastSeenDay) { lastSeenDay = todayStr(); S.date = lastSeenDay; }
  refresh();
  syncKick();
  if ('serviceWorker' in navigator) navigator.serviceWorker.getRegistration().then((r) => r && r.update()).catch(() => {});
});

(async function start() {
  try {
    await load();
  } catch (e) {
    document.body.innerHTML = '<div class="empty"><b>Не удалось открыть хранилище</b>Если включён «Частный доступ» в Safari, выключите его и откройте приложение снова.</div>';
    return;
  }
  showTab('add');
  if (window.Sync) window.Sync.start();
  if (navigator.storage && navigator.storage.persist) navigator.storage.persist().catch(() => {});
  if ('serviceWorker' in navigator && location.protocol !== 'file:') {
    navigator.serviceWorker.register('sw.js').catch(() => {});
  }
})();
