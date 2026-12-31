'use strict';
// Правила счетов — из памяти проекта (trade-journal-props) и карточек правил. Меняются руками при смене фазы.
const RULES = {
  'FundingPips 2': { plan: '2 Step Flex · Phase 1 · Match-Trader', floor: 88000, goal: 110000, day: '4%' },
  CFT: { plan: '2-Phase · Phase 1', floor: 90000, goal: 108000, day: '5%' },
  TFW: { plan: 'Rapid PRO Way', floor: 97000, atLeast: true, day: '3%', note: 'Порог поднимается за балансом, но не выше 97 000$. Показан худший случай; точный порог — в кабинете TFW.' },
  'ЛД': { plan: 'личный депозит' }
};
const ORDER = ['FundingPips 2', 'CFT', 'TFW', 'ЛД'];
// С 30.12.2026 класса нет: в этой колонке ответ на «Контекст?», старые классы остались
const GRADES = ['По контексту', 'Против контекста', 'A', 'A (-)', 'B', 'C', 'Слив'], NONE = 'не указано';
const PER = { w: 'Неделя', m: 'Месяц', q: '3 месяца', a: 'Всё время', c: 'Даты' };
const MON = ['январь', 'февраль', 'март', 'апрель', 'май', 'июнь', 'июль', 'август', 'сентябрь', 'октябрь', 'ноябрь', 'декабрь'];
const $ = i => document.getElementById(i);
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => '&#' + c.charCodeAt() + ';');
const num = n => Math.abs(Math.round(n)).toLocaleString('ru-RU');
const usd = n => (Math.round(n) > 0 ? '+' : Math.round(n) < 0 ? '−' : '') + num(n) + '$';
const rr = (n, d = 1) => { const t = Math.abs(n).toFixed(d); return (Number(t) ? (n > 0 ? '+' : '−') : '') + t + 'R'; };
const cl = n => n > 0 ? 'g' : n < 0 ? 'r' : '';
const sum = (a, g) => a.reduce((s, x) => s + g(x), 0);
const iso = d => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
const dm = s => s ? `${s.slice(8, 10)}.${s.slice(5, 7)}` : '';
const now = () => iso(new Date());

let D = null;
const h = new URLSearchParams(location.hash.slice(1));
const Q = { v: h.get('v') || 'o', p: h.get('p') || 'm', a: h.get('a') || 'Все', d: h.get('d') || '', f: h.get('f') || '', t: h.get('t') || '', pair: '', ses: '', gr: '', ts: '', res: '', tf: '', cal: '', n: 20 };

function range() {
  const t = new Date(), y = t.getFullYear(), m = t.getMonth();
  if (Q.p === 'w') return [iso(new Date(y, m, t.getDate() - (t.getDay() + 6) % 7)), '9999'];
  if (Q.p === 'm') return [iso(new Date(y, m, 1)), '9999'];
  if (Q.p === 'q') return [iso(new Date(y, m - 2, 1)), '9999'];
  if (Q.p === 'c') return [Q.f || '0000', Q.t || '9999'];
  return ['0000', '9999'];
}
const byTs = t => t.byTs === 'да' ? 'По ТС' : t.byTs === 'нет' ? 'Не по ТС' : NONE;
const grade = t => GRADES.includes(t.grade) ? t.grade : NONE;

