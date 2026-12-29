// Когда рынки UK100 и золота закрыты или закрываются раньше обычного (просьба пользователя
// 24.12.2026: он остался в сделке по UK100 на четыре дня, потому что бот не предупредил).
//
// UK100 — Лондонская биржа: праздники из официального списка gov.uk, короткие дни по правилу
// биржи (последний торговый день перед Рождеством и Новым годом, 12:30 Лондона). Совпадает с
// календарём londonstockexchange.com до 2028 года.
// Золото и US100 — CME Globex: праздники США считаются по правилам, сайт CME роботов не пускает.
// Дни закрытия у них общие, а в короткие дни индекс закрывается раньше золота: 13:00 и 13:15
// Нью-Йорка (по сторонним календарям). Страстная пятница для индекса не подтверждена, считаем закрытой.
// Время — биржевое. У брокера пропа оно может отличаться, об этом говорится в сообщении.

const DAY = 86400000;
const iso = d => d.toISOString().slice(0, 10);
const utc = s => new Date(`${s}T00:00:00Z`);
const add = (s, n) => iso(new Date(utc(s).getTime() + n * DAY));
const dow = s => utc(s).getUTCDay();
const isWeekend = s => dow(s) === 0 || dow(s) === 6;
const localDate = (now, timeZone) => new Intl.DateTimeFormat('en-CA', { timeZone }).format(now);

// Местное время биржи → момент времени, с учётом перехода на летнее.
function zoned(date, hhmm, timeZone) {
  const want = Date.parse(`${date}T${hhmm}:00Z`);
  const shown = t => {
    const p = Object.fromEntries(new Intl.DateTimeFormat('en-GB', {
      timeZone, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit'
    }).formatToParts(new Date(t)).map(x => [x.type, x.value]));
    return Date.parse(`${p.year}-${p.month}-${p.day}T${p.hour}:${p.minute}:00Z`);
  };
  let t = want - (shown(want) - want);
  t += want - shown(t);
  return new Date(t);
}

// n-й день недели месяца; n = -1 — последний
function nth(year, month, weekday, n) {
  if (n < 0) {
    let d = iso(new Date(Date.UTC(year, month, 0)));
    while (dow(d) !== weekday) d = add(d, -1);
    return d;
  }
  let d = iso(new Date(Date.UTC(year, month - 1, 1)));
  while (dow(d) !== weekday) d = add(d, 1);
  return add(d, 7 * (n - 1));
}

function goodFriday(y) {
  const a = y % 19, b = Math.floor(y / 100), c = y % 100, d = b >> 2, e = b % 4, f = Math.floor((b + 8) / 25);
  const g = Math.floor((b - f + 1) / 3), h = (19 * a + b - d - g + 15) % 30, i = c >> 2, k = c % 4;
  const l = (32 + 2 * e + 2 * i - h - k) % 7, m = Math.floor((a + 11 * h + 22 * l) / 451);
  const n = h + l - 7 * m + 114;
  return add(iso(new Date(Date.UTC(y, Math.floor(n / 31) - 1, n % 31 + 1))), -2);
}

// Праздник в субботу переносится на пятницу, в воскресенье — на понедельник
const observed = s => dow(s) === 6 ? add(s, -1) : dow(s) === 0 ? add(s, 1) : s;

function usCalendar(year) {
  const closed = {}, early = {};
  for (const y of [year - 1, year, year + 1]) {
    // Новый год, выпавший на субботу, CME не переносит
    if (dow(`${y}-01-01`) !== 6) closed[observed(`${y}-01-01`)] = 'Новый год';
    closed[goodFriday(y)] = 'Страстная пятница';
    closed[observed(`${y}-12-25`)] = 'Рождество';
    early[nth(y, 1, 1, 3)] = ['14:30', 'День Мартина Лютера Кинга'];
    early[nth(y, 2, 1, 3)] = ['14:30', 'День президентов США'];
    early[nth(y, 5, 1, -1)] = ['14:30', 'День памяти в США'];
    early[observed(`${y}-06-19`)] = ['14:30', 'Juneteenth в США'];
    early[observed(`${y}-07-04`)] = ['14:30', 'День независимости США'];
    early[nth(y, 9, 1, 1)] = ['14:30', 'День труда в США'];
    const thanks = nth(y, 11, 4, 4);
    early[thanks] = ['14:30', 'День благодарения в США'];
    early[add(thanks, 1)] = ['13:45', 'день после Дня благодарения'];
    if (!isWeekend(`${y}-12-24`) && !closed[`${y}-12-24`]) early[`${y}-12-24`] = ['13:45', 'канун Рождества'];
  }
  return { closed, early };
}

