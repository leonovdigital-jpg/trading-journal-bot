// «Если бы держал»: что было бы со сделкой, если не выходить раньше, а ждать стоп или тейк из сетки.
// Чистый расчёт по свечам, без сети. Свечи даёт vps/bars.js, запускает bot.js (checkExits).

const HOUR = 3600;
const unix = local => Date.parse(local + "+03:00") / 1000;            // в журнале время минское

// Раньше срока — это когда хотя бы на одном счёте результат не похож ни на стоп, ни на тейк.
function exitedEarly(trade) {
  const p = trade.plan;
  if (trade.open || !p || !p.entry || !p.stop || !p.target || !p.rr) return false;
  return trade.accounts.some(a => a.rr !== null && a.rr > -0.9 && a.rr < p.rr * 0.9);
}

// Откуда считать. Время в журнале — это время записи, а не входа: бот заполняют и до входа, и после.
// Поэтому ищем свечу, на которой цена проходила через точку входа, рядом с моментом записи.
function entryIndex(bars, trade) {
  const opened = unix(trade.openedAt), entry = trade.plan.entry;
  const has = b => b[3] <= entry && entry <= b[2];
  const at = bars.findIndex(b => b[0] > opened) - 1;                   // свеча, во время которой сделали запись
  if (at < 0) return -1;
  const back = () => { for (let i = at; i >= 0 && bars[i][0] > opened - 3 * HOUR; i--) if (has(bars[i])) return i; return -1; };
  const ahead = () => { for (let i = at; i < bars.length && bars[i][0] < opened + 3 * HOUR; i++) if (has(bars[i])) return i; return -1; };
  const first = trade.filled === "до входа" ? ahead : back;
  const second = first === ahead ? back : ahead;
  const i = first();
  return i >= 0 ? i : second();
}

// Держим до конца того же дня по Минску: пользователь торгует внутри дня (сделка, которую он сам
// перенёс через ночь, считается до конца дня закрытия).
function dayEnd(trade) {
  return unix((trade.closedAt || trade.openedAt).slice(0, 10) + "T00:00:00") + 24 * HOUR;
}

// → { outcome: "тейк" | "стоп" | "не дошла" | "не проверить", r, at, best, why }
//   r    — результат в R, если бы держал («не дошла» — по цене на конец дня)
//   best — на сколько R цена уходила в его сторону до стопа или до конца дня
function whatIf(trade, bars) {
  const { entry, stop, target } = trade.plan;
  const risk = Math.abs(entry - stop), dir = target > entry ? 1 : -1;
  const none = why => ({ outcome: "не проверить", r: null, at: null, best: null, why });
  if (!risk || (stop - entry) * dir >= 0) return none("стоп и тейк в сетке с одной стороны");
  const start = entryIndex(bars, trade);
  if (start < 0) return none("рядом со временем записи цены входа на графике нет");

  const end = dayEnd(trade), opened = unix(trade.openedAt);
  const fact = Math.max(...trade.accounts.map(a => a.rr === null ? -Infinity : a.rr));
  let best = 0, last = bars[start];
  // Свечу входа пропускаем: что на ней было до входа, а что после, не видно.
  for (let i = start + 1; i < bars.length && bars[i][0] < end; i++) {
    const [t, , high, low] = last = bars[i];
    const hitStop = dir > 0 ? low <= stop : high >= stop;
    const hitTarget = dir > 0 ? high >= target : low <= target;
    if ((hitStop || hitTarget) && (bars[i + 1] ? bars[i + 1][0] : t) < opened) {
      return none("цена дошла до края сетки раньше, чем сделку записали");
    }
    if (hitStop) {                             // и стоп, и тейк в одной свече — считаем худшее
      if (fact > best + 0.3) return none("по сетке стоп был раньше, чем сделка дала свой результат");
      return { outcome: "стоп", r: -1, at: t, best: round(best) };
    }
    if (hitTarget) return { outcome: "тейк", r: round(Math.abs(target - entry) / risk), at: t, best: round(Math.abs(target - entry) / risk) };
    best = Math.max(best, (dir > 0 ? high - entry : entry - low) / risk);
  }
  return { outcome: "не дошла", r: round((last[4] - entry) * dir / risk), at: null, best: round(best) };
}

// Таймфрейм входа по полю «Модель входа». До 28.12.2026 кнопки M1 не было, и её писали руками:
// «m1», «м1 бос», «1m 2 конфирма». Модель 5m с подтверждением на 1m — это вход по M5.
// Та же функция есть в кабинете (dash/web/app.js), менять вместе.
function entryTf(text) {
  const s = String(text || "").toLowerCase().replace(/м/g, "m");
  return /5m|m5/.test(s) ? "M5" : /1m|m1/.test(s) ? "M1" : null;
}

// Строка для сообщения бота: что было и что было бы. Разница в процентах — средняя по пропам.
function describe(trade, w) {
  const rs = trade.accounts.filter(a => a.rr !== null);
  const fact = rs.reduce((s, a) => s + a.rr, 0) / rs.length;
  const n = (x, d) => (x > 0 ? "+" : x < 0 ? "−" : "") + Math.abs(x).toFixed(d).replace(".", ",");
  const day = trade.openedAt.slice(8, 10) + "." + trade.openedAt.slice(5, 7);
  const tf = entryTf(trade.entryClass);
  const head = `${trade.pair} ${trade.plan.side}, ${day} ${trade.openedAt.slice(11, 16)}${tf ? ", вход " + tf : ""}\nВышел: ${n(round(fact), 2)}R. `;
  if (w.outcome === "не проверить") return { text: head + `Проверить не могу: ${w.why}.`, diff: null, pct: null };
  // На личном депозите риск на сделку в разы больше, чем на пропах: в среднем проценте он всё перекроет.
  const props = rs.filter(a => a.prop !== "ЛД"), base = props.length ? props : rs;
  const diff = round(w.r - fact), pct = round(base.reduce((s, a) => s + a.riskPct * (w.r - a.rr), 0) / base.length);
  const time = w.at ? new Date((w.at + 3 * HOUR) * 1000).toISOString().slice(11, 16) : "";
  const then = w.outcome === "тейк" ? `Если бы держал: тейк ${n(w.r, 2)}R в ${time}.`
    : w.outcome === "стоп" ? `Если бы держал: стоп −1R в ${time}, до этого цена проходила ${n(w.best, 2)}R.`
    : `Если бы держал: до тейка и стопа за день не дошла, к концу дня ${n(w.r, 2)}R.`;
  const sum = Math.abs(diff) < 0.1 ? "Разницы почти нет." : diff > 0 ? `❌ Упустил ${n(diff, 2).slice(1)}R (${n(pct, 2).slice(1)}% счёта).` : `✅ Выход сберёг ${n(diff, 2).slice(1)}R (${n(pct, 2).slice(1)}% счёта).`;
  return { text: `${head}${then}\n${sum}`, diff, pct };
}

function round(x) { return Math.round(x * 100) / 100; }

module.exports = { exitedEarly, whatIf, describe, entryTf, entryIndex, dayEnd, unix };