// Сделка за период: день = день закрытия (нет даты закрытия — день входа). Открытые в расчёты не идут.
function items() {
  return D.trades.map(t => {
    const mine = t.accounts.filter(a => Q.a === 'Все' || a.prop === Q.a), done = mine.filter(a => a.usd !== null);
    const rs = done.filter(a => a.rr !== null), dates = done.map(a => a.closedAt).filter(Boolean).sort();
    return { t, mine, done, open: mine.length > done.length, day: (dates[0] || t.openedAt).slice(0, 10), usd: sum(done, a => a.usd), r: rs.length ? sum(rs, a => a.rr) / rs.length : 0 };
  }).filter(x => x.mine.length).sort((a, b) => a.day < b.day ? -1 : a.day > b.day ? 1 : a.t.row - b.t.row);
}
const inRange = x => { const [f, t] = range(); return x.day >= f && x.day <= t; };
function stat(x) {
  const w = x.filter(i => i.usd > 0), l = x.filter(i => i.usd < 0), loss = -sum(l, i => i.usd);
  return { n: x.length, w: w.length, l: l.length, z: x.length - w.length - l.length, usd: sum(x, i => i.usd), r: sum(x, i => i.r), wr: w.length + l.length ? Math.round(w.length / (w.length + l.length) * 100) : null, pf: loss ? sum(w, i => i.usd) / loss : null };
}
function curve(x) {
  const by = {}; x.forEach(i => by[i.day] = (by[i.day] || 0) + i.usd);
  let c = 0, peak = 0, dd = 0; const pt = [['', 0]];
  Object.keys(by).sort().forEach(d => { c += by[d]; peak = Math.max(peak, c); dd = Math.min(dd, c - peak); pt.push([d, c]); });
  if (pt.length < 2) return { dd, svg: '<p class="m">За период нет закрытых сделок.</p>' };
  const vs = pt.map(p => p[1]), lo = Math.min(...vs), hi = Math.max(...vs), step = 490 / (pt.length - 1);
  const X = i => 66 + i * step, Y = v => 16 + (hi - v) / (hi - lo || 1) * 340, last = pt[pt.length - 1];
  const ticks = [0, lo, hi].filter((v, i, a) => i === 0 || (v !== 0 && Math.abs(Y(v) - Y(0)) > 14 && a.indexOf(v) === i));
  return { dd, svg: `<svg viewBox="0 0 640 400" width="100%" role="img" aria-label="Накопленный результат, итог ${usd(last[1])}">` +
    ticks.map(v => `<line x1="66" x2="556" y1="${Y(v)}" y2="${Y(v)}" stroke="${v ? '#EEF0F4' : '#C9CFDB'}"/><text x="60" y="${Y(v) + 4}" text-anchor="end" font-size="11" fill="#5B6272">${usd(v)}</text>`).join('') +
    `<polyline points="${pt.map((p, i) => X(i) + ',' + Y(p[1])).join(' ')}" fill="none" stroke="#3557FF" stroke-width="2" stroke-linejoin="round"/><circle cx="556" cy="${Y(last[1])}" r="4.5" fill="#3557FF" stroke="#fff" stroke-width="2"/>` +
    `<text x="564" y="${Y(last[1]) + 4}" font-size="13" font-weight="600" fill="#10141F">${usd(last[1])}</text><text x="66" y="388" font-size="11" fill="#5B6272">${dm(pt[1][0])}</text><text x="556" y="388" text-anchor="end" font-size="11" fill="#5B6272">${dm(last[0])}</text>` +
    pt.map((p, i) => i ? `<rect x="${X(i) - step / 2}" y="0" width="${step}" height="370" fill="transparent" data-tip="${dm(p[0])}: за день ${usd(by[p[0]])}, всего ${usd(p[1])}"/>` : '').join('') + '</svg>' };
}
// Слово дня: план с утра; сдержал ли, решают ответы «Зашёл по ТС?» по сделкам этого дня. Пишет бот, в общей копии кабинета этого нет.
const word = d => (D.words || []).find(w => w.day === d && (w.text || w.kept));
// Уровень: сдержал +1, нарушил — сразу 0. Та же функция есть в bot.js, менять вместе.
const level = () => [...(D.words || [])].sort((a, b) => a.day < b.day ? -1 : 1).reduce((n, w) => w.kept === 'да' ? n + 1 : w.kept === 'нет' ? 0 : n, 0);
const WORD = { 'да': ['✓', 'g', 'слово сдержал'], 'нет': ['✕', 'r', 'слово не сдержал'], '': ['?', 'm', 'сделок с ответом ещё нет'] };
const wordOf = w => WORD[w.kept] || WORD[''];
const mark = w => w ? `<em class="wm ${wordOf(w)[1]}" title="${wordOf(w)[2]}">${wordOf(w)[0]}</em>` : '';
const wordCard = d => (w => w ? `<div class="c"><h2>Слово дня <span class="${wordOf(w)[1]}">${wordOf(w)[0]} ${wordOf(w)[2]}</span></h2><p class="tx">${esc(w.text || 'Плана в этот день не было.')}</p></div>` : '')(word(d));
function calendar(all) {
  const months = [...new Set(all.map(i => i.day.slice(0, 7)).concat(now().slice(0, 7)))].sort();
  if (!months.includes(Q.cal)) { const [, t] = range(); Q.cal = months.filter(m => m <= t.slice(0, 7)).pop() || months[0]; }
  const [y, m] = Q.cal.split('-').map(Number), by = {};
  all.filter(i => i.day.startsWith(Q.cal)).forEach(i => (by[i.day] = by[i.day] || []).push(i));
  const wd = (d) => (new Date(y, m - 1, d).getDay() + 6) % 7, days = new Date(y, m, 0).getDate();
  const cols = Object.keys(by).some(k => wd(+k.slice(8)) > 4) ? 7 : 5;     // выходные — только если в них что-то закрыто
  let out = ['Пн', 'Вт', 'Ср', 'Чт', 'Пт', 'Сб', 'Вс'].slice(0, cols).map(d => `<div class="h">${d}</div>`).join('') + '<div class="h hw">Неделя</div>';
  for (let s = 1 - wd(1); s <= days; s += 7) {
    let line = '', got = [], real = false;
    for (let i = 0; i < cols; i++) {
      const d = s + i; if (d < 1 || d > days) { line += '<div></div>'; continue; }
      real = true; const k = `${Q.cal}-${String(d).padStart(2, '0')}`, x = by[k];
      const w = word(k);
      if (!x) { line += w ? `<button class="d" data-set="day=${k}" aria-label="${dm(k)}: ${wordOf(w)[2]}, показать план">${d}${mark(w)}<b>&nbsp;</b><span>план</span></button>` : `<div class="d">${d}</div>`; continue; }
      const u = sum(x, a => a.usd); got = got.concat(x);
      line += `<button class="d ${u > 0 ? 'win' : u < 0 ? 'los' : ''}" data-set="day=${k}" aria-label="${dm(k)}: ${usd(u)}${w ? ', ' + wordOf(w)[2] : ''}, показать сделки">${d}${mark(w)}<b>${usd(u)}</b><span>${x.length} сд.</span></button>`;
    }
    if (!real) continue;
    const u = sum(got, a => a.usd);
    out += line + `<div class="d wk">Итог<b class="${cl(u)}">${got.length ? usd(u) : '—'}</b><span>${got.length ? got.length + ' сд.' : ''}</span></div>`;
  }
  const said = (D.words || []).filter(w => w.day.startsWith(Q.cal) && w.kept), kept = said.filter(w => w.kept === 'да').length;
  const i = months.indexOf(Q.cal), tot = sum(Object.values(by).flat(), a => a.usd);
  return `<div class="c"><div class="hd"><h2>Календарь <span class="m">${MON[m - 1]} ${y}, итог ${usd(tot)}${said.length ? `, слово сдержал ${kept} из ${said.length}` : ''}</span>${(D.words || []).length ? ` <span class="tg">Уровень ${level()}</span>` : ''}</h2><div><button class="ar" data-set="cal=${months[i - 1] || ''}" ${i > 0 ? '' : 'disabled'} aria-label="Предыдущий месяц">←</button><button class="ar" data-set="cal=${months[i + 1] || ''}" ${i < months.length - 1 ? '' : 'disabled'} aria-label="Следующий месяц">→</button></div></div><div class="cal cal${cols}">${out}</div></div>`;
}
function split(x, key, title) {
  const o = {}; x.forEach(i => { const k = key(i.t) || NONE; (o[k] = o[k] || []).push(i); });
  const e = Object.entries(o).map(([k, v]) => [k, stat(v)]).sort((a, b) => b[1].r - a[1].r), mx = Math.max(1, ...e.map(i => Math.abs(i[1].r)));
  return `<div class="c"><h2>${title} <span class="m">сумма R · сделок · винрейт</span></h2>${e.map(([k, s]) => `<div class="row"><span>${esc(k)}</span><div class="tr" data-tip="${esc(k)}: ${usd(s.usd)}, ${s.w} плюс, ${s.l} минус, ${s.z} б/у"><i style="${s.r < 0 ? 'right' : 'left'}:50%;width:${Math.abs(s.r) / mx * 50}%;background:${s.r < 0 ? '#D9482B' : '#12805C'};border-radius:${s.r < 0 ? '4px 0 0 4px' : '0 4px 4px 0'}"></i></div><b class="n ${cl(s.r)}">${rr(s.r)}</b><span class="m n">${s.n} сд. · ${s.wr === null ? '—' : s.wr + '%'}</span></div>`).join('') || '<p class="m">Нет сделок.</p>'}</div>`;
}
// Доход по ТС и не по ТС. Ответ даётся кнопкой в боте после закрытия, у старых сделок его нет.
function tsCard(x) {
  const none = x.filter(i => byTs(i.t) === NONE).length;
  const side = name => {
    const s = stat(x.filter(i => byTs(i.t) === name));
    return `<div><span class="m">${name}</span><div class="v ${s.n ? cl(s.usd) : ''}">${s.n ? usd(s.usd) : '—'}</div><span class="m">${s.n ? `${rr(s.r)} · ${s.n} сд. · винрейт ${s.wr === null ? '—' : s.wr + '%'}` : 'сделок нет'}</span></div>`;
  };
  return `<div class="c"><h2>По ТС и не по ТС <span class="m">закрытые сделки${none ? `, без ответа ${none}` : ''}</span></h2><div class="two">${side('По ТС')}${side('Не по ТС')}</div></div>`;
}
function overview() {
  const all = items().filter(i => i.done.length), x = all.filter(inRange), s = stat(x), e = curve(x);
  const tile = (n, v, sub, c = '') => `<div class="c"><span class="m">${n}</span><div class="v ${c}">${v}</div><span class="m">${sub}</span></div>`;
  return `<div class="k">${tile('Результат', usd(s.usd), rr(s.r) + ' в сумме', cl(s.usd))}${tile('Сделок', s.n, `${s.w} плюс · ${s.l} минус · ${s.z} б/у`)}${tile('Винрейт без б/у', s.wr === null ? '—' : s.wr + '%', `${s.w} из ${s.w + s.l}`)}${tile('Профит-фактор', s.pf === null ? '—' : s.pf.toFixed(2), 'прибыль / убыток')}${tile('Макс. откат', usd(e.dd), 'от пика, по дням')}</div>` +
    `<div class="two">${calendar(all)}<div class="c"><h2>Накопленный результат <span class="m">${PER[Q.p].toLowerCase()}</span></h2>${e.svg}</div></div>` +
    tsCard(x) +
    `<div class="three">${split(x, t => t.pair, 'По активам')}${split(x, t => t.session, 'По сессиям')}${split(x, grade, 'По контексту и классу')}</div>`;
}
function accounts() {
  const nb = n => (n < 0 ? '−' : '') + num(n) + '$', line = (a, b, c = '') => `<div class="ln"><span>${a}</span><b class="${c}">${b}</b></div>`;
  const list = D.props.filter(p => Q.a === 'Все' || p.name === Q.a).sort((a, b) => ORDER.indexOf(a.name) - ORDER.indexOf(b.name));
  if (!list.length) return '<div class="c">Счёт закрыт, остались только сделки и статистика.</div>';
  return `<div class="accs">${list.map(p => {
    const r = RULES[p.name] || {}, b = p.currentBalance, q = r.goal ? Math.max(0, Math.min(100, (b - r.floor) / (r.goal - r.floor) * 100)) : 0;
    return `<div class="c"><div class="hd"><h2>${esc(p.name)} <span class="m">${esc(r.plan || '')}</span></h2>${p.open ? `<span class="tg">открыто: ${p.open}</span>` : ''}</div><div class="v">${nb(b)}</div>` +
      (r.goal ? `<div class="bar"><u style="width:${q}%"></u><i style="left:calc(${q}% - 2px)"></i></div><div class="ln m"><span>закрытие ${nb(r.floor)}</span><span>цель ${nb(r.goal)}</span></div>` : '') +
      (r.floor ? line('Запас до закрытия счёта', (r.atLeast ? 'не меньше ' : '') + nb(b - r.floor), b - r.floor < p.accountSize * .02 ? 'r' : '') : '') + (r.goal ? line('Осталось до цели', nb(Math.max(0, r.goal - b))) : '') +
      (r.day ? line('Дневной лимит', r.day) : '') + line('Этот месяц', usd(p.monthUsd), cl(p.monthUsd)) + line('Сделок за месяц', p.monthTrades) +
      `<p class="m">${esc(r.note || '')}${r.note ? '<br>' : ''}Баланс по журналу${p.snapshotAt ? ', сверен с кабинетом ' + esc(p.snapshotAt.slice(0, 10)) : ', с кабинетом не сверялся'}.</p></div>`;
  }).join('')}</div>`;
}
// Ранние выходы: что было бы, если держать до стопа или тейка из сетки. Считает бот утром (whatif.js),
// здесь только сравнение: held — результат по сетке, diff — разница с тем, что получилось на самом деле.
const PERSONAL = 'ЛД';                                             // риск на личном депозите в разы больше, средний процент он бы исказил
function exit(i) {
  const w = i.t.whatIf, rs = i.done.filter(a => a.rr !== null);
  if (!w || i.open || !rs.length) return null;
  if (w.r === null) return { w, held: null };
  const props = rs.filter(a => a.prop !== PERSONAL), base = props.length ? props : rs;
  return { w, held: w.r, diff: w.r - i.r, pct: sum(base, a => a.riskPct * (w.r - a.rr)) / base.length };
}
const pc = n => { const t = Math.abs(n).toFixed(1).replace('.', ','); return (t === '0,0' ? '' : n > 0 ? '+' : '−') + t + '%'; };
const verdict = d => Math.abs(d) < .1 ? ['без разницы', ''] : d > 0 ? ['упустил', 'r'] : ['сберёг', 'g'];
// Та же функция есть в whatif.js (сообщения бота), менять вместе. Модель 5m с подтверждением на 1m — это M5.
function entryTf(t) {
  const s = String(t.entryClass || '').toLowerCase().replace(/м/g, 'm');
  return /5m|m5/.test(s) ? 'M5' : /1m|m1/.test(s) ? 'M1' : NONE;
}
const heldText = w => w.outcome === 'не дошла' ? 'не дошла, к концу дня' : w.outcome;
function exits() {
  const every = items().filter(inRange).map(i => ({ i, e: exit(i), tf: entryTf(i.t) })).filter(z => z.e).reverse();
  const all = every.filter(z => !Q.tf || z.tf === Q.tf), x = all.filter(z => z.e.held !== null), un = all.length - x.length;
  if (!every.length) return '<div class="c">За этот период нет проверенных ранних выходов. Бот проверяет их на следующее утро.</div>';
  const d = sum(x, z => z.e.diff), p = sum(x, z => z.e.pct), bad = x.filter(z => z.e.diff >= .1), ok = x.filter(z => z.e.diff <= -.1);
  const tile = (n, v, sub, c = '') => `<div class="c"><span class="m">${n}</span><div class="v ${c}">${v}</div><span class="m">${sub}</span></div>`;
  const kinds = [['Вышел в б/у', z => Math.abs(z.i.r) <= .3], ['Вышел в плюс, не дождался тейка', z => z.i.r > .3], ['Вышел в минус, не дождался стопа', z => z.i.r < -.3]];
  const pick = `<div class="fl">${[['', 'Все входы'], ['M1', 'Вход M1'], ['M5', 'Вход M5'], [NONE, 'Вход не указан']].map(([k, n]) => `<button class="chip ${Q.tf === k ? 'on' : ''}" aria-pressed="${Q.tf === k}" data-set="tf=${k}">${n}: ${every.filter(z => !k || z.tf === k).length}</button>`).join('')}</div>`;
  // Главный вопрос вкладки: оправдан ли б/у, отдельно для входов по M1 и по M5. Фильтр сверху на неё не влияет.
  const known = every.filter(z => z.e.held !== null && kinds[0][1](z));
  const be = `<div class="c"><h2>Оправдан ли б/у: M1 и M5 <span class="m">вышел в б/у, а если бы держал</span></h2><div class="tb"><table><thead><tr><th>Вход</th><th>Б/у</th><th>Стоп</th><th>Тейк</th><th>Не дошла</th><th>Если бы держал</th><th>Итог б/у</th></tr></thead><tbody>${['M1', 'M5', NONE].map(k => {
    const g = known.filter(z => z.tf === k), c = o => g.filter(z => z.e.w.outcome === o).length, df = sum(g, z => z.e.diff), [v, cls] = verdict(df);
    if (!g.length) return k === NONE ? '' : `<tr><td><b>${k}</b></td><td class="m" colspan="6">пока нет проверенных выходов в б/у</td></tr>`;
    return `<tr><td><b>${k}</b></td><td>${g.length}</td><td>${c('стоп')}</td><td>${c('тейк')}</td><td>${c('не дошла')}</td><td>${rr(sum(g, z => z.e.held))}</td><td><b class="${cls}">${v}${cls ? ' ' + Math.abs(df).toFixed(1) + 'R' : ''}</b>${g.length < 10 ? ' <span class="m">мало сделок для вывода</span>' : ''}</td></tr>`;
  }).join('')}</tbody></table></div></div>`;
  return pick + be + `<div class="k">${tile('Ранних выходов', x.length, un ? `ещё ${un} проверить нельзя` : 'проверены все')}${tile('Выход помог', ok.length, `сберёг ${rr(-sum(ok, z => z.e.diff)).replace('+', '')}`)}${tile('Выход помешал', bad.length, `упустил ${rr(sum(bad, z => z.e.diff)).replace('+', '')}`)}${tile('Дошли бы до тейка', x.filter(z => z.e.w.outcome === 'тейк').length, `до стопа ${x.filter(z => z.e.w.outcome === 'стоп').length}, не дошли ${x.filter(z => z.e.w.outcome === 'не дошла').length}`)}${tile('Если бы всегда держал', rr(d), `к тому, что вышло; ${pc(p)} счёта`, '')}</div>` +
    `<div class="c"><h2>По виду выхода <span class="m">было → стало бы, если держать</span></h2>${kinds.map(([n, f]) => { const g = x.filter(f); return g.length ? `<div class="ln"><span>${n} <span class="m">${g.length} сд.</span></span><b>${rr(sum(g, z => z.i.r))} → ${rr(sum(g, z => z.e.held))}</b></div>` : ''; }).join('')}</div>` +
    `<div class="c"><div class="tb"><table><thead><tr><th>Дата</th><th>Сделка</th><th>Вход</th><th>Вышел</th><th>Если бы держал</th><th>Лучший ход</th><th>Итог выхода</th><th>В процентах</th></tr></thead><tbody>${all.map(({ i, e, tf }) => {
      const t = i.t, id = shotId(t.shots.close5m) || shotId(t.shots.m5), name = `${esc(t.pair)} ${t.plan ? esc(t.plan.side) : ''}`;
      const first = `<tr><td>${dm(t.openedAt)} ${t.openedAt.slice(11, 16)}</td><td>${id ? `<a class="lnk" href="https://www.tradingview.com/x/${id}/" target="_blank" rel="noopener">${name}</a>` : name}</td><td>${tf === NONE ? '—' : tf}</td><td>${rr(i.r, 2)}</td>`;
      if (e.held === null) return first + '<td class="m" colspan="4">проверить нельзя: сетка в журнале не сходится со сделкой</td></tr>';
      const [v, c] = verdict(e.diff);
      return first + `<td>${esc(heldText(e.w))} <b>${rr(e.held, 2)}</b>${e.w.at ? ` <span class="m">в ${e.w.at.slice(11, 16)}</span>` : ''}</td><td>${e.w.best === null ? '—' : rr(e.w.best, 2)}</td><td><b class="${c}">${v}${c ? ' ' + Math.abs(e.diff).toFixed(2) + 'R' : ''}</b></td><td>${pc(e.pct)}</td></tr>`;
    }).join('')}</tbody></table></div><p class="m">Считается по свечам с графика, где стояла сетка, до конца того же дня. Комиссии и спред не учтены. Процент: средний по пропам, личный депозит входит в него, только если выбран отдельно.</p></div>`;
}
const SHOTS = [['close5m', 'Закрытие 5m'], ['close1m', 'Закрытие 1m'], ['close1h', 'Закрытие 1H'], ['m1', '1m'], ['m5', '5m'], ['h1', '1H'], ['h4', '4H'], ['d1', '1D'], ['dxyH1', 'DXY 1H'], ['dxyH4', 'DXY 4H'], ['dxyD1', 'DXY 1D']];
const shotId = u => (/^https:\/\/(?:www\.)?tradingview\.com\/x\/(\w+)/.exec(u || '') || [])[1];
// Комментарий к сделке. DRAFT — то, что пишется сейчас: перерисовка после обновления данных его не стирает.
// В общей копии кабинета (там нет слов дня) поля нет.
const DRAFT = {}, STATE = {};
function note(t) {
  const k = t.openedAt, a = `data-k="${k}"`;
  if (!D.words) return '';
  if (DRAFT[k] === undefined) return (t.comment ? `<p class="tx"><b>Комментарий:</b> ${esc(t.comment)}</p>` : '') + `<button class="nb" data-note="open" ${a}>${t.comment ? 'Изменить комментарий' : '+ Комментарий'}</button>`;
  const busy = STATE[k] === 'busy' ? 'disabled' : '';
  return `<div class="nt"><textarea ${a} maxlength="2000" rows="4" aria-label="Комментарий к сделке" placeholder="Что важно запомнить по этой сделке" ${busy}>${esc(DRAFT[k])}</textarea>` +
    `<div><button class="nb on" data-note="save" ${a} ${busy}>${busy ? 'Сохраняю…' : 'Сохранить'}</button> <button class="nb" data-note="close" ${a} ${busy}>Отмена</button>${STATE[k] === 'fail' ? ' <span class="r">Не сохранилось, нажми ещё раз.</span>' : ''}</div></div>`;
}
function trades() {
  const base = items().filter(i => Q.d ? i.done.length && i.day === Q.d : inRange(i));
  const opts = (k, name, list) => `<select data-sel="${k}" aria-label="${name}"><option value="">${name}: все</option>${list.map(v => `<option ${Q[k] === v ? 'selected' : ''}>${esc(v)}</option>`).join('')}</select>`;
  const uniq = f => [...new Set(base.map(i => f(i.t) || NONE))].sort(), res = i => !i.done.length ? 'открыта' : i.usd > 0 ? 'плюс' : i.usd < 0 ? 'минус' : 'б/у';
  const x = base.filter(i => (!Q.pair || (i.t.pair || NONE) === Q.pair) && (!Q.ses || (i.t.session || NONE) === Q.ses) && (!Q.gr || grade(i.t) === Q.gr) && (!Q.ts || byTs(i.t) === Q.ts) && (!Q.res || res(i) === Q.res)).reverse(), s = stat(x.filter(i => i.done.length));
  const head = `<div class="fl">${Q.d ? `<button class="chip" data-set="day=">День ${dm(Q.d)} ✕</button>` : ''}${opts('pair', 'Актив', uniq(t => t.pair))}${opts('ses', 'Сессия', uniq(t => t.session))}${opts('gr', 'Контекст / класс', uniq(grade))}${opts('ts', 'ТС', uniq(byTs))}${opts('res', 'Итог', ['плюс', 'минус', 'б/у', 'открыта'])}<span class="m">закрытых ${s.n} · ${usd(s.usd)} · ${rr(s.r)}</span></div>`;
  return head + (Q.d ? wordCard(Q.d) : '') + (x.slice(0, Q.n).map(i => {
    const t = i.t, sh = SHOTS.map(([k, n]) => [shotId(t.shots[k]), n]).filter(a => a[0]), id = sh.length && sh[0][0], url = a => 'https://www.tradingview.com/x/' + a + '/';
    const txt = (n, v) => v ? `<p class="tx"><b>${n}:</b> ${esc(v)}</p>` : '';
    return `<div class="c trd"><div>${id ? `<a href="${url(id)}" target="_blank" rel="noopener"><img loading="lazy" src="https://s3.tradingview.com/snapshots/${id[0].toLowerCase()}/${id}.png" alt="Скрин сделки ${esc(t.pair)} ${dm(t.openedAt)}"></a><div class="sh">${sh.map(a => `<a href="${url(a[0])}" target="_blank" rel="noopener">${a[1]}</a>`).join('')}</div>` : '<span class="m">скринов нет</span>'}</div>` +
      `<div><b style="font-size:16px">${esc(t.pair)} ${t.plan ? esc(t.plan.side) : ''}</b> <span class="m">${dm(t.openedAt)}.${t.openedAt.slice(0, 4)} ${t.openedAt.slice(11, 16)}</span><div class="tags">${[t.session, grade(t) !== NONE && (t.grade.includes('контекст') ? t.grade : 'Класс ' + t.grade), t.entryClass, byTs(t) !== NONE && byTs(t), t.plan && t.plan.rr !== null && 'План ' + t.plan.rr + 'R'].filter(Boolean).map(z => `<span class="tg">${esc(z)}</span>`).join('')}</div>${txt('За', t.thoughts)}${txt('Против', t.against)}${txt('Вывод', t.notes)}${note(t)}</div>` +
      `<div>${i.done.length ? `<div class="v ${cl(i.usd)}" style="margin-top:0">${usd(i.usd)}</div><div class="m">${rr(i.r, 2)}</div>` : '<div class="v" style="margin-top:0">открыта</div>'}${(e => e && e.held !== null ? `<div class="ln"><span class="m">Если бы держал</span><b>${rr(e.held, 2)}</b></div>` : '')(exit(i))}${i.mine.map(a => `<div class="ln"><span class="m">${esc(a.prop)}</span><b class="${cl(a.usd)}">${a.usd === null ? 'открыта' : usd(a.usd)}</b></div>`).join('')}</div></div>`;
  }).join('') || '<div class="c">Сделок нет.</div>') + (x.length > Q.n ? `<button class="more" data-set="n=${Q.n + 20}">Показать ещё (${x.length - Q.n})</button>` : '');
}
function draw() {
  const el = document.activeElement, typing = el && el.tagName === 'TEXTAREA' && [el.dataset.k, el.selectionStart, el.selectionEnd];
  const btn = (list, c, k, key) => list.map(([i, n]) => `<button class="${c} ${i === k ? 'on' : ''}" aria-pressed="${i === k}" data-set="${key}=${esc(i)}">${esc(n)}</button>`).join('');
  $('per').innerHTML = btn(Object.entries(PER), 'p', Q.p, 'p') + (Q.p === 'c' ? `<input class="dt" type="date" data-sel="f" value="${esc(Q.f)}" aria-label="С"><input class="dt" type="date" data-sel="t" value="${esc(Q.t)}" aria-label="По">` : '');
  const used = [...new Set([...D.trades.flatMap(t => t.accounts.map(a => a.prop)), ...D.props.map(p => p.name)])];   // новый счёт виден и без сделок
  const names = ORDER.filter(n => used.includes(n)).concat(used.filter(n => !ORDER.includes(n)));
  $('acc').innerHTML = btn([['Все', 'Все'], ...names.map(n => [n, D.props.some(p => p.name === n) ? n : n + ' (закрыт)'])], 'p', Q.a, 'a');
  $('nav').innerHTML = btn([['o', 'Обзор'], ['a', 'Счета'], ['t', 'Сделки'], ...(D.trades.some(t => t.whatIf) ? [['e', 'Ранние выходы']] : [])], 't', Q.v, 'v');
  const at = new Date(D.at * 1000);
  $('upd').textContent = `данные на ${dm(iso(at))} ${at.toTimeString().slice(0, 5)}`;
  $('m').innerHTML = (D.failed ? '<div class="c warn">Таблица сейчас не отвечает, показаны последние сохранённые данные.</div>' : '') + (Q.v === 'a' ? accounts() : Q.v === 't' ? trades() : Q.v === 'e' ? exits() : overview());
  if (typing) { const x = document.querySelector(`textarea[data-k="${typing[0]}"]`); if (x) { x.focus({ preventScroll: true }); x.setSelectionRange(typing[1], typing[2]); } }
  $('tip').hidden = true;
  history.replaceState(null, '', '#' + new URLSearchParams(Object.entries({ v: Q.v, p: Q.p, a: Q.a, d: Q.d, f: Q.f, t: Q.t }).filter(e => e[1])));
}
function set(k, v) {
  if (k === 'day') { Q.d = v; if (v) { Q.v = 't'; Q.pair = Q.ses = Q.gr = Q.ts = Q.res = ''; } }
  else Q[k] = k === 'n' ? +v : v;
  if (k === 'p') { Q.d = Q.cal = ''; if (v === 'c' && !Q.f) { Q.f = now().slice(0, 8) + '01'; Q.t = now(); } }
  if (k === 'f' || k === 't') Q.cal = '';
  if (k !== 'n') Q.n = 20;
  draw();
  if (k === 'day' || k === 'v') scrollTo(0, 0);
}
document.addEventListener('click', e => { const b = e.target.closest('[data-set]'); if (b && !b.disabled) { const s = b.dataset.set, i = s.indexOf('='); set(s.slice(0, i), s.slice(i + 1)); } tip(e); });
document.addEventListener('change', e => { if (e.target.dataset.sel) set(e.target.dataset.sel, e.target.value); });
function tip(e) {
  const b = e.target.closest && e.target.closest('[data-tip]'), t = $('tip');
  t.hidden = !b; if (!b) return;
  t.textContent = b.dataset.tip; const w = t.offsetWidth;
  t.style.left = Math.max(6, Math.min(innerWidth - w - 6, e.clientX - w / 2)) + 'px'; t.style.top = Math.max(6, e.clientY - 40) + 'px';
}
document.addEventListener('pointermove', tip);
// Всё ниже в общую копию не попадает (share.py обрезает файл на load).
async function load(fresh) {
  const r = await fetch('/api/data' + (fresh ? '?fresh' : ''));
  if (r.status === 401) { location.href = '/login'; return; }
  if (!r.ok) throw new Error(r.status);
  const d = await r.json(), changed = !D || d.at !== D.at || d.failed !== D.failed; D = d;
  for (const t of D.trades) if (SAVED[t.openedAt] !== undefined) t.comment = SAVED[t.openedAt];   // снимок мог начаться до записи
  if (changed) draw();
}
const SAVED = {};
async function saveNote(k) {
  const t = D.trades.find(x => x.openedAt === k), text = DRAFT[k].trim();
  if (text === (t.comment || '')) { delete DRAFT[k]; delete STATE[k]; return draw(); }
  STATE[k] = 'busy'; draw();
  try {
    const r = await fetch('/api/comment', { method: 'POST', body: new URLSearchParams({ row: t.row, openedAt: k, text }) });
    if (r.status === 401) { STATE[k] = 'fail'; draw(); alert('Вход закончился. Скопируй комментарий и войди заново.'); return; }
    if (!r.ok) throw new Error(r.status);
    SAVED[k] = text; delete DRAFT[k]; delete STATE[k];
    D.trades.find(x => x.openedAt === k).comment = text;
  } catch (e) { STATE[k] = 'fail'; }
  draw();
}
document.addEventListener('input', e => { if (e.target.tagName === 'TEXTAREA') DRAFT[e.target.dataset.k] = e.target.value; });
document.addEventListener('click', e => {
  const b = e.target.closest('[data-note]'); if (!b || b.disabled) return;
  const k = b.dataset.k, what = b.dataset.note;
  if (what === 'save') return saveNote(k);
  delete STATE[k];
  if (what === 'open') DRAFT[k] = D.trades.find(x => x.openedAt === k).comment || ''; else delete DRAFT[k];
  draw();
  if (what === 'open') document.querySelector(`textarea[data-k="${k}"]`).focus();
});
const refresh = () => load(true).catch(() => { if (D) { D.failed = true; draw(); } else $('m').innerHTML = '<div class="c warn">Не удалось загрузить журнал. Обнови страницу через минуту.</div>'; });
load(false).catch(() => {}).then(refresh);                      // сначала сохранённое, следом свежее
document.addEventListener('visibilitychange', () => { if (!document.hidden && D && Date.now() / 1000 - D.at > 120) refresh(); });