// Индексы CME: те же дни, что у золота, но короткий день кончается раньше
function usIndexCalendar(year) {
  const { closed, early } = usCalendar(year);
  for (const d of Object.keys(early)) early[d] = [early[d][0] === '14:30' ? '13:00' : '13:15', early[d][1]];
  return { closed, early };
}

const UK_NAMES = {
  "New Year's Day": 'Новый год', 'Good Friday': 'Страстная пятница', 'Easter Monday': 'Пасхальный понедельник',
  'Christmas Day': 'Рождество', 'Boxing Day': 'День подарков'
};

// ukEvents — events из gov.uk (england-and-wales): [{ date, title }]
function ukCalendar(year, ukEvents) {
  const closed = {}, early = {};
  for (const e of ukEvents) {
    const title = String(e.title).replace(/’/g, "'").replace(/\s*\(substitute day\)/i, '');
    closed[e.date] = UK_NAMES[title] || 'банковский выходной в Британии';
  }
  for (const y of [year - 1, year, year + 1]) {
    for (const [before, why] of [[`${y}-12-25`, 'канун Рождества'], [`${y + 1}-01-01`, 'канун Нового года']]) {
      let d = add(before, -1);
      while (isWeekend(d) || closed[d]) d = add(d, -1);
      early[d] = ['12:30', why];
    }
  }
  return { closed, early };
}

const MARKETS = {
  UK100: { tz: 'Europe/London', open: '08:00', close: '16:30', calendar: ukCalendar, needsUk: true },
  // Торговый день золота начинается накануне в 18:00 Нью-Йорка
  XAUUSD: { tz: 'America/New_York', open: '18:00', openShift: -1, close: '17:00', calendar: usCalendar },
  US100: { tz: 'America/New_York', open: '18:00', openShift: -1, close: '17:00', calendar: usIndexCalendar }
};

// Есть ли в списке gov.uk нужный год: без него «праздников нет» было бы неправдой
const ukCovers = (ukEvents, date) => Array.isArray(ukEvents) && ukEvents.some(e => e.date.startsWith(date.slice(0, 4)));

// Необычные закрытия актива с сегодняшнего дня на days дней вперёд:
// { asset, closeAt, reopenAt, early, reasons } — от закрытия до следующего открытия.
function closures(asset, now, days, ukEvents) {
  const m = MARKETS[asset];
  if (!m) return [];
  const today = localDate(now, m.tz);
  if (m.needsUk && !(ukCovers(ukEvents, today) && ukCovers(ukEvents, add(today, days)))) {
    throw new Error('нет списка праздников Британии');
  }
  const { closed, early } = m.calendar(Number(today.slice(0, 4)), ukEvents || []);
  const trading = d => !isWeekend(d) && !closed[d];
  const out = [];
  // Начинаем раньше сегодняшнего дня: рынок мог закрыться несколько дней назад
  for (let d = add(today, -7); d <= add(today, days); d = add(d, 1)) {
    if (!trading(d)) continue;
    let next = add(d, 1);
    const reasons = early[d] ? [early[d][1]] : [];
    let holiday = false;
    while (!trading(next)) {
      if (closed[next]) { holiday = true; if (!reasons.includes(closed[next])) reasons.push(closed[next]); }
      next = add(next, 1);
    }
    if (!early[d] && !holiday) continue;                 // обычный вечер или обычные выходные
    const closeAt = zoned(d, early[d] ? early[d][0] : m.close, m.tz);
    const reopenAt = zoned(add(next, m.openShift || 0), m.open, m.tz);
    if (reopenAt > now) out.push({ asset, closeAt, reopenAt, early: Boolean(early[d]), reasons });
  }
  return out;
}

module.exports = { closures, zoned, usCalendar, ukCalendar, MARKETS };
