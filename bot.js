require('dotenv').config();
const { Telegraf } = require('telegraf');
const axios = require('axios');
const express = require('express');

// handlerTimeout по умолчанию 90 секунд — меньше, чем съёмка шести таймфреймов (85–100 с).
// По истечении Telegraf роняет обработчик ошибкой «Promise timed out», а в режиме опроса
// это валит и сам опрос. Даём десять минут: все долгие шаги укладываются с запасом.
const bot = new Telegraf(process.env.TELEGRAM_TOKEN, { handlerTimeout: 600000 });
const WEBHOOK_URL = 'https://script.google.com/macros/s/AKfycbyrKuqc4_RwXsu2y_kCZVLbD6BUFMnqyzuokQun-4J13aWQlc96pgME2Ai3vef_oYVhQw/exec';

// Состояние диалога переживает перезапуск бота: иначе выкатка новой версии или
// падение посреди закрытия сделки стирают всё, и пользователь начинает заново
// (так и случилось 23.09 — перезапуск пришёлся ровно на ввод суммы).
// Промисы съёмки не сериализуются: вместо них пишем флаг и после старта запускаем заново.
const STATE_FILE = process.env.STATE_FILE || `${__dirname}/state.json`;
const rawStates = new Map();

function saveStates() {
  try {
    const out = {};
    for (const [chatId, st] of rawStates) {
      const copy = Object.assign({}, st);
      copy.pendingShots = !!copy.snapshots;
      copy.pendingCloseShots = !!copy.closeShots;
      delete copy.snapshots;
      delete copy.closeShots;
      out[chatId] = copy;
    }
    require('fs').writeFileSync(STATE_FILE, JSON.stringify(out));
  } catch (error) {
    console.error('State save error:', error.message);
  }
}

const userStates = {
  get: key => rawStates.get(key),
  set: (key, value) => { rawStates.set(key, value); saveStates(); return userStates; },
  delete: key => { const had = rawStates.delete(key); saveStates(); return had; },
  get size() { return rawStates.size; }
};

function restoreStates() {
  const obsolete = [];
  let saved;
  try {
    saved = JSON.parse(require('fs').readFileSync(STATE_FILE, 'utf8'));
  } catch (error) {
    return;
  }

  for (const [chatId, st] of Object.entries(saved)) {
    if (st.pendingShots && st.symbol && WORKER_URL) {
      st.snapshots = requestSnapshots(st.symbol, entryShotOpts(st));
      st.snapshots.catch(() => {});
    }
    if (st.pendingCloseShots && st.closingTrade && WORKER_URL) {
      const symbol = symbolForPair(st.closingTrade.pair);
      if (symbol) {
        st.closeShots = requestSnapshots(symbol, { tfs: CLOSE_TFS, dxy: null });
        st.closeShots.catch(() => {});
      }
    }
    // Вопрос Long/Short убран 13.10. Диалог, застрявший на нём, переводим на
    // новый шаг и переспрашиваем — иначе у человека остаются кнопки, которые
    // больше никто не слушает, и диалог становится тупиком.
    if (st.step === 'waiting_position') {
      st.step = 'waiting_against';
      obsolete.push(Number(chatId));
    }

    rawStates.set(Number(chatId), st);
  }

  if (rawStates.size) console.log(`♻️ Восстановлено диалогов: ${rawStates.size}`);

  // Переведённый шаг надо сохранить, иначе каждый следующий перезапуск
  // переспрашивал бы заново.
  if (obsolete.length) saveStates();

  obsolete.forEach(chatId => {
    bot.telegram.sendMessage(chatId, `Вопрос про Long/Short убран.\n\n${AGAINST_QUESTION}`)
      .catch(error => console.error('Не смог переспросить:', error.message));
  });
}

// Apps Script отвечает на POST редиректом на script.googleusercontent.com/…/echo,
// а содержимое по этому адресу реплицируется с задержкой: первый GET нередко
// получает 404 или редирект обратно на /exec (→ «doGet не найден»). Скрипт при
// этом уже отработал, поэтому повторяем только GET по тому же Location.
// Повторный POST — крайний случай; он безопасен, так как записи идемпотентны
// по requestId (скрипт вернёт сохранённый ответ, а не запишет второй раз).
const sleep = (ms) => new Promise(r => setTimeout(r, ms));

// Часть серверов Google из облака Oracle бывает недоступна: 16.11.2026 адрес
// 142.251.14.132 молчал, а соседние .101/.138 отвечали за 0.16 с. DNS отдаёт сразу
// несколько адресов, а Node берёт первый — все три повтора стучались в один и тот же
// мёртвый, и пользователь получил «Не могу прочитать журнал». Поэтому адрес выбираем
// сами: случайный из всех, кроме тех, что недавно не ответили. Только IPv4 — IPv6 у
// сервера нет, и попытки по нему лишь добавляли ENETUNREACH.
const dns = require('dns');
const https = require('https');
const badIps = new Map();                   // адрес → до какого момента его не трогать
const BAD_IP_MS = 30 * 60 * 1000;

function markBadIp(error) {
  const until = Date.now() + BAD_IP_MS;
  for (const e of [error, ...((error && error.errors) || [])]) {
    if (e && e.address && /\./.test(e.address) && /ETIMEDOUT|ECONNREFUSED|EHOSTUNREACH|ECONNRESET/.test(e.code || '')) {
      badIps.set(e.address, until);
    }
  }
  for (const m of String((error && error.message) || '').matchAll(/(?:ETIMEDOUT|ECONNREFUSED|EHOSTUNREACH) (\d+\.\d+\.\d+\.\d+):\d+/g)) {
    badIps.set(m[1], until);
  }
}

// Отдаём Node ВСЕ адреса: живые в случайном порядке, недавно не ответившие — в конце.
// Node (autoSelectFamily) сам переходит к следующему адресу, если текущий молчит
// дольше ~250 мс, так что мёртвый адрес стоит доли секунды, а не таймаут целиком.
// Отдать один адрес было бы хуже: если он мёртвый, соединение висит до системного
// таймаута.
function lookupAvoidingBad(hostname, options, callback) {
  dns.lookup(hostname, { all: true, family: 4 }, (err, addrs) => {
    if (err) return callback(err);
    const now = Date.now();
    const shuffle = list => list.map(a => [Math.random(), a]).sort((x, y) => x[0] - y[0]).map(x => x[1]);
    const good = shuffle(addrs.filter(a => !(badIps.get(a.address) > now)));
    const bad = addrs.filter(a => badIps.get(a.address) > now);
    const ordered = [...good, ...bad].map(a => ({ address: a.address, family: 4 }));
    if (options && options.all) return callback(null, ordered);
    callback(null, ordered[0].address, 4);
  });
}

const sheetsAgent = new https.Agent({ keepAlive: true, lookup: lookupAvoidingBad });

async function fetchEcho(location, attempts = 6) {
  let last = '';
  let redirects = 0;
  for (let i = 1; i <= attempts; i++) {
    const r = await axios.get(location, { maxRedirects: 0, validateStatus: () => true, httpsAgent: sheetsAgent, timeout: 30000 });
    if (r.status === 200 && r.data && typeof r.data === 'object') return r.data;
    last = `status ${r.status}`;
    // 404 обычно проходит через секунду; редирект обратно на /exec — ключ уже мёртв
    if (r.status === 302 && ++redirects >= 2) break;
    if (i < attempts) await sleep(500 * i);
  }
  throw new Error('echo not ready: ' + last);
}

// Веб-приложение таблицы отвечает анонимным запросам — иначе бот не смог бы писать
// без входа в гугл, — поэтому каждый запрос несёт общий ключ из .env.
const SHEETS_KEY = process.env.SHEETS_KEY || '';

async function sheetsPost(payload, attempts = 3) {
  let lastError = null;
  if (SHEETS_KEY) payload = Object.assign({ key: SHEETS_KEY }, payload);

  for (let i = 1; i <= attempts; i++) {
    try {
      const r = await axios.post(WEBHOOK_URL, payload, { maxRedirects: 0, validateStatus: () => true, httpsAgent: sheetsAgent, timeout: 30000 });

      if (r.status === 200 && r.data && typeof r.data === 'object') return r.data;

      if (r.status === 302 && r.headers.location) {
        return await fetchEcho(r.headers.location);
      }

      lastError = new Error(`unexpected reply: status ${r.status}`);
    } catch (error) {
      lastError = error;
      markBadIp(error);                     // следующая попытка пойдёт на другой адрес
    }
    console.warn(`Sheets attempt ${i}/${attempts} failed (${payload.action || 'add'}): ${lastError.message}`);
    if (i < attempts) await sleep(1500);
  }

  throw lastError;
}

function newRequestId() {
  return Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 10);
}

// Список пропов живёт в Apps Script (PROPS) — бот берёт его оттуда,
// чтобы не держать две копии. Fallback на случай недоступности Sheets.
const DEFAULT_PROPS = ['CFT', 'TFW', 'ЛД', 'FundingPips 2'];
let propsCache = null;
// Размеры аккаунтов (лист Props) — база для пересчёта риска $ → %.
// После пройденного челленджа размер меняется строкой в Props, поэтому держать их
// вечно нельзя — обновляем при каждом обращении, но В ФОНЕ.
let propSizes = {};
let propInfoInflight = null;

// Запустить обновление, не дожидаясь. Повторный вызов пока идёт первый —
// это тот же запрос, а не второй: Apps Script и так медленный.
function startPropInfo() {
  if (propInfoInflight) return propInfoInflight;
  propInfoInflight = sheetsPost({ action: 'ping' })
    .then(data => {
      const props = data && data.data && data.data.props;
      if (Array.isArray(props) && props.length > 0) propsCache = props;
      if (data && data.data && data.data.sizes) propSizes = data.data.sizes;
    })
    .catch(error => console.error('Props fetch error:', error.message))
    .finally(() => { propInfoInflight = null; });
  return propInfoInflight;
}

async function getProps() {
  if (propsCache) return propsCache;
  await fetchPropInfo();
  return propsCache || DEFAULT_PROPS;
}

// Apps Script отвечает то за 5 секунд, то за полторы минуты — и всё это время
// раньше висел диалог. 07.10 пользователь нажал Short, минуту не получал ответа,
// а потом Telegram объявлял нажатие просроченным: один медленный запрос внутри
// обработчика кнопки останавливает бота целиком, он разбирает апдейты по очереди.
// Поэтому: знаем ответ — отдаём мгновенно и обновляем в фоне; не знаем — ждём,
// но только первый раз (список пропов и размеры прогреваются при старте бота).
async function fetchPropInfo() {
  if (propsCache && Object.keys(propSizes).length) {
    startPropInfo();
    return { props: propsCache, sizes: propSizes };
  }
  await startPropInfo();
  return { props: propsCache || DEFAULT_PROPS, sizes: propSizes };
}

// 300$ на аккаунте 50 000$ → 0.6 (%). Три знака хватает: 333$/100k = 0.333
function usdToRiskPct(usd, size) {
  return Math.round(usd / size * 100 * 1000) / 1000;
}

// DXY прикладываем только к доллару: для UK100 и прочих индексов он не нужен,
// а лишние три снимка — это лишняя минута ожидания и пустой мусор в колонках L–N.
const DXY_FOR = (process.env.DXY_FOR || 'USDCHF').split(',').map(x => x.trim());

function dxyOpts(symbolOrAsset) {
  const asset = String(symbolOrAsset).split(':').pop();
  return DXY_FOR.includes(asset) ? {} : { dxy: null };
}

// Воркер снапшотов живёт на том же сервере и слушает только localhost.
// Если переменной нет (запуск не на сервере) — авторежим выключен, бот работает как раньше.
const WORKER_URL = process.env.WORKER_URL || '';

// Символ берём из самой ссылки: в <title> страницы снапшота он есть всегда.
// Зашивать символ в код нельзя: разметка привязана к брокеру, а брокера пользователь меняет.
// Язык страницы значения не имеет: с телефона ссылка приходит с домена ru. и заголовок
// выглядит как «Снимок графика «PEPPERSTONE:USDCHF» от leonovdigital», а с компьютера —
// «PEPPERSTONE:USDCHF Chart Image by leonovdigital». Ищем сам шаблон БИРЖА:СИМВОЛ.
async function symbolFromLink(link) {
  try {
    const r = await axios.get(link, { timeout: 15000, headers: { 'User-Agent': 'Mozilla/5.0' } });
    const title = String(r.data).match(/<title>([\s\S]*?)<\/title>/i);
    if (!title) return null;
    const m = title[1].match(/([A-Z][A-Z0-9_]*:[A-Z0-9_.]+!?)/);
    return m ? m[1] : null;
  } catch (error) {
    console.error('Symbol fetch error:', error.message);
    return null;
  }
}

// Возвращает промис с шестью ссылками. Запускается сразу, как пришла ссылка, и «доспевает»,
// пока пользователь отвечает на вопросы, — к моменту записи скрины обычно уже готовы.
// Возвращает ссылки по таймфреймам. План сделки, прочитанный с графика, кладём
// туда же под ключом __position: все, кто читает ссылки, спрашивают их по имени
// таймфрейма, а двойное подчёркивание сразу говорит, что это не ссылка.
function requestSnapshots(symbol, opts = {}) {
  return axios.post(`${WORKER_URL}/snapshots`, Object.assign({ symbol }, opts), { timeout: 240000 })
    .then(r => Object.assign({ __position: r.data.position || null }, r.data.links))
    .catch(err => {
      const reason = (err.response && err.response.data && err.response.data.error) || err.message;
      throw new Error(reason);
    });
}

// Если в момент записи скрины не снялись — бот не просит пользователя ничего делать,
// а пробует сам: две попытки с паузой, и допишет их в ту же строку, когда получится.
// Строку знаем точно (её вернул Apps Script), поэтому промахнуться мимо сделки нельзя.
async function backfillScreenshots(ctx, row, state, firstError) {
  const symbol = state.symbol;
  for (let attempt = 1; attempt <= 2; attempt++) {
    await sleep(attempt === 1 ? 20000 : 90000);
    try {
      const s = await requestSnapshots(symbol, entryShotOpts(state));
      const reply = await sheetsPost({
        action: 'setScreenshots',
        requestId: newRequestId(),
        row: row,
        links: { m1: s['1m'], m5: s['5m'], h1: s['1h'], h4: s['4h'], d1: s['1d'], dxy1h: s.dxy1h, dxy4h: s.dxy4h, dxy1d: s.dxy1d }
      });
      if (reply && reply.success === true) {
        await ctx.reply(`📸 Скрины досняты и записаны (строка ${reply.data.row}).`).catch(() => {});
        return;
      }
      console.error('Backfill write failed:', JSON.stringify(reply).slice(0, 200));
    } catch (error) {
      console.error(`Backfill attempt ${attempt} failed:`, error.message);
      firstError = error.message;
    }
  }
  await ctx.reply(`❌ Скрины так и не снялись: ${firstError}\nПроверь съёмщика: /tv\nКогда починится — /shots <ссылка на вход>`).catch(() => {});
}

// В журнале хранится пара без брокера («USDCHF»), а воркеру нужен полный символ
// («PEPPERSTONE:USDCHF»): разметка привязана к брокеру. Запоминаем соответствие при
// открытии сделки, чтобы при закрытии — возможно, через сутки и после перезапуска —
// знать, чей график снимать.
const SYMBOLS_FILE = process.env.SYMBOLS_FILE || `${__dirname}/symbols.json`;

function loadSymbols() {
  try {
    return JSON.parse(require('fs').readFileSync(SYMBOLS_FILE, 'utf8'));
  } catch (error) {
    return {};
  }
}

function rememberSymbol(pair, symbol) {
  try {
    const all = loadSymbols();
    all[pair] = symbol;
    require('fs').writeFileSync(SYMBOLS_FILE, JSON.stringify(all, null, 2));
  } catch (error) {
    console.error('Symbols save error:', error.message);
  }
}

function symbolForPair(pair) {
  return loadSymbols()[pair] || null;
}

async function workerHealth() {
  if (!WORKER_URL) return null;
  try {
    const r = await axios.get(`${WORKER_URL}/health`, { timeout: 8000 });
    return r.data;
  } catch (error) {
    return { ok: false, error: error.message };
  }
}

// Съёмщик живёт своей жизнью: Chromium может упасть, TradingView — разлогинить.
// Раньше пользователь узнавал об этом только в момент сделки, когда скрины уже
// не снялись (23.09: браузер лежал 20 минут, и сделка записалась без таймфреймов).
// Поэтому бот сам опрашивает съёмщика и пишет в чат, когда тот сломался и когда ожил.
const WATCH_INTERVAL = Number(process.env.WATCH_INTERVAL_MS || 5 * 60 * 1000);
const WATCH_FAILS_BEFORE_ALERT = 2;   // одиночный промах — обычно штатный перезапуск браузера
let watchFails = 0;
let watchAlerted = false;
let watchTimer = null;

// Кому писать. Бот личный, поэтому если диалог ровно один — берём его чат.
function adminChatId() {
  if (process.env.ADMIN_CHAT_ID) return Number(process.env.ADMIN_CHAT_ID);
  const ids = [...rawStates.keys()];
  return ids.length === 1 ? ids[0] : null;
}

async function notifyAdmin(text) {
  const chatId = adminChatId();
  if (!chatId) return false;
  try {
    await bot.telegram.sendMessage(chatId, text, { parse_mode: 'Markdown' });
    return true;
  } catch (error) {
    console.error('Notify failed:', error.message);
    return false;
  }
}

async function checkWorker() {
  if (!WORKER_URL) return;
  const health = await workerHealth();
  const ok = !!(health && health.ok && health.loggedIn);

  if (ok) {
    if (watchAlerted) await notifyAdmin('✅ Съёмщик графиков снова работает — скрины снимаются как обычно.');
    watchFails = 0;
    watchAlerted = false;
    return;
  }

  watchFails++;
  console.error(`Worker health check failed (${watchFails}):`, JSON.stringify(health));
  if (watchFails < WATCH_FAILS_BEFORE_ALERT || watchAlerted) return;

  watchAlerted = true;
  const why = health && health.error ? health.error
            : health && !health.loggedIn ? 'TradingView разлогинил'
            : 'не отвечает';
  await notifyAdmin(
    `⚠️ *Съёмщик графиков лежит:* ${why}\n` +
    'Сделки записывай как обычно — скрины таймфреймов дошлю, когда починится.'
  );
}

// Проверка здоровья отвечает «жив», даже когда съёмщик уже еле дышит: она только
// смотрит, есть ли вкладка и не разлогинило ли TradingView. А ломалось дважды иначе —
// снимать он продолжал, но всё медленнее (84 секунды → 931), пока не упёрся совсем.
// Поэтому раз в сутки перед лондонской сессией бот делает настоящий пробный снимок
// и меряет время. Так поломка находится за завтраком, а не в момент входа.
const CANARY_HHMM = process.env.CANARY_HHMM || '09:00';         // по Минску, до открытия LO
const CANARY_SLOW_SEC = Number(process.env.CANARY_SLOW_SEC || 180);
let canaryDoneOn = null;

function minskDay(date) {
  return new Intl.DateTimeFormat('ru-RU', { timeZone: 'Europe/Minsk' }).format(date);
}

// Пробный снимок. null — всё в порядке, иначе строка с предупреждением.
// Об успехе больше не пишем отдельно: пользователь просил вместо «всё работает»
// присылать новости, а молчание проверки и так означает, что съёмщик жив.
async function runCanary() {
  const symbol = Object.values(loadSymbols())[0];
  if (!symbol) return null;                                     // ещё не знаем ни одного символа

  const started = Date.now();
  try {
    const links = await requestSnapshots(symbol, { tfs: ['1h'], dxy: null });
    const seconds = Math.round((Date.now() - started) / 1000);

    if (!links || !links['1h']) {
      return '⚠️ Съёмщик ответил, но ссылки не дал. Скрины сегодня могут не сняться.';
    }
    if (seconds > CANARY_SLOW_SEC) {
      return `⚠️ Пробная съёмка заняла ${seconds} с вместо обычных 80–90 — съёмщик тормозит, скоро может отвалиться. Скажи мне, я посмотрю.`;
    }
    return null;
  } catch (error) {
    return `⚠️ Пробная съёмка не прошла: ${error.message}. Скрины сегодня не снимутся — сделки записывай как обычно, дошлю, когда починится.`;
  }
}

// Красные новости. Какие валюты двигают каждый актив — от этого зависит, какие
// новости показывать: GDP Великобритании важен для UK100 и безразличен для USDCHF.
const ASSET_CURRENCIES = {
  UK100: ['GBP'],
  USDCHF: ['USD', 'CHF'],
  XAUUSD: ['USD'],
  US100: ['USD'],
  US30: ['USD']
};

// Фирмы, их счета и календарь новостей. Разные фирмы размечают новости по-разному,
// поэтому календарь задаётся на фирму, а не общий.
//
// note — сноска, если список по этому календарю у фирмы не официальный. Бот ставит
// значок и печатает сноску, чтобы на совпадение не полагались вслепую.
//
// FundingPips (подтвердила поддержка 12.11.2026): официальный — только их собственный
//   календарь, считаются события с меткой Restricted, рейтинг других календарей
//   роли не играет. Страница fundingpips.com/economic-calendar закрыта защитой Vercel
//   от автоматических браузеров — и с сервера, и отсюда. Обходить её не стали.
//   Поэтому Forex Factory — подсказка, а сверять надо по их ссылке.
// Finotive здесь нет: счета закрыты (100k 19.11.2026, Instant 24.12.2026).
// Старый FundingPips слит 29.12.2026, в тот же день куплен новый — «FundingPips 2».
const FIRMS = [
  // Только валюты активов, а не все. Правило в справке FundingPips — «новость по
  // затронутой валюте»; первый сотрудник поддержки сказал, что UK100 — это GBP. Второй
  // «рекомендовал» смотреть все Restricted, но рекомендация не правило, а пользователю
  // нужно только то, за что наказывают.
  // ownCalendar: точный список берётся из их кабинета — его читает Safari на Маке
  // пользователя (mac/fp-calendar). Forex Factory — только запасной вариант, пока
  // календарь не прочитан, и тогда со значком ≈.
  { name: 'FundingPips', accounts: ['FundingPips 2'], calendar: 'Forex Factory', source: 'forexfactory', impacts: ['High'],
    ownCalendar: 'fundingpips',
    mark: '≈', note: 'FundingPips считает только свой календарь (метка Restricted), Forex Factory может расходиться — сверь: https://fundingpips.com/economic-calendar' },
  // Crypto Fund Trader (счёт CFT, 2-Phase 100k, куплен 20.11.2026): FAQ — «News trading
  // is allowed»; окно ±2 мин только у программы Ascend. Ловушка — не новости, а хедж
  // (Terms 7.1). Пункт про чужие идеи из строки убран по просьбе пользователя 22.11.2026.
  { name: 'Crypto Fund Trader', accounts: ['CFT'], noNewsWindow: true,
    rule: 'новости разрешены (2-Phase). Нельзя: встречные позиции по одному инструменту, в том числе между счетами' },
  // The Funded Way (счёт TFW, Rapid PRO Way — instant funded 100k, куплен 21.11.2026).
  // Правила подтвердила поддержка (пользователь, 22.11.2026): ±5 минут от красной новости
  // нельзя открывать, закрывать руками (и частично), менять SL/TP (и в б/у), ставить,
  // менять и удалять отложки; речи и пресс-конференции — всё событие + 5 минут. Держать
  // позицию и срабатывание заранее выставленных SL/TP — можно. Только инструменты,
  // напрямую связанные с валютой новости. Календарь — официально Forex Factory, красная
  // папка (поддержка, 22.11.2026). Отложка, выставленная ДО окна и сработавшая внутри, —
  // не нарушение; ставить, менять и удалять отложки внутри окна нельзя. Окно — tfwWindow, в утреннем сообщении — в строке новости.
  { name: 'The Funded Way', accounts: ['TFW'], calendar: 'Forex Factory', source: 'forexfactory', impacts: ['High'],
    ownBlock: 'tfw' }
];

// Forex Factory ограничивает частоту запросов и отвечает 429, если его дёргать
// часто. Поэтому последняя удачная выгрузка хранится на диске: если утром он не
// ответил, берём её — это та же неделя, события в ней те же. Копия старше суток
// не годится: неделя могла смениться.
const FF_CACHE_FILE = process.env.FF_CACHE_FILE || `${__dirname}/ff-cache.json`;

async function fetchForexFactory() {
  const fs = require('fs');
  try {
    const r = await axios.get(process.env.FF_URL || 'https://nfs.faireconomy.media/ff_calendar_thisweek.json', {
      timeout: 20000, headers: { 'User-Agent': 'Mozilla/5.0' }
    });
    if (!Array.isArray(r.data)) throw new Error('Forex Factory отдал не список');
    try { fs.writeFileSync(FF_CACHE_FILE, JSON.stringify({ at: Date.now(), events: r.data })); } catch (e) { /* копия — не главное */ }
    return r.data;
  } catch (error) {
    try {
      const cached = JSON.parse(fs.readFileSync(FF_CACHE_FILE, 'utf8'));
      if (Date.now() - cached.at < 24 * 3600 * 1000 && Array.isArray(cached.events)) {
        console.error(`Forex Factory не ответил (${error.message}), беру копию от ${new Date(cached.at).toISOString()}`);
        return cached.events;
      }
    } catch (e) { /* копии нет */ }
    throw error;
  }
}

const minskTime = d => new Intl.DateTimeFormat('ru-RU', {
  timeZone: 'Europe/Minsk', hour: '2-digit', minute: '2-digit'
}).format(d);

// Календарь FundingPips, прочитанный Safari на Маке пользователя (mac/fp-calendar).
// Мак кладёт итог чтения в таблицу; здесь его разбираем.
async function fetchFpCalendar() {
  const r = await sheetsPost({ action: 'getFpCalendar' });
  return (r && r.data) || null;
}

function to24h(s) {
  const m = String(s || '').match(/(\d{1,2}):(\d{2})\s*(AM|PM)?/i);
  if (!m) return '??:??';
  let h = Number(m[1]);
  const ap = (m[3] || '').toUpperCase();
  if (ap === 'PM' && h < 12) h += 12;
  if (ap === 'AM' && h === 12) h = 0;
  return `${String(h).padStart(2, '0')}:${m[2]}`;
}

// Что в строке означает метку Restricted (замочек), видно только по настоящей
// странице — кабинет закрыт, разметку снаружи не посмотреть. Мак присылает все
// значки строки, а решаем здесь: правка не требует трогать Мак.
// Первое настоящее чтение (13.11.2026) показало разметку: важность события — в кнопке
// с aria-label «Low Impact» / «Medium Impact» / «High Impact». Сам замочек тогда
// не попался — после 18:30 в календаре остались только низкие и средние события.
// FundingPips в справке пишут, что метку Restricted получают high-impact новости и
// речи, поэтому запретным считаем событие с замочком ИЛИ с High Impact.
// «lock» — только отдельным словом: в каждой строке есть CSS-класс «inline-block»,
// и простое /lock/ находило в нём «замочек» — все строки выходили запретными.
function fpRestricted(row) {
  return (row.icons || []).some(i => /\block\b|restrict|~High Impact~/i.test(i));
}

function fpImpactKnown(row) {
  return (row.icons || []).some(i => /~(Low|Medium|High) Impact~/i.test(i));
}

// Какие из его активов задевает новость по этой валюте: GBP → UK100, USD → USDCHF и
// XAUUSD. Фирмы ограничивают только инструменты, которых касается новость
// (FundingPips, 13.11.2026), поэтому рядом с новостью — именно эти активы.
function assetsHit(currency) {
  const hit = ASSETS.filter(a => (ASSET_CURRENCIES[a] || []).includes(currency));
  return hit.length ? ` ⛔ ${hit.join(', ')}` : '';
}

function fpEventsToday(fp, currencies) {
  const rows = (fp.data && fp.data.rows) || [];
  const parsed = rows
    .filter(r => !r.day || /^today/i.test(r.day))
    .map(r => {
      const parts = String(r.text || '').split(' | ');
      const ci = parts.findIndex(p => /^[A-Z]{3}$/.test(p));
      return {
        time: to24h(parts[0]),
        currency: ci >= 0 ? parts[ci] : '',
        // В ячейке названия через табуляцию идут ещё «прошлое» и «прогноз».
        title: (ci >= 0 ? (parts[ci + 1] || '') : parts.slice(1).join(' ')).split('\t')[0].trim(),
        restricted: fpRestricted(r)
      };
    });
  return {
    // Разметку понимаем, если видим важность или замочек. Только тогда «нет запретных»
    // значит «нет», а не «не распознал».
    lockSeen: rows.some(r => fpRestricted(r) || fpImpactKnown(r)),
    restricted: parsed.filter(e => e.restricted && currencies.includes(e.currency)),
    mine: parsed.filter(e => currencies.includes(e.currency))
  };
}

// Строка про FundingPips по прочитанному календарю. final — список точный и запасной
// Forex Factory не нужен.
function fpCalendarLine(fp, today, currencies, label) {
  if (!fp || fp.date !== today) {
    return { final: false, text: `⏳ ${label}: календарь FundingPips ещё не прочитан — Мак сегодня ещё не включался. Дочитаю, как проснётся (до 21:00).` };
  }
  const list = evs => [...evs].sort((a, b) => a.time.localeCompare(b.time)).map(e => `${e.time}${assetsHit(e.currency)} — ${e.currency} ${e.title}`);
  if (fp.status === 'ok') {
    const { lockSeen, restricted, mine } = fpEventsToday(fp, currencies);
    if (!lockSeen && mine.length) {
      return { final: true, text: [
        `🔴 ${label}, по календарю FundingPips (метку Restricted распознать не смог — показываю все события по твоим валютам):`,
        ...list(mine)
      ].join('\n') };
    }
    if (!restricted.length) return { final: true, text: `✅ ${label}: нет — по календарю FundingPips` };
    return { final: true, text: [`🔴 ${label}, по календарю FundingPips:`, ...list(restricted)].join('\n') };
  }
  if (fp.status === 'logged_out') {
    return { final: false, text: `❓ ${label}: календарь не прочитан — тебя выкинуло из кабинета FundingPips. Зайди в Safari (Continue with Google), дочитаю в течение 10 минут.` };
  }
  if (fp.status === 'vpn') {
    return { final: false, text: `❓ ${label}: календарь не читал — ${fp.reason}. Выключи VPN, дочитаю в течение 10 минут.` };
  }
  if (fp.status === 'empty') {
    return { final: false, text: `❓ ${label}: календарь открылся, но событий в нём не нашёл — сверь сам.` };
  }
  return { final: false, text: `❓ ${label}: календарь не прочитан — ${fp.reason || fp.status}.` };
}

// Длительность речей для окна The Funded Way: «всё событие + 5 минут». Точной
// длительности в календаре нет — берём верхнюю границу из памятки пользователя.
const TFW_SPEECH = /Speaks|Speech|Press Conference|Testif|Testimony|Remarks|Hearing/i;
function tfwSpeechMinutes(title, currency) {
  if (/Testif|Testimony|Hearing/i.test(title)) return { min: 180, what: 'показания ~2–3 ч' };
  if (/Press Conference/i.test(title)) {
    const min = ['GBP', 'CHF'].includes(currency) ? 45 : 60;
    return { min, what: `пресс-конференция ~${min} мин` };
  }
  return { min: 60, what: 'речь ~30–60 мин' };
}

// Окно запрета The Funded Way для новости: ±5 минут, у речей — всё событие + 5 минут.
function tfwWindow(at, titles, currency) {
  const add = min => new Date(at.getTime() + min * 60000);
  const speechTitle = titles.find(t => TFW_SPEECH.test(t));
  if (!speechTitle) return { from: add(-5), to: add(5), speech: false };
  const sp = tfwSpeechMinutes(speechTitle, currency);
  return { from: add(-5), to: add(sp.min + 5), speech: true, what: sp.what };
}

function redNewsToday(events, impacts, currencies, now) {
  const today = minskDay(now);
  return events
    .filter(e => impacts.includes(e.impact) && (!currencies || currencies.includes(e.country)))
    .map(e => ({ at: new Date(e.date), country: e.country, title: e.title }))
    .filter(e => !isNaN(e.at) && minskDay(e.at) === today)
    .sort((a, b) => a.at - b.at);
}

// Новости дня, запрещённые правилами пропов, — общий список для утреннего сообщения и
// напоминаний за 30 минут: считаются в одном месте, чтобы не разошлись.
// ff — выгрузка Forex Factory (null — не открылся), fp — календарь FundingPips с Мака.
function collectNews(now, ff, fp) {
  const today = new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Minsk' }).format(now);
  const currencies = [...new Set(ASSETS.flatMap(a => ASSET_CURRENCIES[a] || []))];
  const fpFirm = FIRMS.find(f => f.ownCalendar === 'fundingpips');
  const tfwFirm = FIRMS.find(f => f.ownBlock === 'tfw');

  // Одна новость — одна строка: те же время и валюта у разных календарей сливаются
  // (названия у FundingPips и Forex Factory разные при одном и том же релизе).
  const events = new Map();
  const put = (time, currency, title, firm) => {
    const key = `${time}|${currency}`;
    if (!events.has(key)) events.set(key, { time, currency, titles: [], firms: [] });
    const e = events.get(key);
    if (title && !e.titles.includes(title)) e.titles.push(title);
    if (!e.firms.includes(firm)) e.firms.push(firm);
    return e;
  };

  // FundingPips — по своему календарю (метка Restricted). Не прочитан — запасной
  // вариант по красным Forex Factory, со значком ≈.
  let fpLine = null, fpRead = false, fpUnsure = false;
  if (fpFirm) {
    const name = fpFirm.accounts[0];
    const st = fpCalendarLine(fp, today, currencies, name);
    if (st.final) {
      fpRead = true;
      const { lockSeen, restricted, mine } = fpEventsToday(fp, currencies);
      for (const e of (lockSeen ? restricted : mine)) put(e.time, e.currency, e.title, name);
      fpUnsure = !lockSeen && mine.length > 0;
      fpLine = fpUnsure
        ? `❓ ${name}: календарь прочитан, но метку Restricted не распознал — в списке все его события по твоим валютам`
        : `✅ ${name}: календарь прочитан`;
    } else {
      fpLine = `${st.text} Пока по красным Forex Factory (≈).`;
    }
  }

  // The Funded Way — красные Forex Factory (его официальный календарь), с окном запрета.
  if (ff) {
    for (const n of redNewsToday(ff, ['High'], currencies, now)) {
      const time = minskTime(n.at);
      if (tfwFirm) {
        const e = put(time, n.country, n.title, tfwFirm.accounts[0]);
        e.at = n.at;
      }
      if (fpFirm && !fpRead) put(time, n.country, n.title, fpFirm.accounts[0] + '≈');
    }
  }

  return { list: [...events.values()].sort((a, b) => a.time.localeCompare(b.time)), fpLine, fpUnsure };
}

// Утреннее сообщение (с 26.11.2026 — по просьбе пользователя только то, что меняется
// день ото дня): новости, если они есть, — одной строкой каждая, актив первым; прочитан
// ли календарь FundingPips; изменения правил, если они есть. Правила фирм, которые
// одинаковы каждый день (CFT, напоминание про отложки TFW), он уже помнит.
// Молчания про сбои нет: не открылся календарь или не отработала проверка правил —
// об этом строка всегда, иначе пустое место читалось бы как «всё спокойно».
async function buildMorningDigest(now, canaryWarning) {
  const weekday = new Intl.DateTimeFormat('ru-RU', { timeZone: 'Europe/Minsk', weekday: 'long' }).format(now);
  const date = new Intl.DateTimeFormat('ru-RU', { timeZone: 'Europe/Minsk', day: '2-digit', month: '2-digit' }).format(now);
  const lines = [`🌅 ${weekday[0].toUpperCase() + weekday.slice(1)}, ${date}`, ''];

  let ff = null, ffError = null;
  try { ff = await fetchForexFactory(); } catch (e) { ffError = e.message; }

  const today = new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Minsk' }).format(now);
  const fpFirm = FIRMS.find(f => f.ownCalendar === 'fundingpips');
  const tfwFirm = FIRMS.find(f => f.ownBlock === 'tfw');
  let fp = null;
  if (fpFirm) {
    try { fp = await fetchFpCalendar(); } catch (e) { fp = { date: today, status: 'error', reason: `таблица не ответила (${e.message})` }; }
  }
  const nowHM = minskTime(now);

  digestFpKey = fp && fp.date === today ? fpKey(fp) : '';
  const { list, fpLine } = collectNews(now, ff, fp);
  const windows = [];
  if (list.length) {
    lines.push(`🔴 Новости, запрещённые правилами пропов:`);
    for (const e of list) {
      const assets = ASSETS.filter(a => (ASSET_CURRENCIES[a] || []).includes(e.currency));
      let tail = '', passed = e.time < nowHM;
      if (e.at && tfwFirm) {
        const w = tfwWindow(e.at, e.titles, e.currency);
        windows.push({ ...w, assets });
        tail = w.speech
          ? ` · TFW запрет ${minskTime(w.from)}–~${minskTime(w.to)} (${w.what} + 5 мин, следи за окончанием)`
          : ` · TFW окно ${minskTime(w.from)}–${minskTime(w.to)}`;
        passed = w.to < now;
      }
      const icon = tail.includes('запрет') ? '🎤 ' : '';
      lines.push(`${icon}${e.time} ⛔ ${assets.join(', ')} — ${e.currency} ${e.titles.slice(0, 2).join(' / ')} — ${e.firms.join(', ')}${tail}${passed ? ' (уже прошла)' : ''}`);
    }
    // пересекающиеся окна TFW — одним окном, активы объединяются (с запасом)
    const mergedW = [];
    for (const w of windows.sort((a, b) => a.from - b.from)) {
      const last = mergedW[mergedW.length - 1];
      if (last && w.from <= last.to) {
        if (w.to > last.to) last.to = w.to;
        last.assets = [...new Set([...last.assets, ...w.assets])];
        last.speech = last.speech || w.speech;
        last.n++;
      } else mergedW.push({ ...w, n: 1 });
    }
    for (const w of mergedW.filter(w => w.n > 1)) {
      lines.push(`TFW, окна пересекаются — одно окно ${minskTime(w.from)}–${w.speech ? '~' : ''}${minskTime(w.to)} ⛔ ${ASSETS.filter(a => w.assets.includes(a)).join(', ')}`);
    }
  } else if (ff) {
    lines.push('📰 Новостей нет');
  }
  if (!ff) lines.push(`❓ Forex Factory не открылся (${ffError}) — красные новости проверь сам`);
  if (fpLine) lines.push(fpLine);

  const market = await marketLines(now);
  if (market.length) lines.push('', '🏦 Праздники, часы рынка:', ...market);

  // Итог по правилам сервер пишет в таблицу в 08:30, по фирме отдельно. Нет
  // сегодняшнего итога — так и говорим: молчание означало бы «всё спокойно».
  let digest = null, digestError = null;
  try {
    const r = await sheetsPost({ action: 'getRulesDigest' });
    digest = (r && Array.isArray(r.data)) ? r.data : [];
  } catch (e) { digestError = e.message; }

  const icon = { changed: '⚠️', error: '❓', started: '🆕' };
  // «Без изменений» — только по фирмам, у которых сегодняшняя проверка правда прошла,
  // и с их списком: пользователь должен видеть, что правила прочитаны, а не что
  // проверка молча упала (просьба 26.11.2026).
  const ruleLines = [], checked = [];
  for (const firm of FIRMS) {
    if (!digest) { ruleLines.push(`❓ не смог проверить ни одну фирму — таблица не ответила (${digestError})`); break; }
    const d = digest.find(x => x.firm === firm.name);
    if (!d || d.date !== today) { ruleLines.push(`❓ ${firm.name}: не смог проверить — сегодня проверка не отработала`); continue; }
    if (d.status === 'none') { checked.push(firm.name); continue; }
    ruleLines.push(`${icon[d.status] || '❓'} ${firm.name}: ${d.text}`);
  }
  lines.push('', '📋 Правила:');
  if (checked.length) lines.push(`✅ без изменений — ${checked.join(', ')}`);
  lines.push(...ruleLines);

  if (canaryWarning) lines.push('', canaryWarning);
  return lines.join('\n');
}

// Утреннее сообщение не должно теряться, если бот перезапустился после 09:00:
// раньше перезапуск днём помечал день «сделанным», и сообщение в этот день не
// приходило вовсе. Теперь день отправки хранится на диске, и бот досылает пропущенное
// до 22:00 — позже это уже не утренняя сводка, а шум.
const DIGEST_SENT_FILE = process.env.DIGEST_SENT_FILE || `${__dirname}/digest-sent.txt`;
const DIGEST_LAST_HHMM = '22:00';

function digestSentOn() {
  try { return require('fs').readFileSync(DIGEST_SENT_FILE, 'utf8').trim(); } catch (e) { return ''; }
}
function markDigestSent(day) {
  try { require('fs').writeFileSync(DIGEST_SENT_FILE, day); } catch (e) { console.error('Не смог отметить отправку:', e.message); }
}

// Выходные пропускаем: рынок закрыт, новостей и входов нет.
function isWeekendInMinsk(d) {
  const wd = new Intl.DateTimeFormat('en-US', { timeZone: 'Europe/Minsk', weekday: 'short' }).format(d);
  return wd === 'Sat' || wd === 'Sun';
}

// Дёргается тем же таймером, что и проверка здоровья: отдельный будильник не нужен,
// достаточно раз в пять минут смотреть на часы и запоминать, за какой день уже сделано.
async function maybeRunCanary() {
  if (!WORKER_URL) return;
  const now = new Date();
  const day = minskDay(now);
  if (canaryDoneOn === day) return;
  if (digestSentOn() === day) { canaryDoneOn = day; return; }   // уже отправлено, в том числе до перезапуска

  const minutes = minutesIn(now, 'Europe/Minsk').minutes;
  const [hh, mm] = CANARY_HHMM.split(':').map(Number);
  const [lh, lm] = DIGEST_LAST_HHMM.split(':').map(Number);
  if (minutes < hh * 60 + mm || minutes > lh * 60 + lm) return;

  canaryDoneOn = day;                                           // ставим до запуска: один раз в сутки, чем бы ни кончилось
  if (isWeekendInMinsk(now)) return;

  const chatId = adminChatId();
  if (!chatId) return;

  const warning = await runCanary();
  let text;
  try {
    text = await buildMorningDigest(now, warning);
  } catch (error) {
    // Сборка упала — всё равно пишем, иначе пустое утро читалось бы как «новостей нет».
    console.error('Утреннее сообщение не собралось:', error.message);
    text = `🌅 Утренняя сводка не собралась: ${error.message}\n\n❓ Новости и правила сегодня проверь сам.` +
      (warning ? `\n\n${warning}` : '');
  }

  try {
    // Без разметки: в названиях новостей бывают «_» и «*», Markdown на них ломается.
    await bot.telegram.sendMessage(chatId, text, { disable_web_page_preview: true });
    markDigestSent(day);
    if (digestFpKey) markFpAnnounced(digestFpKey);
  } catch (error) {
    // Не отметили отправку — через пять минут бот попробует снова.
    console.error('Утреннее сообщение не ушло:', error.message);
    canaryDoneOn = null;
  }
}

// Недельную аналитику считает агент в облаке Claude: у него есть доступ к журналу
// через Apps Script, но нет ни токена бота, ни права ходить в телеграм. Сам скрипт
// таблицы наружу тоже не ходит — для этого нужна авторизация владельца через
// браузер. Поэтому облако кладёт отчёт в лист «Аналитика», а доставляет его сюда
// бот: он и так единственный, кто умеет писать пользователю.
// Раз в десять минут: отчёт приходит раз в неделю, чаще спрашивать таблицу незачем.
const REPORTS_INTERVAL = Number(process.env.REPORTS_INTERVAL_MS || 10 * 60 * 1000);
let reportsTimer = null;

// Телеграм режет сообщения длиннее 4096 символов. Рвём по абзацам, чтобы отчёт
// не разваливался посреди строки.
function splitMessage(text, limit = 3800) {
  const parts = [];
  let rest = String(text);
  while (rest.length > limit) {
    let cut = rest.lastIndexOf('\n\n', limit);
    if (cut < limit / 2) cut = rest.lastIndexOf('\n', limit);
    if (cut < limit / 2) cut = limit;
    parts.push(rest.slice(0, cut));
    rest = rest.slice(cut).replace(/^\n+/, '');
  }
  if (rest.trim()) parts.push(rest);
  return parts;
}

async function deliverReports() {
  const chatId = adminChatId();
  if (!chatId) return;

  let answer;
  try {
    answer = await sheetsPost({ action: 'pendingReports' });
  } catch (error) {
    return;                                    // таблица не ответила — попробуем через три минуты
  }
  const reports = (answer && answer.data && answer.data.reports) || [];

  for (const report of reports) {
    try {
      for (const part of splitMessage(report.text)) {
        await bot.telegram.sendMessage(chatId, part, { disable_web_page_preview: true });
        await sleep(300);
      }
      // Отмечаем только после успешной отправки: если бот упал на середине,
      // отчёт останется в очереди и придёт целиком на следующем круге.
      await sheetsPost({ action: 'markReportSent', row: report.row });
    } catch (error) {
      console.error('Отчёт не доставлен:', error.message);
      return;
    }
  }
}

// Календарь FundingPips часто приходит позже утренней сводки: Мак читает его, когда
// просыпается. Как только итог чтения за сегодня поменялся (прочитан, выкинуло из
// кабинета, включён VPN), бот дописывает отдельным сообщением — один раз на каждый итог.
const FP_ANNOUNCED_FILE = process.env.FP_ANNOUNCED_FILE || `${__dirname}/fp-announced.txt`;
let digestFpKey = '';

const fpKey = fp => `${fp.date}|${fp.status}|${fp.reason || ''}`;
function fpAnnounced() {
  try { return require('fs').readFileSync(FP_ANNOUNCED_FILE, 'utf8').trim(); } catch (e) { return ''; }
}
function markFpAnnounced(key) {
  try { require('fs').writeFileSync(FP_ANNOUNCED_FILE, key); } catch (e) { console.error('Не смог отметить календарь FundingPips:', e.message); }
}

async function announceFpCalendar() {
  const firm = FIRMS.find(f => f.ownCalendar === 'fundingpips');
  if (!firm) return;
  const now = new Date();
  if (isWeekendInMinsk(now)) return;
  if (digestSentOn() !== minskDay(now)) return;          // сводки ещё не было — всё войдёт в неё
  const [lh, lm] = DIGEST_LAST_HHMM.split(':').map(Number);
  if (minutesIn(now, 'Europe/Minsk').minutes > lh * 60 + lm) return;
  const chatId = adminChatId();
  if (!chatId) return;

  const fp = await fetchFpCalendar();
  const today = new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Minsk' }).format(now);
  if (!fp || fp.date !== today) return;
  const key = fpKey(fp);
  if (fpAnnounced() === key) return;

  const currencies = [...new Set(ASSETS.flatMap(a => ASSET_CURRENCIES[a] || []))];
  const st = fpCalendarLine(fp, today, currencies, firm.name);
  await bot.telegram.sendMessage(chatId, `📅 ${st.text}`, { disable_web_page_preview: true });
  markFpAnnounced(key);
}

// Копию Forex Factory обновляем заранее, раз в три часа: если в 09:00 он ответит
// отказом, у сводки уже будет свежая копия той же недели. Чаще нельзя — он сам
// ограничивает частоту запросов.
let ffTimer = null;
function startForexFactoryRefresh() {
  if (ffTimer) return;
  const refresh = () => fetchForexFactory().catch(e => console.error('Forex Factory (фоновое обновление):', e.message));
  refresh();
  ffTimer = setInterval(refresh, 3 * 3600 * 1000);
  ffTimer.unref();
}

// Напоминание за 30 минут до новости (просьба пользователя 16.12.2026): какие активы
// задевает и окно, в которое на пропах нельзя входить. Список тот же, что утром, но
// перечитывается в течение дня: календарь FundingPips Мак часто дочитывает позже.
//
// Окно у TFW и FundingPips одно: ±5 минут, у речей — всё событие + 5 минут (tfwWindow).
// У CFT и личного депозита окна нет — поэтому их в напоминании нет.
const REMIND_BEFORE_MIN = 30;
const REMIND_TICK = 60 * 1000;
const REMIND_REFRESH = 10 * 60 * 1000;                 // таблицу чаще не дёргаем
const REMIND_FF_MAX_AGE = 3.5 * 3600 * 1000;           // Forex Factory обновляет фоновый таймер
const REMIND_SENT_FILE = process.env.REMIND_SENT_FILE || `${__dirname}/news-reminded.json`;
let remindPlan = null;                                 // { day, at, list, noData }
let remindTimer = null, remindBusy = false;

// Отправленное — на диске: перезапуск бота не должен ни повторить, ни потерять.
function remindedToday(day) {
  try {
    const d = JSON.parse(require('fs').readFileSync(REMIND_SENT_FILE, 'utf8'));
    return d.day === day ? d.keys : [];
  } catch (e) { return []; }
}
function markReminded(day, keys) {
  try {
    require('fs').writeFileSync(REMIND_SENT_FILE, JSON.stringify({ day, keys: [...new Set([...remindedToday(day), ...keys])] }));
  } catch (e) { console.error('Не смог отметить напоминание:', e.message); }
}

// Для напоминаний хватает копии с диска — лишний запрос к Forex Factory грозит отказом 429.
async function forexFactoryForReminder() {
  try {
    const c = JSON.parse(require('fs').readFileSync(FF_CACHE_FILE, 'utf8'));
    if (Date.now() - c.at < REMIND_FF_MAX_AGE && Array.isArray(c.events)) return c.events;
  } catch (e) { /* копии нет — спросим сайт */ }
  return fetchForexFactory();
}

function newsForReminder(now, ff, fp) {
  const { list, fpUnsure } = collectNews(now, ff, fp);
  const today = new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Minsk' }).format(now);
  return list
    // Метку Restricted не распознали — в списке все события FundingPips подряд, даже
    // мелкие. Напоминать о каждом нельзя, оставляем только красные Forex Factory.
    .filter(e => !fpUnsure || e.at)
    // У событий из календаря FundingPips есть только минское время (Минск — всегда UTC+3).
    .map(e => ({ ...e, at: e.at || new Date(`${today}T${e.time}:00+03:00`) }))
    .filter(e => !isNaN(e.at));
}

// Новости одного времени — одним сообщением.
function reminderText(group, now) {
  const left = Math.max(1, Math.round((group[0].at - now) / 60000));
  const lines = [`⏰ Осторожно, новости в ${group[0].time} — через ${left} мин`, ''];
  for (const e of group) {
    const assets = ASSETS.filter(a => (ASSET_CURRENCIES[a] || []).includes(e.currency));
    const w = tfwWindow(e.at, e.titles, e.currency);
    const span = `${minskTime(w.from)}–${w.speech ? '~' : ''}${minskTime(w.to)}`;
    lines.push(
      `⛔ ${assets.join(', ')} — ${e.currency} ${e.titles.slice(0, 2).join(' / ')}`,
      `🚫 Не входить ${span}: ${e.firms.join(', ')}` + (w.speech ? ` (${w.what} + 5 мин, следи за окончанием)` : '')
    );
  }
  if (group.some(e => e.firms.some(f => f.endsWith('≈')))) {
    lines.push('', '≈ календарь FundingPips сегодня не прочитан, время по Forex Factory');
  }
  return lines.join('\n');
}

async function remindNews(now = new Date()) {
  if (remindBusy || isWeekendInMinsk(now)) return;
  const chatId = adminChatId();
  if (!chatId) return;
  remindBusy = true;
  try {
    const day = minskDay(now);
    if (!remindPlan || remindPlan.day !== day || now - remindPlan.at >= REMIND_REFRESH) {
      let ff = null, fp = null, fpFailed = false;
      try { ff = await forexFactoryForReminder(); } catch (e) { console.error('Напоминания, Forex Factory:', e.message); }
      try { fp = await fetchFpCalendar(); } catch (e) { fpFailed = true; console.error('Напоминания, календарь FundingPips:', e.message); }
      // Источник не ответил — держим прежний план на сегодня, а не теряем новости.
      const old = remindPlan && remindPlan.day === day && !remindPlan.noData ? remindPlan : null;
      if (ff && (!fpFailed || !old)) remindPlan = { day, at: now, list: newsForReminder(now, ff, fp) };
      else if (old) old.at = now;
      else {
        remindPlan = { day, at: now, noData: true, list: fp ? newsForReminder(now, null, fp) : [] };
        // Молчание читалось бы как «новостей нет» — говорим один раз за день.
        if (!remindedToday(day).includes('нет данных')) {
          await bot.telegram.sendMessage(chatId, '❓ Forex Factory не открылся — напоминания о новостях могут не прийти, проверь календарь сам');
          markReminded(day, ['нет данных']);
        }
      }
    }

    const sent = remindedToday(day);
    const key = e => `${e.time}|${e.currency}`;
    const due = remindPlan.list.filter(e =>
      e.at > now && e.at - now <= REMIND_BEFORE_MIN * 60000 && !sent.includes(key(e)));
    for (const time of [...new Set(due.map(e => e.time))]) {
      const group = due.filter(e => e.time === time);
      await bot.telegram.sendMessage(chatId, reminderText(group, now), { disable_web_page_preview: true });
      markReminded(day, group.map(key));
    }
  } finally { remindBusy = false; }
}

// Закрытие рынка в праздники и короткие дни (просьба пользователя 24.12.2026: остался в UK100
// на четыре дня). В утреннем сообщении — за несколько дней, отдельно — за два часа до закрытия,
// пока из сделки ещё можно выйти. Сами часы — в market-hours.js.
const { closures, zoned } = require('./market-hours');
const UK_HOLIDAYS_FILE = process.env.UK_HOLIDAYS_FILE || `${__dirname}/uk-holidays.json`;
const MARKET_SENT_FILE = process.env.MARKET_SENT_FILE || `${__dirname}/market-reminded.json`;
const MARKET_AHEAD_DAYS = 4;                           // в четверг видно и понедельник
const MARKET_BEFORE_MIN = 120;
const UK_FRESH = 24 * 3600 * 1000, UK_MAX_AGE = 60 * 24 * 3600 * 1000;
let marketBusy = false, ukTriedAt = 0;

// Праздники Британии с gov.uk. Список на годы вперёд, поэтому копия с диска годится надолго;
// обновляем раз в сутки, а при отказе сайта пробуем не чаще раза в час.
async function ukHolidays() {
  const fs = require('fs');
  let cached = null;
  try { cached = JSON.parse(fs.readFileSync(UK_HOLIDAYS_FILE, 'utf8')); } catch (e) { /* копии ещё нет */ }
  if (cached && Date.now() - cached.at < UK_FRESH) return cached.events;
  const usable = cached && Date.now() - cached.at < UK_MAX_AGE;
  if (usable && Date.now() - ukTriedAt < 3600 * 1000) return cached.events;
  ukTriedAt = Date.now();
  try {
    const r = await axios.get(process.env.UK_HOLIDAYS_URL || 'https://www.gov.uk/bank-holidays.json', { timeout: 20000 });
    const events = r.data && r.data['england-and-wales'] && r.data['england-and-wales'].events;
    if (!Array.isArray(events) || !events.length) throw new Error('gov.uk отдал не список');
    try { fs.writeFileSync(UK_HOLIDAYS_FILE, JSON.stringify({ at: Date.now(), events })); } catch (e) { /* копия — не главное */ }
    return events;
  } catch (error) {
    if (usable) return cached.events;
    throw error;
  }
}

// { list, failed } — закрытия по всем активам; failed — активы, по которым проверить не вышло
async function marketClosures(now) {
  let uk = null;
  try { uk = await ukHolidays(); } catch (e) { console.error('Праздники Британии:', e.message); }
  const list = [], failed = [];
  for (const asset of ASSETS) {
    try { list.push(...closures(asset, now, MARKET_AHEAD_DAYS, uk)); }
    catch (e) { console.error(`Часы рынка ${asset}:`, e.message); failed.push(asset); }
  }
  return { list: list.sort((a, b) => a.closeAt - b.closeAt), failed };
}

const minskDayTime = d => new Intl.DateTimeFormat('ru-RU', { timeZone: 'Europe/Minsk', weekday: 'short' }).format(d) + ' ' +
  new Intl.DateTimeFormat('ru-RU', { timeZone: 'Europe/Minsk', day: '2-digit', month: '2-digit' }).format(d) + ' в ' + minskTime(d);
const MARKET_NOTE = 'Время биржевое, у пропа может отличаться: сверь с расписанием в терминале.';
// 29.12.2026: биржа открывалась в 11:00, а график брокера — уже в 04:00, с гэпом 34 пункта за стоп.
// CFT потерял 4,5R вместо 1R, FundingPips слит.
const GAP_NOTE = 'Гэп проскакивает стоп: 29.12 на UK100 вместо −1R вышло −4,5R. Брокер может открыть UK100 раньше биржи, ночью.';

async function marketLines(now) {
  const { list, failed } = await marketClosures(now);
  const lines = list.map(c => {
    const why = c.reasons.join(', ');
    if (c.closeAt <= now) return `⛔ ${c.asset} закрыт до ${minskDayTime(c.reopenAt)} (${why})`;
    const today = minskDay(c.closeAt) === minskDay(now);
    return `${today ? '⚠️' : '🗓'} ${c.asset}: ${today ? `сегодня закроется в ${minskTime(c.closeAt)}` : `закроется ${minskDayTime(c.closeAt)}`}` +
      `${c.early ? ', раньше обычного' : ''}, откроется ${minskDayTime(c.reopenAt)} (${why})`;
  });
  if (lines.length) lines.push(MARKET_NOTE);
  if (list.some(c => c.closeAt > now)) lines.push('❗ ' + GAP_NOTE);
  if (failed.length) lines.push(`❓ ${failed.join(', ')}: не смог проверить праздники, посмотри расписание в терминале`);
  return lines;
}

function marketReminderText(c, now, openProps) {
  const left = Math.max(1, Math.round((c.closeAt - now) / 60000));
  const span = left >= 60 ? `${Math.floor(left / 60)} ч${left % 60 ? ` ${left % 60} мин` : ''}` : `${left} мин`;
  const lines = [
    `⏰ ${c.asset} закроется в ${minskTime(c.closeAt)}, через ${span}`, '',
    `Причина: ${c.reasons.join(', ')}. Откроется ${minskDayTime(c.reopenAt)}.`,
    'Пока рынок закрыт, выйти из сделки нельзя. ' + GAP_NOTE
  ];
  if (openProps === null) lines.push('', '❓ Открытые сделки проверить не смог, посмотри сам.');
  else if (openProps.length) lines.push('', `❗ У тебя открыт ${c.asset}: ${openProps.join(', ')}. Закрой до закрытия рынка: гэп может слить счёт.`);
  lines.push('', MARKET_NOTE);
  return lines.join('\n');
}

async function remindMarket(now = new Date()) {
  if (marketBusy) return;
  const chatId = adminChatId();
  if (!chatId) return;
  marketBusy = true;
  try {
    const { list } = await marketClosures(now);         // о сбое скажет утренняя сводка
    const fs = require('fs');
    let sent = [];
    try { sent = JSON.parse(fs.readFileSync(MARKET_SENT_FILE, 'utf8')); } catch (e) { /* ещё не слали */ }
    for (const c of list) {
      const key = `${c.asset}|${c.closeAt.toISOString()}`;
      if (c.closeAt <= now || c.closeAt - now > MARKET_BEFORE_MIN * 60000 || sent.includes(key)) continue;
      let openProps = null;
      try {
        const data = await getOpenTrades();
        openProps = [...new Set(data.allTrades.filter(t => t.pair === c.asset).flatMap(t => t.openProps.map(p => p.name)))];
      } catch (e) { console.error('Открытые сделки для напоминания:', e.message); }
      await bot.telegram.sendMessage(chatId, marketReminderText(c, now, openProps));
      sent = [...sent, key].slice(-20);
      fs.writeFileSync(MARKET_SENT_FILE, JSON.stringify(sent));
    }
  } finally { marketBusy = false; }
}

// Сторож внеплановых событий (vps/news-analyst.js) работает под своим пользователем и кладёт готовые
// сообщения файлами; отправляет их бот. Старше двух часов не шлём: новость уже отыграна.
const NEWS_OUTBOX = process.env.NEWS_OUTBOX || '/var/lib/news-analyst';
const NEWS_SENT_FILE = process.env.NEWS_SENT_FILE || `${__dirname}/news-sent.json`;
const NEWS_MAX_AGE = 2 * 3600 * 1000;
let newsBusy = false;

async function deliverNews(now = new Date()) {
  const chatId = adminChatId();
  if (newsBusy || !chatId) return;
  const fs = require('fs');
  let files;
  try { files = fs.readdirSync(NEWS_OUTBOX).filter(f => /^\d[\w-]*\.json$/.test(f)).sort(); } catch (e) { return; }   // сторож не установлен
  newsBusy = true;
  try {
    let sent = [];
    try { sent = JSON.parse(fs.readFileSync(NEWS_SENT_FILE, 'utf8')); } catch (e) { /* ещё не слали */ }
    for (const f of files.filter(f => !sent.includes(f))) {
      let m = null;
      try { m = JSON.parse(fs.readFileSync(`${NEWS_OUTBOX}/${f}`, 'utf8')); } catch (e) { console.error('Новости, файл не прочитан:', f, e.message); }
      if (m && m.text && now - new Date(m.at) < NEWS_MAX_AGE) {
        for (const part of splitMessage(m.text)) await bot.telegram.sendMessage(chatId, part, { disable_web_page_preview: true });
      }
      sent = [...sent, f].slice(-300);
      fs.writeFileSync(NEWS_SENT_FILE, JSON.stringify(sent));
    }
  } finally { newsBusy = false; }
}

// Отчёты из терминалов (просьба пользователя 24.12.2026): утром до 9 просим файл за прошлый
// торговый день. К счетам никто не подключается — пользователь сам сохраняет отчёт и кидает его
// сюда. Пока только складываем файлы: разбор пишется по настоящим образцам, а не по догадке.
const REPORT_HHMM = process.env.REPORT_HHMM || '08:30';
const REPORT_LAST_HHMM = '12:00';                      // бот лежал утром — досылаем до полудня
const REPORT_SENT_FILE = process.env.REPORT_SENT_FILE || `${__dirname}/report-reminded.txt`;
const REPORT_DIR = process.env.REPORT_DIR || `${__dirname}/reports`;
const REPORT_ACCOUNTS = ['FundingPips 2', 'CFT', 'TFW', 'ЛД'];
const REPORT_MAX_BYTES = 10 * 1024 * 1024;
let reportBusy = false;

function reportReminderText(now) {
  const day = new Date(now.getTime() - 86400000);
  const date = new Intl.DateTimeFormat('ru-RU', { timeZone: 'Europe/Minsk', day: '2-digit', month: '2-digit' }).format(day);
  return `📎 Скинь скрины сделок за вчера, ${date}: ${REPORT_ACCOUNTS.join(', ')}.\n\n` +
    'В терминале: История → Сделки. Скрины отправь Claude в чат и подпиши счёт: он сверит их с журналом и спросит про пропущенное. ' +
    'На каком счёте не торговал — пропусти.\n\nФайл отчёта с компьютера можно прислать прямо сюда.';
}

async function remindReport(now = new Date()) {
  // Просим за вчера, поэтому со вторника по субботу: за пятницу — в субботу, в вс и пн молчим.
  const weekday = new Intl.DateTimeFormat('en-US', { timeZone: 'Europe/Minsk', weekday: 'short' }).format(now);
  if (reportBusy || weekday === 'Sun' || weekday === 'Mon') return;
  const at = s => { const [h, m] = s.split(':').map(Number); return h * 60 + m; };
  const minutes = minutesIn(now, 'Europe/Minsk').minutes;
  if (minutes < at(REPORT_HHMM) || minutes > at(REPORT_LAST_HHMM)) return;
  const fs = require('fs'), day = minskDay(now);
  try { if (fs.readFileSync(REPORT_SENT_FILE, 'utf8').trim() === day) return; } catch (e) { /* ещё не слали */ }
  const chatId = adminChatId();
  if (!chatId) return;
  reportBusy = true;
  try {
    await bot.telegram.sendMessage(chatId, reportReminderText(now));
    fs.writeFileSync(REPORT_SENT_FILE, day);
  } finally { reportBusy = false; }
}

// Проверка ранних выходов (просьба пользователя 28.12.2026). Утром берём закрытые сделки прошлых
// дней, где он вышел не по стопу и не по тейку, и смотрим по свечам с его же графика, чем бы
// кончилось, если держать. Итог — в колонки «Если бы держал…» и сообщением.
const { exitedEarly, whatIf, describe, dayEnd, unix } = require('./whatif');
const EXITS_FROM = '08:35', EXITS_LAST = '12:00';
const EXITS_RETRY = 20 * 60 * 1000;
const EXITS_SENT_FILE = process.env.EXITS_SENT_FILE || `${__dirname}/exits-checked.txt`;
let exitsBusy = false, exitsTriedAt = 0;

// Считает непроверенные сделки, пишет в журнал и возвращает [{ trade, w }]. waiting — чего не хватило.
async function computeExits(now = new Date(), limit = 12) {
  const res = await sheetsPost({ action: 'weekly', days: 3650 });
  if (!res || !res.success) throw new Error('таблица не отдала сделки');
  if (res.data.trades.length && !('whatIf' in res.data.trades[0])) throw new Error('скрипт таблицы старой версии');
  const todo = res.data.trades.filter(t => !t.whatIf && exitedEarly(t) && dayEnd(t) <= now / 1000).slice(0, limit);
  const waiting = [], groups = {};
  for (const t of todo) {
    const symbol = await symbolFromLink(t.shots.m5);
    if (!symbol) { waiting.push(`${t.pair}: не открылся скрин входа`); continue; }
    // Минутные свечи у графика есть примерно за две недели, пятиминутные — за два месяца.
    const resolution = now / 1000 - unix(t.openedAt) < 8 * 86400 ? '1' : '5';
    const g = groups[symbol + resolution] = groups[symbol + resolution] || { symbol, resolution, from: Infinity, trades: [] };
    g.from = Math.min(g.from, unix(t.openedAt) - 4 * 3600);
    g.trades.push(t);
  }
  const done = [];
  for (const g of Object.values(groups)) {
    const r = await axios.post(`${WORKER_URL}/bars`, { requests: [{ symbol: g.symbol, resolution: g.resolution, from: g.from }] }, { timeout: 180000, maxContentLength: 50e6 });
    const { bars, first } = r.data.series[0];
    for (const t of g.trades) {
      // Нет начала или конца дня — не гадаем, повторим в следующий раз.
      if (!bars.length || first > unix(t.openedAt) || bars[bars.length - 1][0] < dayEnd(t) - 4 * 3600) {
        waiting.push(`${t.pair} ${t.openedAt.slice(0, 10)}: свечей за весь день ещё нет`);
        continue;
      }
      done.push({ trade: t, w: whatIf(t, bars) });
    }
  }
  if (done.length) {
    const saved = await sheetsPost({ action: 'setWhatIf', items: done.map(({ trade, w }) => ({ row: trade.row, openedAt: trade.openedAt, outcome: w.outcome, r: w.r, at: w.at, best: w.best })) });
    if (!saved || !saved.success) throw new Error('таблица не записала проверку');
    if (saved.data.skipped.length) console.error('Проверка выходов, строки не совпали:', saved.data.skipped.join(', '));
  }
  return { done, waiting };
}

function exitsText(done) {
  const parts = done.map(({ trade, w }) => describe(trade, w)), known = parts.filter(p => p.diff !== null);
  const diff = known.reduce((s, p) => s + p.diff, 0), n = x => Math.abs(x).toFixed(2).replace('.', ',');
  return '🔎 Ранние выходы: что было бы, если держать\n\n' + parts.map(p => p.text).join('\n\n') +
    (known.length > 1 ? `\n\nВсего: ${diff > 0 ? 'упустил' : 'сберёг'} ${n(diff)}R.` : '');
}

async function checkExits(now = new Date()) {
  const at = s => { const [h, m] = s.split(':').map(Number); return h * 60 + m; };
  const minutes = minutesIn(now, 'Europe/Minsk').minutes, chatId = adminChatId();
  if (!WORKER_URL || !chatId || exitsBusy || minutes < at(EXITS_FROM) || minutes > at(EXITS_LAST) || now - exitsTriedAt < EXITS_RETRY) return;
  const fs = require('fs'), day = minskDay(now);
  try { if (fs.readFileSync(EXITS_SENT_FILE, 'utf8').trim() === day) return; } catch (e) { /* ещё не проверяли */ }
  exitsBusy = true;
  exitsTriedAt = +now;
  try {
    const { done, waiting } = await computeExits(now);
    if (waiting.length) console.log('Проверка выходов, отложено:', waiting.join('; '));
    fs.writeFileSync(EXITS_SENT_FILE, day);            // записано в журнал — второй раз за день не считаем
    if (done.length) for (const part of splitMessage(exitsText(done))) await bot.telegram.sendMessage(chatId, part);
  } catch (e) {
    if (minutes + EXITS_RETRY / 60000 > at(EXITS_LAST)) {
      fs.writeFileSync(EXITS_SENT_FILE, day);
      await bot.telegram.sendMessage(chatId, '⚠️ Не смог проверить вчерашние ранние выходы, повторю завтра утром.');
    }
    throw e;
  } finally { exitsBusy = false; }
}

// «Цена слова этого дня» (просьба пользователя 29.12.2026): по будням после утренней сводки бот
// спрашивает план на день; сдержал ли слово, видно по ответам «Зашёл по ТС?» (31.12.2026, раньше
// спрашивал в 22:00). Записи лежат на диске и уходят на лист
// «Слово дня»; не ушло — повторяем, чтобы сбой таблицы не съел запись. Диалог сделки это не трогает.
const WORD_FILE = process.env.WORD_FILE || `${__dirname}/words.json`;
const WORD_FROM = '09:00', WORD_LAST = '13:00', WORD_PAUSE = 2 * 60 * 1000;   // пауза после сводки
const WORD_NO_DIGEST = '09:20';                        // сводка не ушла — план всё равно спрашиваем
const WORD_CLOSE = '22:00';                            // позже плана на сегодня уже не спрашиваем
// Вопросы — его, список от 31.12.2026. Ответы привязаны к номерам, поэтому вопросы сохраняются вместе
// с днём (поле q): список можно менять и переставлять, прошлые ответы не съедут.
const WORD_QUESTIONS = [
  'Какие активы сегодня в работе?',
  'Реверс торгуем сегодня?',
  'Максимум входов?',
  'Отметил заранее на 1-4-часовой зоне, по какой модели будешь входить и на каком ТФ на LTF?',
  'Перезаход после стопа, если да в какой ситуации и с каким confirm?',
  'Когда будешь использовать таймер 3 min?',
  'Как будешь заходить в позицию на LTF? (только заранее нарисовав, где будет цена. И если акк в минусе, вход от 5 min)',
  'Какой результат сегодня будет для меня успешным днем в трейдинге?',
];
const WORD_GAPS = [3];                                  // после этих вопросов пустая строка
// HTML: вопросы жирным, отправлять с parse_mode
const WORD_QUESTION = 'Дай слово на сегодня:\n\n' + WORD_QUESTIONS.map((q, i) => `<b>${i + 1}. ${q}</b>${WORD_GAPS.includes(i + 1) ? '\n' : ''}`).join('\n') +
  '\n\nОтветь одним сообщением, каждый ответ с новой строки, по порядку. Номера не нужны. Пропускаешь вопрос: поставь «-».\n\nСделка не по ТС сбрасывает уровень на 0.';
// Ошибки прошлой недели — перед напоминанием: оно, по его просьбе, самое последнее
const wordAsk = now => `${WORD_QUESTION}\n\n${mistakesBlock(now)}\n\n<b>ВАЖНО: Перечитай Последствия нарушения моего ТС</b>`;

// Разбор плана. Обычно он пишет без номеров: одна строка — один ответ, по порядку вопросов
// (30.12.2026). Номера «1) …», «2. …» тоже понимаем, тогда строка без номера продолжает ответ выше.
// Дописанное позже («[14:05] …») без номера идёт к следующему вопросу без ответа. Лишнее — в rest.
function splitWord(text, questions = WORD_QUESTIONS) {
  const n = questions.length, answers = questions.map(() => []), rest = [];
  const strict = l => { const m = l.match(/^\s*(\d)\s*(?:\)|[.:](?!\d)|[-–—](?=\s))\s*(.*)$/); return m && +m[1] >= 1 && +m[1] <= n ? [+m[1], m[2]] : null; };
  text.split(/\n(?=\[\d\d:\d\d\] )/).forEach((part, k) => {
    const stamp = k ? (part.match(/^\[\d\d:\d\d\] /) || [''])[0] : '';
    const full = l => l.trim();
    let lines = part.slice(stamp.length).split('\n').filter(full), pick = strict;
    let numbered = lines.length > 0 && (Boolean(strict(lines[0])) || lines.filter(strict).length > 1);
    if (lines.filter(strict).length < 2) {
      let next = 1;                                     // «1) … 2) …» в одну строку
      const inline = lines.join('\n').replace(/(^|\s)(\d)\)\s*/g, (m, a, d) => +d === next && next <= n ? (next++, `\n${d}) `) : m);
      if (next > 2) { lines = inline.split('\n').filter(full); numbered = true; }
    }
    if (!numbered && lines.length > 1 && lines.every((l, i) => new RegExp(`^\\s*${i + 1}\\s+\\S`).test(l))) {
      numbered = true;                                  // «1 золото», «2 нет»: номера у всех строк подряд
      pick = l => { const m = l.match(/^\s*(\d+)\s+(.*)$/); return +m[1] <= n ? [+m[1], m[2]] : null; };
    }
    let cur = null, at = answers.reduce((last, a, i) => a.length ? i + 1 : last, 0), first = true;
    for (const l of lines) {
      const hit = numbered ? pick(l) : at < n ? [++at, l] : null;
      if (hit) { cur = answers[hit[0] - 1]; cur.push(stamp + hit[1].trim()); }
      else if (numbered && cur) cur.push(l);
      else { rest.push((first ? stamp : '') + l); first = false; }
    }
  });
  const tidy = a => a.join('\n').trim();
  return { answers: answers.map(tidy), rest: tidy(rest) };
}
// План для показа (HTML): вопрос жирным, под ним ответ. Режем до разметки, чтобы не порвать теги.
function wordHtml(text, questions = WORD_QUESTIONS) {
  const esc = t => t.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  const cut = text.length > 3000 ? text.slice(0, 3000) + '…' : text;
  const { answers, rest } = splitWord(cut, questions);
  return questions.map((q, i) => `<b>${i + 1}. ${esc(q)}</b>\n${esc(answers[i]) || '— нет ответа'}`).join('\n\n') +
    (rest ? `\n\n<b>Дополнительно</b>\n${esc(rest)}` : '');
}
const WORD_TITLE = '🤝 Цена слова этого дня';
const wordDay = d => new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Minsk' }).format(d);   // 2026-12-29
let wordBusy = false, wordSyncAt = 0;

function loadWords() {
  try { return JSON.parse(require('fs').readFileSync(WORD_FILE, 'utf8')); } catch (e) { return {}; }
}
function saveWord(day, patch) {
  const fs = require('fs'), all = loadWords();
  all[day] = Object.assign({}, all[day], patch);
  fs.writeFileSync(`${WORD_FILE}.tmp`, JSON.stringify(all));   // дни не удаляем: по ним считается уровень
  fs.renameSync(`${WORD_FILE}.tmp`, WORD_FILE);
  return all[day];
}
// Уровень как в игре: сдержал слово +1, нарушил — сразу 0 (31.12.2026, раньше −3). День без плана или без
// ответа ничего не меняет. Считается заново по всем дням, поэтому исправленный ответ его не портит.
// Та же функция есть в кабинете (dash/web/app.js), менять вместе.
function wordLevel(words) {
  return Object.keys(words).sort().reduce((n, d) => words[d].kept === 'да' ? n + 1 : words[d].kept === 'нет' ? 0 : n, 0);
}
const levelLine = () => `🎮 Твой уровень: ${wordLevel(loadWords())}`;

const wordStamp = d => `${wordDay(d)} ${minskTime(d)}`;

async function syncWords() {
  for (const [day, w] of Object.entries(loadWords())) {
    if (!w.dirty) continue;
    const res = await sheetsPost({ action: 'setWord', day, text: w.text, at: w.at, kept: w.kept || '', keptAt: w.keptAt || '' });
    if (!res.success) throw new Error(res.message || 'таблица не ответила');
    // Пока запрос шёл, запись могли дополнить: тогда она уйдёт ещё раз
    if (loadWords()[day].dirty === w.dirty) saveWord(day, { dirty: 0 });
  }
}
function wordSyncSoon() {
  wordSyncAt = Date.now();
  syncWords().catch(e => console.error('Слово дня, таблица:', e.message));
}

// Слово дня по сделкам этого дня (день входа): есть хоть одна не по ТС — нарушил; все по ТС и утром был
// план — сдержал. Без сделок день ничего не меняет. Ответ, данный вечером по-старому, остаётся (said).
function judgeWord(day) {
  const w = loadWords()[day] || {}, said = w.ts ? w.said || '' : w.kept || '';
  const all = [said, ...Object.values(w.ts || {})];
  const kept = all.includes('нет') ? 'нет' : all.includes('да') && w.text ? 'да' : '';
  if (kept === (w.kept || '')) return;
  saveWord(day, { kept, keptAt: kept ? wordStamp(new Date()) : '', dirty: Date.now() });
  wordSyncSoon();
}
// opened — время входа «20261231160808»: ключ сделки, поэтому повторный ответ заменяет прежний
function wordByTrade(opened, value) {
  const day = opened.replace(/^(\d{4})(\d\d)(\d\d).*$/, '$1-$2-$3'), w = loadWords()[day] || {};
  const before = wordLevel(loadWords());
  saveWord(day, { said: w.ts ? w.said || '' : w.kept || '', ts: Object.assign({}, w.ts, { [opened]: value }) });
  judgeWord(day);
  return [before, wordLevel(loadWords())];
}

// Праздник: до 22:00 не торгуется ни один его актив, спрашивать план не о чем (просьба пользователя
// 31.12.2026). Возвращает ближайшее открытие или null. Не смогли проверить — считаем день рабочим.
async function marketsShut(now) {
  const { list, failed } = await marketClosures(now);
  if (failed.length) return null;
  const until = zoned(wordDay(now), WORD_CLOSE, 'Europe/Minsk');
  const shut = ASSETS.map(a => list.find(c => c.asset === a && c.closeAt <= now && c.reopenAt >= until));
  return shut.length && shut.every(Boolean) ? new Date(Math.min(...shut.map(c => c.reopenAt.getTime()))) : null;
}

async function wordTick(now = new Date()) {
  const chatId = adminChatId();
  if (wordBusy || !chatId) return;
  wordBusy = true;
  try {
    if (Date.now() - wordSyncAt > 10 * 60 * 1000 && Object.values(loadWords()).some(w => w.dirty)) wordSyncSoon();
    if (isWeekendInMinsk(now)) return;
    const at = s => { const [h, m] = s.split(':').map(Number); return h * 60 + m; };
    const minutes = minutesIn(now, 'Europe/Minsk').minutes, day = wordDay(now), w = loadWords()[day] || {};
    if (!w.asked && !w.text && minutes >= at(WORD_FROM) && minutes <= at(WORD_LAST)) {
      let ready = minutes >= at(WORD_NO_DIGEST);
      if (digestSentOn() === minskDay(now)) ready = now - require('fs').statSync(DIGEST_SENT_FILE).mtimeMs >= WORD_PAUSE;
      if (!ready || await marketsShut(now)) return;
      const m = await bot.telegram.sendMessage(chatId, `${WORD_TITLE}\n${levelLine()}\n\n${wordAsk(now)}`, { parse_mode: 'HTML', reply_markup: entryKeyboard() });
      saveWord(day, { asked: m.message_id, q: WORD_QUESTIONS });
      saveMistakes({ ask: null });                     // дальше ждём план, а не ошибки
    }
  } finally { wordBusy = false; }
}

// Текст — это план, если им ответили на вопрос бота или вопрос висит, а сделка сейчас не заполняется.
// Дописать план можно ответом на вопрос или на подтверждение; прежний текст не стирается: слово дано.
async function takeWord(ctx, text, idle, now = new Date()) {
  if (ctx.chat.id !== adminChatId()) return false;
  const day = wordDay(now), w = loadWords()[day];
  if (!w || !w.asked) return false;
  const replied = ctx.message.reply_to_message && [w.asked, w.saved].includes(ctx.message.reply_to_message.message_id);
  if (!replied && (w.text || !idle)) return false;
  const more = Boolean(w.text);
  saveWord(day, { text: more ? `${w.text}\n[${minskTime(now)}] ${text.trim()}` : text.trim(), at: w.at || wordStamp(now), dirty: Date.now() });
  // Ответы раскладываются по порядку строк: сразу видно, если какая-то строка потерялась
  const saved = loadWords()[day], empty = splitWord(saved.text, saved.q).answers.map((a, i) => a ? 0 : i + 1).filter(Boolean);
  const m = await ctx.reply((more ? '✅ Дописал в план.' : '✅ Слово дано. Сделка не по ТС сбросит уровень на 0.') +
    (empty.length ? `\n\nБез ответа: ${empty.join(', ')}.` : '') + '\n\nНужно дописать: ответь на это сообщение.',
    { reply_markup: entryKeyboard() });
  saveWord(day, { saved: m.message_id });
  judgeWord(day);
  wordSyncSoon();
  return true;
}

// Кнопка «Цена слова»: уровень и план на сегодня, чтобы сверяться в течение дня. Плана ещё нет —
// его можно дать отсюда же, до 22:00.
async function showWord(ctx, now = new Date()) {
  if (ctx.chat.id !== adminChatId()) return;
  const day = wordDay(now), w = loadWords()[day] || {}, head = `${WORD_TITLE}\n${levelLine()}`;
  if (w.text) {
    const state = w.kept === 'да' ? '\n\n✅ Пока все сделки по ТС, слово держишь.' : w.kept === 'нет' ? '\n\n❌ Была сделка не по ТС, слово не сдержал.' : '';
    await ctx.reply(`${head}\n\nТвой план на сегодня:\n\n${wordHtml(w.text, w.q)}${state}`, { parse_mode: 'HTML', reply_markup: entryKeyboard() });
    return;
  }
  const [h, m] = WORD_CLOSE.split(':').map(Number);
  if (isWeekendInMinsk(now) || minutesIn(now, 'Europe/Minsk').minutes >= h * 60 + m) {
    await ctx.reply(`${head}\n\nНа сегодня плана нет.`, { reply_markup: entryKeyboard() });
    return;
  }
  const opens = await marketsShut(now);
  if (opens) {
    await ctx.reply(`${head}\n\nРынок сегодня закрыт, план не нужен. Откроется ${minskDayTime(opens)}.`, { reply_markup: entryKeyboard() });
    return;
  }
  const sent = await ctx.reply(`${head}\n\nСегодня слово ещё не дано. ${wordAsk(now)}`, { parse_mode: 'HTML', reply_markup: entryKeyboard() });
  saveWord(day, { asked: sent.message_id, q: WORD_QUESTIONS });
  saveMistakes({ ask: null });
}
bot.command('slovo', async (ctx) => { await showWord(ctx); });

// «Ошибки недели» (просьба пользователя 31.12.2026): в субботу он разбирает ошибки и пишет выводы, а на
// следующей неделе они приходят внизу утренней «Цены слова». Ключ — понедельник недели, о которой запись.
const MISTAKES_FILE = process.env.MISTAKES_FILE || `${__dirname}/mistakes.json`;
const MISTAKES_FROM = '10:00', MISTAKES_LAST = '20:00';       // в 09:00 приходит разбор журнала с цифрами
const MISTAKES_ASK_TTL = 36 * 3600 * 1000;                    // столько ждём текст без ответа на сообщение
const MISTAKES_MAX = 2500;                                    // чтобы утреннее сообщение влезло в Телеграм
let mistakesBusy = false, mistakesSyncAt = 0;

// { weeks: { 'ГГГГ-ММ-ДД': { text, at, dirty } }, ask: { id, week, at, fresh }, saved: { id, week }, reminded }
function loadMistakes() {
  try { return Object.assign({ weeks: {} }, JSON.parse(require('fs').readFileSync(MISTAKES_FILE, 'utf8'))); } catch (e) { return { weeks: {} }; }
}
function saveMistakes(patch) {
  const fs = require('fs'), all = Object.assign(loadMistakes(), patch);
  fs.writeFileSync(`${MISTAKES_FILE}.tmp`, JSON.stringify(all));
  fs.renameSync(`${MISTAKES_FILE}.tmp`, MISTAKES_FILE);
}
const shiftDay = (day, n) => new Date(Date.parse(`${day}T00:00:00Z`) + n * 86400000).toISOString().slice(0, 10);
const weekOf = now => { const day = wordDay(now); return shiftDay(day, -(new Date(`${day}T00:00:00Z`).getUTCDay() + 6) % 7); };
const weekName = week => [week, shiftDay(week, 6)].map(d => `${d.slice(8)}.${d.slice(5, 7)}`).join('–');
const escHtml = t => String(t).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

// Одна строка = одна мысль, между мыслями пустая строка (просьба 31.12.2026)
const mistakesHtml = text => escHtml(text.split('\n').map(l => l.trim()).filter(Boolean).join('\n\n'));

// Блок для утра: прошлая неделя, а если её не разобрал — последняя запись с датами, чтобы не путать.
function mistakesBlock(now) {
  const { weeks } = loadMistakes(), prev = shiftDay(weekOf(now), -7);
  const week = Object.keys(weeks).filter(w => w <= prev && weeks[w].text).sort().pop();
  if (!week) return `<b>📉 Ошибки прошлой недели</b>\nНе записаны. Кнопка «${MISTAKES_BUTTON}» внизу.`;
  return `<b>📉 ${week === prev ? 'Ошибки прошлой недели' : `Ошибки недели ${weekName(week)} (за прошлую не записаны)`}</b>\n${mistakesHtml(weeks[week].text)}`;
}

async function syncMistakes() {
  mistakesSyncAt = Date.now();
  for (const [week, w] of Object.entries(loadMistakes().weeks)) {
    if (!w.dirty) continue;
    const res = await sheetsPost({ action: 'setMistakes', week, text: w.text, at: w.at });
    if (!res.success) throw new Error(res.message || 'таблица не ответила');
    const { weeks } = loadMistakes();
    if (weeks[week].dirty === w.dirty) { weeks[week].dirty = 0; saveMistakes({ weeks }); }
  }
}

const MISTAKES_ASK = 'Напиши одним сообщением:\n1. Какие ошибки были на этой неделе?\n2. Какие выводы на следующую?';
function mistakesKeyboard(week, has) {
  return { inline_keyboard: [has
    ? [{ text: '✏️ Дописать', callback_data: `mist_a_${week}` }, { text: '🔄 Написать заново', callback_data: `mist_n_${week}` }]
    : [{ text: '✏️ Записать', callback_data: `mist_a_${week}` }]] };
}
async function showMistakes(ctx, now = new Date()) {
  if (ctx.chat.id !== adminChatId()) return;
  const { weeks } = loadMistakes(), week = weekOf(now), prev = shiftDay(week, -7);
  const part = (title, w) => `<b>${title} (${weekName(w)})</b>\n${weeks[w] ? mistakesHtml(weeks[w].text) : 'Пока не записаны.'}`;
  await ctx.reply(`📉 Ошибки недели\n\n${part('Эта неделя', week)}${weeks[prev] && (weeks[prev].text + (weeks[week] ? weeks[week].text : '')).length < 3500 ? '\n\n' + part('Прошлая', prev) : ''}`,
    { parse_mode: 'HTML', reply_markup: mistakesKeyboard(week, Boolean(weeks[week])) });
}
bot.command('oshibki', async (ctx) => { await showMistakes(ctx); });

bot.action(/^mist_([an])_(\d{4}-\d\d-\d\d)$/, async (ctx) => {
  await ctx.answerCbQuery().catch(() => {});
  if (ctx.chat.id !== adminChatId()) return;
  const week = ctx.match[2], has = loadMistakes().weeks[week], fresh = ctx.match[1] === 'n' && Boolean(has);
  const m = await ctx.reply(`📉 Неделя ${weekName(week)}\n\n${MISTAKES_ASK}` +
    (fresh ? '\n\nНовый текст заменит прежний.' : has ? '\n\nДопишу к тому, что уже есть.' : ''));
  saveMistakes({ ask: { id: m.message_id, week, at: Date.now(), fresh } });
});

// Текст принимаем ответом на сообщение бота или просто следующим сообщением, если сделка не заполняется.
async function takeMistakes(ctx, text, idle, now = new Date()) {
  if (ctx.chat.id !== adminChatId()) return false;
  const all = loadMistakes(), reply = ctx.message.reply_to_message && ctx.message.reply_to_message.message_id;
  const waiting = all.ask && now - all.ask.at < MISTAKES_ASK_TTL ? all.ask : null;
  const to = reply ? [all.ask, all.saved].find(x => x && x.id === reply) : idle ? waiting : null;
  if (!to || !text.trim()) return false;
  const old = all.weeks[to.week], add = old && !to.fresh;
  const next = add ? `${old.text}\n${text.trim()}` : text.trim();
  if (next.length > MISTAKES_MAX) {
    await ctx.reply(`❌ Слишком длинно: ${next.length} знаков, влезает ${MISTAKES_MAX}. Сократи и пришли ещё раз.`);
    return true;
  }
  all.weeks[to.week] = { text: next, at: wordStamp(now), dirty: Date.now() };
  const m = await ctx.reply(`✅ ${add ? 'Дописал' : 'Записал'}. Неделя ${weekName(to.week)}. Покажу внизу «Цены слова» на следующей неделе.\n\nНужно дописать: ответь на это сообщение.`,
    { reply_markup: entryKeyboard() });
  saveMistakes({ weeks: all.weeks, ask: null, saved: { id: m.message_id, week: to.week } });
  syncMistakes().catch(e => console.error('Ошибки недели, таблица:', e.message));
  return true;
}

async function mistakesTick(now = new Date()) {
  const chatId = adminChatId();
  if (mistakesBusy || !chatId) return;
  mistakesBusy = true;
  try {
    const all = loadMistakes(), week = weekOf(now), old = all.weeks[week];
    if (Date.now() - mistakesSyncAt > 10 * 60 * 1000 && Object.values(all.weeks).some(w => w.dirty)) {
      syncMistakes().catch(e => console.error('Ошибки недели, таблица:', e.message));
    }
    const hhmm = minskTime(now);
    if (new Date(`${wordDay(now)}T00:00:00Z`).getUTCDay() !== 6 || all.reminded === week || hhmm < MISTAKES_FROM || hhmm > MISTAKES_LAST) return;
    const m = await bot.telegram.sendMessage(chatId, `📉 <b>Суббота: разбор ошибок недели ${weekName(week)}</b>\n\n` +
      (old ? `Уже записано:\n${mistakesHtml(old.text)}\n\nЧто добавить? ` : '') + MISTAKES_ASK +
      '\n\nНа следующей неделе это будет приходить каждое утро внизу «Цены слова».', { parse_mode: 'HTML', reply_markup: entryKeyboard() });
    saveMistakes({ reminded: week, ask: { id: m.message_id, week, at: now.getTime(), fresh: false } });
  } finally { mistakesBusy = false; }
}

bot.on('voice', async (ctx) => {
  const w = loadWords()[wordDay(new Date())], ask = loadMistakes().ask;
  if (ctx.chat.id === adminChatId() && ask && Date.now() - ask.at < MISTAKES_ASK_TTL) await ctx.reply('Голосовые я не понимаю. Напиши ошибки текстом или надиктуй через микрофон на клавиатуре.');
  else if (ctx.chat.id === adminChatId() && w && w.asked && !w.text) await ctx.reply('Голосовые я не понимаю. Напиши план текстом или надиктуй через микрофон на клавиатуре.');
});

bot.on('document', async (ctx) => {
  if (ctx.chat.id !== adminChatId()) return;           // чужие файлы на диск не пишем
  const doc = ctx.message.document;
  const name = String(doc.file_name || 'report').replace(/[^\p{L}\p{N}._-]+/gu, '_').slice(-80);
  if (!/\.(html?|xlsx?|xml|csv|pdf)$/i.test(name)) {
    await ctx.reply('❓ Это не похоже на отчёт. Жду файл HTML, Excel, CSV или PDF из терминала.');
    return;
  }
  if (doc.file_size > REPORT_MAX_BYTES) { await ctx.reply('❓ Файл больше 10 МБ. Выгрузи отчёт за более короткий период.'); return; }
  try {
    const link = await ctx.telegram.getFileLink(doc.file_id);
    const r = await axios.get(String(link), { responseType: 'arraybuffer', timeout: 30000, maxContentLength: REPORT_MAX_BYTES });
    const fs = require('fs');
    fs.mkdirSync(REPORT_DIR, { recursive: true, mode: 0o700 });
    fs.writeFileSync(`${REPORT_DIR}/${new Date().toISOString().slice(0, 10)}_${ctx.message.message_id}_${name}`, r.data, { mode: 0o600 });
    await ctx.reply(`✅ Отчёт сохранил: ${name}\n\nСверять с журналом пока не умею: разбор настраивается по первым отчётам.`);
  } catch (error) {
    console.error('Отчёт не сохранился:', error.message);
    await ctx.reply('❌ Не смог сохранить отчёт, пришли его ещё раз.');
  }
});

function startWatchdog() {
  startForexFactoryRefresh();
  if (!remindTimer) {
    remindTimer = setInterval(() => {
      remindNews().catch(e => console.error('Напоминание о новостях:', e.message));
      remindReport().catch(e => console.error('Напоминание об отчёте:', e.message));
      remindMarket().catch(e => console.error('Напоминание о закрытии рынка:', e.message));
      deliverNews().catch(e => console.error('Внеплановые события:', e.message));
      checkExits().catch(e => console.error('Проверка выходов:', e.message));
      wordTick().catch(e => console.error('Слово дня:', e.message));
      mistakesTick().catch(e => console.error('Ошибки недели:', e.message));
    }, REMIND_TICK);
    remindTimer.unref();
  }
  if (!reportsTimer) {
    reportsTimer = setInterval(() => {
      deliverReports().catch(() => {});
      announceFpCalendar().catch(e => console.error('Календарь FundingPips:', e.message));
    }, REPORTS_INTERVAL);
    reportsTimer.unref();
  }

  if (!WORKER_URL || watchTimer) return;
  // Раньше при старте день сразу считался «проверенным», чтобы перезапуск днём не
  // слал утреннее сообщение повторно. Но так оно терялось совсем, если бот
  // перезапускался после 09:00. Повтор теперь отсекает отметка на диске
  // (digest-sent.txt), а пропущенное досылается.
  watchTimer = setInterval(() => {
    checkWorker().then(maybeRunCanary).catch(() => {});
  }, WATCH_INTERVAL);
  watchTimer.unref();
}

// Сессию бот определяет сам по времени входа. Границы заданы в МЕСТНОМ времени бирж,
// а не в минском: Минск часы не переводит, Лондон и Нью-Йорк переводят, поэтому привязка
// к «10:00 по Минску» ломалась бы дважды в год (и ещё в те недели, когда Европа и США
// переводят часы в разные дни). Intl считает смещения сам, библиотек не нужно.
//
//   LO   — с открытия Лондона, 08:00 по Лондону  (сейчас 10:00 по Минску)
//   NY   — с начала Нью-Йорка, 08:00 по Нью-Йорку (сейчас 15:00)
//   NYSE — со звонка биржи, 09:30 по Нью-Йорку, до закрытия в 16:00 (сейчас 16:30)
//   Asia — с открытия Токио, 09:00 по Токио (03:00 по Минску), до открытия Лондона.
//          Золото пользователь торгует и в Азию (просьба 22.12.2026). Токио часы не переводит.
//
// Вне этих окон (раннее утро, вечер после закрытия, выходные) бот не угадывает — спрашивает.
function minutesIn(date, timeZone) {
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone, hour: '2-digit', minute: '2-digit', hour12: false, weekday: 'short'
  }).formatToParts(date);
  const get = type => parts.find(p => p.type === type).value;
  return { minutes: Number(get('hour')) * 60 + Number(get('minute')), weekday: get('weekday') };
}

function detectSession(date = new Date()) {
  const ny = minutesIn(date, 'America/New_York');
  const lo = minutesIn(date, 'Europe/London');
  const tk = minutesIn(date, 'Asia/Tokyo');

  // Азию проверяем до выходных по Нью-Йорку: утро понедельника в Токио — это ещё
  // воскресенье в Нью-Йорке.
  if (!['Sat', 'Sun'].includes(tk.weekday) && tk.minutes >= 9 * 60 && lo.minutes < 8 * 60) return 'Asia';

  if (ny.weekday === 'Sat' || ny.weekday === 'Sun') return null;

  if (ny.minutes >= 9 * 60 + 30 && ny.minutes < 16 * 60) return 'NYSE';
  if (ny.minutes >= 8 * 60 && ny.minutes < 9 * 60 + 30) return 'NY';
  if (lo.minutes >= 8 * 60 && ny.minutes < 8 * 60) return 'LO';
  return null;
}

function parseNumber(text) {
  const cleaned = String(text).trim().replace(/\s/g, '').replace(',', '.').replace(/^\+/, '');
  if (!/^-?\d+(\.\d+)?$/.test(cleaned)) return null;
  return parseFloat(cleaned);
}

function fmtMoney(n) {
  const sign = n > 0 ? '+' : '';
  return `${sign}${Number(n).toLocaleString('ru-RU', { maximumFractionDigits: 2 })}$`;
}

function fmtPct(n) {
  if (n === '' || n === null || n === undefined) return '—';
  const sign = n > 0 ? '+' : '';
  return `${sign}${Number(n).toFixed(2)}%`;
}

function fmtRR(n) {
  if (n === '' || n === null || n === undefined) return '—';
  return Number(n).toFixed(2);
}

async function uploadToGoogleSheets(trade, links) {
  try {
    const payload = {
      requestId: newRequestId(),
      day: trade.day,
      session: trade.session,
      pair: trade.pair,
      thoughts: trade.thoughts || '',
      against: trade.against || '',
      accounts: trade.accounts,
      errors: '',
      grade: trade.grade || '',
      screenshot5m: links[0] || '',
      screenshot1h: links[1] || '',
      screenshot4h: links[2] || '',
      screenshot1d: links[3] || '',
      dxySmt1: links[4] || '',
      dxySmt4: links[5] || '',
      dxySmt1d: links[6] || '',
      screenshot1m: links[7] || '',
      // План сделки, прочитанный с инструмента позиции на графике. Без него
      // «сколько упустил, выйдя раньше» остаётся прикидкой по картинке.
      plan: trade.plan || null,
      // Модель входа. До 20.11.2026 это поле здесь терялось: бот спрашивал, а в журнал не писал.
      entryClass: trade.entryClass || '',
      // «до входа» / «после входа» — ответ на первый вопрос (с 20.11.2026)
      filled: trade.filled || '',
      // «Что я чувствую до входа в сделку?» → колонка «Чувства до:» (с 11.12.2026)
      feelingsBefore: trade.feelingsBefore || ''
    };

    const reply = await sheetsPost(payload);
    if (reply.success !== true) {
      console.error('Upload rejected by Sheets:', JSON.stringify(reply).slice(0, 300));
      return null;
    }
    return reply.data || {};
  } catch (error) {
    console.error('Upload error:', error.message);
    return null;
  }
}

async function updateTradeResult(trade, result, results, errors, result1h, feelingsAfter, result1m) {
  try {
    const payload = {
      action: 'updateTrade',
      requestId: newRequestId(),
      row: trade.row,
      pair: trade.pair,
      result: result,
      result1h: result1h || '',
      result1m: result1m || '',
      results: results,
      errors: errors || '',
      feelingsAfter: feelingsAfter || ''
    };

    const data = await sheetsPost(payload);
    if (data.success !== true) {
      console.error('Update rejected by Sheets:', JSON.stringify(data).slice(0, 300));
      return null;
    }
    return data.data || {};
  } catch (error) {
    console.error('Update error:', error.message);
    return null;
  }
}

async function getOpenTrades() {
  const data = await sheetsPost({ action: 'getOpenTrades' });

  if (!data || data.success !== true) {
    throw new Error('Sheets ответил: ' + JSON.stringify(data).slice(0, 200));
  }

  if (Array.isArray(data.props) && data.props.length > 0) propsCache = data.props;

  const trades = data.trades || [];
  const today = data.today;

  return {
    today: today,
    todayTrades: trades.filter(t => t.date === today),
    allTrades: trades
  };
}

async function getStats() {
  const data = await sheetsPost({ action: 'getStats' });
  if (!data || data.success !== true) {
    throw new Error('Sheets ответил: ' + JSON.stringify(data).slice(0, 200));
  }
  return data.data;
}

function formatStats(stats) {
  const [year, month] = stats.month.split('-').map(Number);
  const monthName = new Date(Date.UTC(year, month - 1, 15))
    .toLocaleDateString('ru-RU', { month: 'long', year: 'numeric', timeZone: 'UTC' });

  const lines = [`📊 ${monthName}`];

  for (const p of stats.props) {
    lines.push('');
    if (p.currentBalance === null) {
      lines.push(`💼 ${p.name} — размер аккаунта не задан в Props`);
      continue;
    }
    const balance = Number(p.currentBalance).toLocaleString('ru-RU', { maximumFractionDigits: 2 });
    const size = Number(p.accountSize).toLocaleString('ru-RU', { maximumFractionDigits: 0 });
    const vsSize = p.currentBalance - p.accountSize;
    lines.push(`💼 ${p.name}: ${balance}$ · аккаунт ${size}$ (${fmtPct(vsSize / p.accountSize * 100)})`);
    // месяц — от баланса: текущий − баланс на 1-е число (не сумма сделок журнала)
    const monthStart = Number(p.monthStartBalance).toLocaleString('ru-RU', { maximumFractionDigits: 2 });
    lines.push(`   месяц: ${fmtMoney(p.monthUsd)} · ${fmtPct(p.monthPct)} (с ${monthStart}$)` +
      ` · сделок ${p.monthTrades}` +
      (p.monthTrades ? ` · winrate ${Math.round(p.monthWins / p.monthTrades * 100)}%` : '') +
      (p.open ? ` · ⏳ открыто ${p.open}` : ''));
  }

  const total = stats.props.reduce((s, p) => s + (p.monthUsd || 0), 0);
  lines.push('', `Σ за месяц: ${fmtMoney(total)}`);
  return lines.join('\n');
}

/*** Клавиатуры ***/

function accountsKeyboard(props, selected) {
  const rows = props.map((name, i) => [{
    text: `${selected.includes(name) ? '✅' : '☐'} ${name}`,
    callback_data: `accsel_${i}`
  }]);
  rows.push([{ text: '➡️ Готово', callback_data: 'accdone' }]);
  return { inline_keyboard: rows };
}

const RISK_PRESETS = [0.25, 0.5, 1];

// Кнопки в долларах под размер конкретного аккаунта; в callback — процент,
// потому что в таблицу идёт именно он. Без размера (нет строки в Props) — в %.
// Свои суммы на конкретном счёте, например { FundingPips: [300] }. Был Instant — счёт закрыт 24.12.2026.
const EXTRA_RISK_USD = {};
// Только свои суммы, без 0.25/0.5/1%: на TFW пользователь входит на 500$ или 700$
// и не больше (21.11.2026). Там же лимит фирмы — 1% (1000$) на одну идею.
// ЛД — личный депозит 248$ (15.12.2026): по умолчанию 30$ и 50$.
const ONLY_RISK_USD = { TFW: [500, 700], 'ЛД': [30, 50] };

// Потолок «своей» суммы — защита от опечатки, доля аккаунта. На пропах 10%; на личном
// депозите обычный вход — 12–20% счёта, поэтому там потолок — весь счёт.
const MAX_RISK_SHARE = { 'ЛД': 1 };
function maxRiskUsd(size, name) {
  return Math.round(size * (MAX_RISK_SHARE[name] || 0.1));
}
function badRiskText(size, name) {
  const example = (ONLY_RISK_USD[name] || [300])[0];
  const share = Math.round((MAX_RISK_SHARE[name] || 0.1) * 100);
  return `Не понял сумму. Введи риск в долларах, например ${example} (не больше ${maxRiskUsd(size, name)}$ — это ${share}% аккаунта)`;
}

function riskKeyboard(size, name) {
  const toPct = usd => Math.round(usd / size * 100 * 1000) / 1000;
  const only = size && ONLY_RISK_USD[name] ? ONLY_RISK_USD[name].map(toPct) : null;
  const extra = size ? (EXTRA_RISK_USD[name] || []).map(toPct) : [];
  const pcts = only || [...new Set([...RISK_PRESETS, ...extra])].sort((a, b) => a - b);
  const presets = pcts.map(pct => ({
    text: size ? `${Math.round(size * pct / 100)}$ (${pct}%)` : `${pct}%`,
    callback_data: `prisk_${pct}`
  }));
  return { inline_keyboard: [presets, [{ text: 'Своё', callback_data: 'prisk_custom' }]] };
}

function riskLabel(state, name) {
  const usd = state.accRiskUsd[name];
  return usd !== undefined ? `${usd}$ (${state.accRisks[name]}%)` : `${state.accRisks[name]}%`;
}

function riskSummary(state) {
  return state.accSelected.map(n => `${n} — ${riskLabel(state, n)}`).join(', ');
}

async function askRiskForNext(ctx, state) {
  const name = state.accSelected[state.riskIdx];
  if (!name) {
    // Риск — последний вопрос: дальше только съёмка и запись.
    state.step = 'saving';
    userStates.set(ctx.chat.id, state);
    await ctx.reply(`Аккаунты: ${riskSummary(state)}`);
    await saveNewTrade(ctx, state);
    return;
  }

  state.step = 'waiting_risk';
  userStates.set(ctx.chat.id, state);
  const size = (state.sizes || {})[name];
  const question = size
    ? `Риск на ${name} — сколько $? (аккаунт ${size.toLocaleString('ru-RU')}$)`
    : `Риск на ${name} (% от размера аккаунта)? Размер в Props не задан`;
  await ctx.reply(question, { reply_markup: riskKeyboard(size, name) });
}

function sessionKeyboard() {
  return {
    inline_keyboard: [
      [{ text: 'Asia', callback_data: 'session_Asia' }],
      [{ text: 'LO', callback_data: 'session_LO' }],
      [{ text: 'NY', callback_data: 'session_NY' }],
      [{ text: 'NYSE', callback_data: 'session_NYSE' }]
    ]
  };
}

// Вход начинается только с нажатия большой кнопки. Смысл — поставить паузу между
// желанием войти и входом: пока отвечаешь на вопросы, эмоция успевает осесть.
// Кнопка висит под полем ввода постоянно, нажатие в любой момент стирает прошлый
// незаконченный опрос и начинает заново.
const ENTRY_BUTTON = 'ВХОД';
// С 20.11.2026 вход начинается с факторов за, потом против (просьба пользователя).
// «За» пишется в колонку E (раньше «Мысли до»), «против» — в F, как и было.
const FOR_QUESTION = '✅ Факторы за?';
// Чувства (11.12.2026, просьба пользователя): до входа — сразу после «Факторы против»
// (порядок выбрал пользователь); после закрытия — за выводами.
// Ответы — в колонки «Чувства до:» и «Чувства после:».
const FEELINGS_BEFORE_QUESTION = '💭 Что я чувствую до входа в сделку?';
const FEELINGS_AFTER_QUESTION = '💭 Что я чувствую после закрытия сделки?';
const AGAINST_QUESTION = '🧨🧨 Факторы против? ( timer)';
// US100 добавлен и в тот же день убран по просьбе пользователя (29.12.2026). Валюты, часы рынка и
// символ CME_MINI:NQ1! оставлены: вернуть = дописать сюда.
// USDCHF убран 24.12.2026 — пользователь им не торгует. Валюты и символ
// USDCHF оставлены: старые сделки закрываются как раньше, вернуть = дописать сюда.
const ASSETS = (process.env.ASSETS || 'UK100,XAUUSD').split(',').map(x => x.trim()).filter(Boolean);
// Скрин входа бот снимает сам: 5 минут (в пределах сегодняшнего дня), 1h, 4h, 1d.
// У DXY пятиминутка не нужна — в журнале под него только три колонки.
const ENTRY_TFS = ['1m', '5m', '1h', '4h', '1d'];
const DXY_TFS = ['1h', '4h', '1d'];
const CLOSE_TFS = ['1m', '5m', '1h'];

// Минутка снимается всегда (просьба пользователя 29.12.2026) и первой: она уезжает быстрее остальных.
function entryShotOpts(state) {
  return Object.assign({ tfs: ENTRY_TFS, dxyTfs: DXY_TFS, todayOnly: true }, dxyOpts(state.symbol));
}

const ADD_BUTTON = '➕ Аккаунт';
const RULES_BUTTON = '📋 Правила';
const WORD_BUTTON = '🤝 Цена слова';
const MISTAKES_BUTTON = '📉 Ошибки недели';

function entryKeyboard() {
  return {
    keyboard: [[{ text: ENTRY_BUTTON }, { text: ADD_BUTTON }], [{ text: RULES_BUTTON }, { text: WORD_BUTTON }], [{ text: MISTAKES_BUTTON }]],
    resize_keyboard: true, is_persistent: true
  };
}

function assetKeyboard() {
  return { inline_keyboard: ASSETS.map(a => [{ text: a, callback_data: `asset_${a}` }]) };
}

async function finishAddAccount(ctx, state, pct) {
  const trade = state.addTrade;
  const name = state.addProp;
  userStates.set(ctx.chat.id, { step: 'idle' });

  const reply = await sheetsPost({
    action: 'addAccount', requestId: newRequestId(),
    row: trade.row, name: name, risk: pct
  });

  if (!reply || reply.success !== true) {
    await ctx.reply('❌ Не записалось: ' + (reply && reply.message));
    return;
  }

  const d = reply.data;
  const size = (state.sizes || {})[name];
  const money = size ? ` (${Math.round(size * pct / 100).toLocaleString('ru-RU')}$)` : '';
  await ctx.reply(
    `✅ ${d.pair}: добавлен ${d.name} — риск ${pct}%${money}\n` +
    `Теперь в сделке: ${(d.accounts || []).join(', ')}\n\n/closetrade для закрытия`);
}

// Добор: вошёл на одном счёте, через время добавил ещё один в ту же позицию.
// Сделку выбираем из незакрытых, аккаунт — из тех, которых в ней ещё нет.
async function startAddAccount(ctx) {
  const chatId = ctx.chat.id;

  let data;
  try {
    data = await getOpenTrades();
  } catch (error) {
    await ctx.reply('❌ Не могу прочитать журнал: ' + error.message);
    return;
  }

  const trades = data.allTrades || [];
  if (trades.length === 0) {
    await ctx.reply('❌ В журнале нет незакрытых сделок — добирать не к чему.');
    return;
  }

  const props = await getProps();
  // показываем только те сделки, куда вообще есть что добавить
  const usable = trades.filter(t => freeProps(t, props).length > 0);
  if (usable.length === 0) {
    await ctx.reply('❌ Во всех незакрытых сделках уже стоят все аккаунты.');
    return;
  }

  userStates.set(chatId, { step: 'add_select_trade', addTrades: usable });

  await ctx.reply('В какую сделку добираешь?', {
    reply_markup: {
      inline_keyboard: usable.map((t, i) => [{
        text: `${t.pair} · ${t.date} ${t.time} · ${t.openProps.map(p => p.name).join(', ')}`,
        callback_data: `add_trade_${i}`
      }]).concat([[{ text: '❌ Отмена', callback_data: 'add_cancel' }]])
    }
  });
}

// Аккаунты, которых в сделке ещё нет — ни открытых, ни уже закрытых.
function freeProps(trade, props) {
  const taken = (trade.openProps || []).concat(trade.closedProps || []).map(p => p.name);
  return props.filter(name => !taken.includes(name));
}

// С 20.11.2026 первый вопрос — заполняет ли он бота ДО входа (просьба пользователя).
// Нет времени подумать — не входить: скип или алерт на откат. Уже вошёл — запись
// всё равно нужна, но помечается «после входа» (колонка «Заполнено» в журнале),
// чтобы потом сравнить результат сделок, обдуманных заранее, и остальных.
const PREFILL_QUESTION = 'Заполняешь бота ДО входа?  ( Если нету времени подумать - скип или алерт на откат который ВСЕГДА БУДЕТ)';

function prefillKeyboard() {
  return { inline_keyboard: [
    [{ text: '✅ Да, до входа', callback_data: 'pre_before' }],
    [{ text: '⏰ Нет времени — скип / алерт на откат', callback_data: 'pre_skip' }],
    [{ text: '⚠️ Уже вошёл — записать', callback_data: 'pre_after' }]
  ] };
}

async function startEntry(ctx) {
  userStates.set(ctx.chat.id, { step: 'waiting_prefill' });
  await ctx.reply(PREFILL_QUESTION, { reply_markup: prefillKeyboard() });
}

// Класс позиции (A / A(-) / Слив) и чек-лист убраны 30.12.2026 по просьбе пользователя. Ответ на
// «Контекст?» пишется в ту же колонку журнала, где раньше был класс; старые классы остаются.
const CONTEXT_QUESTION = 'Контекст?';

function contextKeyboard() {
  return { inline_keyboard: [[
    { text: '✅ По контексту', callback_data: 'ctx_with' },
    { text: '↩️ Против, подводящий', callback_data: 'ctx_against' }
  ]] };
}

// Модель входа: в таблицу идёт ровно текст кнопки, «Своё» — что напишет сам.
// Колонка в журнале «Модель входа» (до 20.11.2026 — «Класс входа» с другими кнопками).
const ENTRY_CLASSES = ['5m инверсия/бос', '5m инверсия/бос + test 1m confirm', '5m + test 5m', '5m_2 conf', 'M1'];   // новые — только в конец: кнопки помнят номер
const ENTRY_CLASS_QUESTION = 'Модель входа:';

function entryClassKeyboard() {
  return {
    inline_keyboard: [
      ...ENTRY_CLASSES.map((c, i) => [{ text: c, callback_data: 'eclass_' + i }]),
      [{ text: '✏️ Своё', callback_data: 'eclass_own' }]
    ]
  };
}

async function setEntryClass(ctx, state, value) {
  state.entryClass = value;
  state.step = 'waiting_asset';
  userStates.set(ctx.chat.id, state);
  await ctx.reply('Какой актив?', { reply_markup: assetKeyboard() });
}

async function saveNewTrade(ctx, state) {
  // Ссылок от пользователя больше нет — всё снимает бот. Если съёмка упала,
  // сделка всё равно записывается, а скрины досылаются потом.
  let links = [];
  let position = null;
  let snapshotError = null;

  // Скрины снимаются параллельно опросу; здесь просто забираем результат.
  // Журнал не должен зависеть от воркера: если он не справился — пишем сделку
  // с одним скрином и говорим об этом прямо.
  if (state.snapshots) {
    await ctx.reply('⏳ Забираю скрины...');
    try {
      const s = await state.snapshots;
      links = [s['5m'], s['1h'], s['4h'], s['1d'], s.dxy1h, s.dxy4h, s.dxy1d, s['1m']];
      position = s.__position;
    } catch (error) {
      snapshotError = error.message;
      console.error('Snapshots failed:', snapshotError);
    }
  }

  await ctx.reply('⏳ Загружаю в журнал...');

  // Сессию считаем по часам в момент записи — это и есть время входа.
  const session = state.session || detectSession();

  const sheetData = {
    day: new Date().toLocaleDateString('ru-RU', { weekday: 'long', timeZone: 'Europe/Minsk' }),
    session: session || '',
    pair: state.asset,
    thoughts: state.thoughts || '',
    against: state.against,
    grade: state.grade,
    entryClass: state.entryClass || '',
    filled: state.filled || '',
    feelingsBefore: state.feelingsBefore || '',
    accounts: state.accSelected.map(name => ({ name: name, risk: state.accRisks[name] })),
    plan: position
  };

  const result = await uploadToGoogleSheets(sheetData, links);

  if (!result) {
    state.step = 'waiting_accounts';
    userStates.set(ctx.chat.id, state);
    await ctx.reply('❌ Не записалось в таблицу. Нажми «Готово» ещё раз.', {
      reply_markup: accountsKeyboard(state.props, state.accSelected)
    });
    return;
  }

  // Строку помним, чтобы можно было поправить сессию уже после записи.
  userStates.set(ctx.chat.id, { step: 'idle', lastRow: result.row });

  if (snapshotError && state.symbol && result.row) {
    backfillScreenshots(ctx, result.row, state, snapshotError);
  }

  const shots = snapshotError
    ? `\n\n⚠️ Скрины не снялись: ${snapshotError}\nПробую ещё раз сам — напишу, когда добавлю.`
    : (state.snapshots ? `\n📸 Скрины: 1m, 5m, 1h, 4h, 1d${DXY_FOR.includes(state.asset) ? ' + DXY' : ''} — записаны` : '');

  const sessionLine = session ? `\nСессия: ${session}` : '\n⚠️ Время вне твоих сессий — укажи вручную';

  await ctx.reply(
    `✅ ${state.asset} · ${(state.grade || '').toLowerCase()}${state.entryClass ? ' · модель ' + state.entryClass : ''} · ${riskSummary(state)}${sessionLine}${shots}\n\n` +
    'Записал.\n<b>Ты дал цену слова, у тебя есть 5 минут…</b>\n\n/closetrade для закрытия',
    {
      parse_mode: 'HTML',
      reply_markup: session
        ? { inline_keyboard: [[{ text: `🔁 Сессия ${session} — поменять`, callback_data: 'session_change' }]] }
        : sessionKeyboard()
    }
  );
}

async function askUsdForNext(ctx, state) {
  const prop = state.closeQueue[state.closeIdx];

  if (!prop) {
    if ((state.closeResults || []).length === 0) {
      await finishClose(ctx, state);
      return;
    }
    state.step = 'closing_errors';
    userStates.set(ctx.chat.id, state);
    await ctx.reply('Ошибки после сделки/выводы:', {
      reply_markup: { inline_keyboard: [[{ text: 'Пропустить', callback_data: 'errors_skip' }]] }
    });
    return;
  }

  state.step = 'closing_usd';
  userStates.set(ctx.chat.id, state);

  await ctx.reply(
    `${prop.name} (риск ${prop.risk}%) — сколько $?\nНапример: 250, -180 или 0 (б/у)`,
    { reply_markup: { inline_keyboard: [[{ text: '⏳ Ещё открыт — пропустить', callback_data: 'usd_skip' }]] } }
  );
}

async function askFeelingsAfter(ctx, state) {
  state.step = 'closing_feelings';
  userStates.set(ctx.chat.id, state);
  await ctx.reply(FEELINGS_AFTER_QUESTION, {
    reply_markup: { inline_keyboard: [[{ text: 'Пропустить', callback_data: 'feelings_skip' }]] }
  });
}

// «Зашёл по ТС?» (31.12.2026, просьба пользователя) — после записи закрытия, когда сделка закрыта на всех
// счетах. Кнопки привязаны к сделке, а не к диалогу: ответить или поменять ответ можно в любой момент.
function tsKeyboard(key, value) {
  const b = (v, t) => ({ text: value === v ? `${t} (выбрано)` : t, callback_data: `ts_${v === 'да' ? 'y' : 'n'}_${key}` });
  return { inline_keyboard: [[b('да', '✅ Да'), b('нет', '❌ Нет')]] };
}
async function askByTs(ctx, trade) {
  const m = String(trade.dateTime || '').match(/^(\d\d)\.(\d\d)\.(\d{4}), (\d\d):(\d\d):(\d\d)$/);
  if (!m) { console.error('По ТС: непонятное время сделки', trade.dateTime); return; }
  await ctx.reply(`📐 ${trade.pair}, вход ${m[1]}.${m[2]} в ${m[4]}:${m[5]}\n\nЗашёл по ТС?`,
    { reply_markup: tsKeyboard(`${trade.row}_${m[3]}${m[2]}${m[1]}${m[4]}${m[5]}${m[6]}`) });
}
bot.action(/^ts_([yn])_((\d+)_(\d{14}))$/, async (ctx) => {
  await ctx.answerCbQuery('Записываю…').catch(() => {});
  if (ctx.chat.id !== adminChatId()) return;
  const value = ctx.match[1] === 'y' ? 'да' : 'нет';
  try {
    const res = await sheetsPost({ action: 'setByTs', row: Number(ctx.match[3]), opened: ctx.match[4], value });
    if (!res.success) throw new Error(res.message || 'таблица не ответила');
    await ctx.editMessageReplyMarkup(tsKeyboard(ctx.match[2], value)).catch(() => {});
    const [before, after] = wordByTrade(ctx.match[4], value);
    if (before !== after) await ctx.reply(`${value === 'да' ? '✅ По ТС.' : '❌ Не по ТС.'}\n🎮 Уровень: ${before} → ${after}`);
  } catch (e) {
    console.error('По ТС:', e.message);
    await ctx.reply('❌ Ответ не записался. Нажми кнопку ещё раз.');
  }
});

async function finishClose(ctx, state) {
  const trade = state.closingTrade;
  const results = state.closeResults || [];

  // Промис съёмки забираем себе и убираем из состояния: иначе saveStates
  // продолжал бы писать pendingCloseShots, и каждый перезапуск бота заново
  // снимал бы скрины по уже закрытой сделке.
  const closeShots = state.closeShots;
  delete state.closeShots;
  state.step = 'idle';
  userStates.set(ctx.chat.id, state);

  if (results.length === 0) {
    await ctx.reply('Ничего не закрыто — все пропы остались открытыми.');
    return;
  }

  let result = state.closeResult;
  let result1h = '';
  let result1m = '';
  let shotsError = null;

  if (closeShots) {
    await ctx.reply('⏳ Забираю скрины закрытия...');
    try {
      const shots = await closeShots;
      result = shots['5m'];
      result1h = shots['1h'];
      result1m = shots['1m'];
    } catch (error) {
      shotsError = error.message;
      console.error('Close snapshots failed:', shotsError);
    }
  }

  await ctx.reply('⏳ Записываю...');

  const data = await updateTradeResult(trade, result, results, state.closeErrors, result1h, state.closeFeelings, result1m);

  if (!data) {
    await ctx.reply('❌ Ошибка при обновлении таблицы. Попробуй /closetrade ещё раз.');
    return;
  }

  const lines = (data.report || []).map(r =>
    `${r.name}: ${fmtMoney(r.usd)} → ${fmtPct(r.pct)} → RR ${fmtRR(r.rr)}`
  );

  const skipped = state.closeQueue
    .filter(p => !results.find(r => r.name === p.name))
    .map(p => p.name);

  let text = `✅ ${trade.pair} закрыт:\n` + lines.join('\n');
  if (shotsError) text += `\n\n⚠️ Скрины закрытия не снялись: ${shotsError}`;
  else if (closeShots) text += `\n📸 Скрины закрытия: 1м, 5м и 1ч`;
  if (state.closeErrors) text += `\n\n📝 ${state.closeErrors}`;
  if (state.closeFeelings) text += `\n💭 ${state.closeFeelings}`;
  if (skipped.length > 0) text += `\n\n⏳ Ещё открыто: ${skipped.join(', ')} — закроешь через /closetrade`;

  await ctx.reply(text);
  if (skipped.length === 0) await askByTs(ctx, trade);
}

/*** Команды ***/

bot.start((ctx) => {
  userStates.delete(ctx.chat.id);
  ctx.reply('👋 Нажми ВХОД, когда собрался входить.\n\n' +
    'Сначала факторы за и против, чувства и контекст, потом модель входа, актив, аккаунты и риск.\n' +
    'Скрины 5m, 1h, 4h, 1d сниму сам с твоего графика.\n\n' +
    'Передумал — просто не отвечай. Нажмёшь ВХОД снова — начнём с чистого листа.\n\n' +
    '/closetrade — закрыть сделку\n/stats — балансы и текущий месяц по пропам\n' +
    '/balance — поправить баланс пропа\n/shots — дослать скрины в последнюю сделку\n' +
    '/tv — проверить съёмщик скринов\n/reset — сбросить диалог',
    { reply_markup: entryKeyboard() });
});

// Дублёр кнопки: ВХОД — reply-клавиатура, её Telegram иногда сворачивает в иконку.
// Команда всегда доступна из синего меню рядом с полем ввода.
// «📋 Правила»: по каждому счёту — только то, за что фирма закроет счёт или срежет
// выплату. Карточки собирает сервер из официальных текстов фирм (vps/rules-cards.js)
// и пересобирает сам, когда фирма меняет правила.
// Это же и список действующих счетов: карточки закрытых (100k challenge, Instant, FundingPips)
// в таблице могут остаться, но в меню не попадают.
const RULES_ORDER = ['FundingPips 2', 'CFT', 'TFW'];

async function loadRulesCards() {
  const r = await sheetsPost({ action: 'getRulesCards' });
  const cards = ((r && Array.isArray(r.data)) ? r.data : []).filter(c => RULES_ORDER.includes(c.account));
  return cards.sort((a, b) => {
    const ia = RULES_ORDER.indexOf(a.account), ib = RULES_ORDER.indexOf(b.account);
    return (ia === -1 ? 99 : ia) - (ib === -1 ? 99 : ib);
  });
}

function rulesCardText(card) {
  const when = new Intl.DateTimeFormat('ru-RU', {
    timeZone: 'Europe/Minsk', day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit'
  }).format(new Date(card.generatedAt));
  return `📋 ${card.account} (${card.firm}) — за что закроют счёт или срежут выплату\n\n${card.text}\n\n` +
    `Собрано ${when} из официальных текстов фирмы (${card.sources} стр.). Пересобирается само, когда фирма меняет правила.`;
}

async function showRulesMenu(ctx) {
  let cards;
  try { cards = await loadRulesCards(); } catch (e) {
    await ctx.reply(`❓ Не смог достать правила из таблицы: ${e.message}`);
    return;
  }
  if (!cards.length) { await ctx.reply('❓ Карточек правил ещё нет — сервер их не собрал.'); return; }
  const rows = cards.map((c, i) => [{ text: `${c.account} · ${c.firm}`, callback_data: `rules_${i}` }]);
  rows.push([{ text: 'Все счета', callback_data: 'rules_all' }]);
  await ctx.reply('По какому счёту показать правила?', { reply_markup: { inline_keyboard: rows } });
}

bot.command('pravila', async (ctx) => { await showRulesMenu(ctx); });

bot.action(/^rules_(\d+|all)$/, async (ctx) => {
  await ctx.answerCbQuery().catch(() => {});
  let cards;
  try { cards = await loadRulesCards(); } catch (e) {
    await ctx.reply(`❓ Не смог достать правила из таблицы: ${e.message}`);
    return;
  }
  const which = ctx.match[1];
  const chosen = which === 'all' ? cards : [cards[Number(which)]].filter(Boolean);
  if (!chosen.length) { await ctx.reply('❓ Такой карточки больше нет — открой «📋 Правила» заново.'); return; }
  for (const card of chosen) {
    // Без разметки: в текстах правил бывают «_» и «*». Длинную памятку режем по абзацам.
    for (const part of splitMessage(rulesCardText(card))) {
      await ctx.reply(part, { disable_web_page_preview: true });
    }
  }
});

bot.command('vhod', async (ctx) => { await startEntry(ctx); });
bot.command('dobor', async (ctx) => { await startAddAccount(ctx); });
bot.command('vxod', async (ctx) => { await startEntry(ctx); });

bot.command('reset', async (ctx) => {
  userStates.delete(ctx.chat.id);
  await ctx.reply('🔄 Сброшено. Нажми ВХОД, когда соберёшься входить.', { reply_markup: entryKeyboard() });
});

// Дослать скрины в уже записанную сделку: /shots <ссылка на снимок входа>.
// Нужно, когда съёмщик не справился в момент записи, — чтобы не вбивать шесть ссылок руками.
bot.command('shots', async (ctx) => {
  if (!WORKER_URL) {
    await ctx.reply('Автосъёмка выключена: бот запущен не на сервере с воркером.');
    return;
  }

  const link = (ctx.message.text.match(/https:\/\/(?:[a-z]*\.)?tradingview\.com\/x\/[a-zA-Z0-9]+/) || [])[0];
  if (!link) {
    await ctx.reply('Пришли так: /shots <ссылка на твой снимок входа>\nСкрины добавлю в последнюю записанную сделку.');
    return;
  }

  const symbol = await symbolFromLink(link);
  if (!symbol) {
    await ctx.reply('Не понял символ из ссылки.');
    return;
  }

  await ctx.reply(`⏳ ${symbol}: снимаю 1m, 5m, 1h, 4h, 1d и DXY — около полутора минут.`);

  try {
    const s = await requestSnapshots(symbol, entryShotOpts({ symbol }));
    const reply = await sheetsPost({
      action: 'setScreenshots',
      requestId: newRequestId(),
      row: 'last',
      links: { m1: s['1m'], m5: s['5m'], h1: s['1h'], h4: s['4h'], d1: s['1d'], dxy1h: s.dxy1h, dxy4h: s.dxy4h, dxy1d: s.dxy1d }
    });

    if (!reply || reply.success !== true) {
      await ctx.reply('❌ Не записалось в таблицу: ' + (reply && reply.message));
      return;
    }

    const d = reply.data;
    await ctx.reply(`✅ ${d.pair} (строка ${d.row}): добавлено ${d.written.length} скринов` +
      (d.skipped.length ? `\nБыли заняты и не тронуты: ${d.skipped.join(', ')}` : ''));
  } catch (error) {
    await ctx.reply('❌ Скрины не снялись: ' + error.message);
  }
});

// Проверка съёмщика скринов: жив ли, не слетела ли сессия TradingView
bot.command('tv', async (ctx) => {
  if (!WORKER_URL) {
    await ctx.reply('Автосъёмка скринов выключена: бот запущен не на сервере с воркером.');
    return;
  }
  const h = await workerHealth();
  if (!h || !h.ok) {
    await ctx.reply(`❌ Воркер не отвечает: ${(h && h.error) || 'нет связи'}\nСкрины придётся присылать вручную.`);
  } else if (!h.loggedIn) {
    await ctx.reply('⚠️ Воркер жив, но сессия TradingView слетела — нужен повторный вход на сервере.');
  } else {
    await ctx.reply(`✅ Воркер готов${h.busy ? ', сейчас занят съёмкой' : ''}. Кидай одну ссылку 1-5m — остальное сниму сам.`);
  }
});

bot.command('stats', async (ctx) => {
  try {
    const stats = await getStats();
    await ctx.reply(formatStats(stats));
  } catch (error) {
    console.error('Stats error:', error.message);
    await ctx.reply('❌ Не могу прочитать статистику: ' + error.message);
  }
});

// /balance                → текущие балансы
// /balance Instant 50562     → зафиксировать фактический баланс пропа на текущий момент.
// Проценты по сделкам считаются от РАЗМЕРА аккаунта (лист Props) и не меняются;
// фиксация влияет только на «текущий баланс» = фиксация + сделки после неё.
// Запись баланса — общая для обоих путей: кнопочного /balance и старой строки
// «/balance instant 48789».
async function writeBalance(ctx, name, amount, neutral) {
  const reply = await sheetsPost({
    action: 'setBalance', requestId: newRequestId(),
    name: name, balance: amount, neutral: neutral
  });
  if (!reply || reply.success !== true) {
    await ctx.reply('❌ Не записалось: ' + (reply && reply.message));
    return;
  }

  const d = reply.data;
  const note = neutral && d.adjust != null
    ? `\n\n${fmtMoney(d.adjust)} не пойдут в статистику — это не результат торговли.`
    : '';
  await ctx.reply(
    `✅ ${d.name}: ${Number(d.balance).toLocaleString('ru-RU')}$ зафиксировано ${d.at}${note}` +
    '\n\nДальше баланс движется от этой суммы по закрытым сделкам. Проверить: /stats');
}

async function applyBalance(ctx, state, neutral) {
  const name = state.balanceProp;
  const amount = state.balanceAmount;
  userStates.set(ctx.chat.id, { step: 'idle' });
  await writeBalance(ctx, name, amount, neutral);
}

bot.command('balance', async (ctx) => {
  try {
    let args = ctx.message.text.replace(/^\/balance(@\w+)?\s*/i, '').trim();
    const props = await getProps();

    // «сброс» и «выплата» — баланс изменился не из-за торговли (прошёл фазу, забрал
    // деньги). Такая разница не должна попадать в месячный результат, иначе сброс
    // со 107 550 до 100 000 читался бы как минус 7 550 за месяц.
    const neutralWord = args.match(/^(сброс|сбросил|выплата|выплату|reset|payout)\s+/i);
    const neutral = !!neutralWord;
    if (neutral) args = args.slice(neutralWord[0].length).trim();

    // Голая /balance — показываем балансы и даём выбрать проп кнопкой.
    // Старая форма «/balance instant 48789» продолжает работать.
    if (!args) {
      const stats = await getStats();
      const current = {};
      const lines = stats.props.map(p => {
        current[p.name] = p.currentBalance;
        return p.currentBalance === null
          ? `• ${p.name}: размер аккаунта не задан`
          : `• ${p.name}: ${Number(p.currentBalance).toLocaleString('ru-RU')}$`;
      });

      userStates.set(ctx.chat.id, { step: 'balance_pick', balances: current });

      await ctx.reply(`Балансы сейчас:\n${lines.join('\n')}\n\nКакой проп правим?`, {
        reply_markup: {
          inline_keyboard: stats.props.map((p, i) => [{ text: p.name, callback_data: `bal_${i}` }])
            .concat([[{ text: '❌ Отмена', callback_data: 'bal_cancel' }]])
        }
      });
      return;
    }

    const m = args.match(/^(.+?)\s+([\d\s.,]+)$/);
    if (!m) {
      await ctx.reply('Формат: /balance <проп> <сумма>\nНапример: /balance fundingpips 95207');
      return;
    }

    const query = m[1].trim().toLowerCase();
    const amount = parseNumber(m[2]);
    const matches = props.filter(p => p.toLowerCase().includes(query));

    if (matches.length !== 1) {
      await ctx.reply(`Не понял, какой проп: «${m[1].trim()}». Доступны: ${props.join(', ')}`);
      return;
    }
    if (amount === null || amount <= 0) {
      await ctx.reply('Сумма должна быть положительным числом, например 48789');
      return;
    }

    await writeBalance(ctx, matches[0], amount, neutral);
  } catch (error) {
    console.error('Balance error:', error.message);
    await ctx.reply('❌ Ошибка: ' + error.message);
  }
});

bot.command('closetrade', async (ctx) => {
  const chatId = ctx.chat.id;
  const state = userStates.get(chatId) || {};

  let data;
  try {
    data = await getOpenTrades();
  } catch (error) {
    console.error('Get open trades error:', error.message);
    await ctx.reply('❌ Не могу прочитать журнал: ' + error.message);
    return;
  }

  const useToday = data.todayTrades.length > 0;
  const trades = useToday ? data.todayTrades : data.allTrades;

  if (trades.length === 0) {
    await ctx.reply('❌ В журнале нет незакрытых сделок.');
    return;
  }

  state.openTrades = trades;
  state.step = 'closing_select_trade';
  userStates.set(chatId, state);

  const buttons = trades.map((trade, idx) => {
    const open = trade.openProps.map(p => p.name).join(', ');
    const when = useToday ? `${trade.session} · ${trade.time}` : `${trade.date} ${trade.time}`;
    return [{ text: `${trade.pair} · ${when} · ${open}`, callback_data: `close_trade_${idx}` }];
  });

  buttons.push([{ text: '❌ Отмена', callback_data: 'close_cancel' }]);

  const header = useToday
    ? `Сделки за сегодня (${data.today}):`
    : `За сегодня сделок нет. Все незакрытые:`;

  await ctx.reply(header + '\n\nКакую закрываем?', {
    reply_markup: { inline_keyboard: buttons }
  });
});

/*** Текст ***/

bot.on('text', async (ctx) => {
  try {
    const chatId = ctx.chat.id;
    const text = ctx.message.text;
    const state = userStates.get(chatId) || {};

    // Единственная точка входа — кнопка. Ссылки больше не начинают сделку:
    // смысл в том, чтобы вход нельзя было начать импульсивно, мимо опроса.
    if (text.trim() === ENTRY_BUTTON) {
      await startEntry(ctx);
      return;
    }

    if (text.trim() === ADD_BUTTON) {
      await startAddAccount(ctx);
      return;
    }

    if (text.trim() === RULES_BUTTON) {
      await showRulesMenu(ctx);
      return;
    }

    if (text.trim() === WORD_BUTTON) {
      await showWord(ctx);
      return;
    }

    if (text.trim() === MISTAKES_BUTTON) {
      await showMistakes(ctx);
      return;
    }

    if (await takeMistakes(ctx, text, !state.step || state.step === 'idle')) return;
    if (await takeWord(ctx, text, !state.step || state.step === 'idle')) return;


    if (state.step === 'waiting_risk_custom') {
      const name = state.accSelected[state.riskIdx];
      const size = (state.sizes || {})[name];
      const value = parseNumber(text);

      if (size) {
        // ввод в долларах, в таблицу — % от размера аккаунта
        if (value === null || value <= 0 || value > maxRiskUsd(size, name)) {
          await ctx.reply(badRiskText(size, name));
          return;
        }
        state.accRiskUsd[name] = value;
        state.accRisks[name] = usdToRiskPct(value, size);
      } else {
        if (value === null || value <= 0 || value > 10) {
          await ctx.reply('Не понял риск. Введи число в процентах, например 0.5 или 1');
          return;
        }
        state.accRisks[name] = value;
      }
      state.riskIdx++;
      await askRiskForNext(ctx, state);

    } else if (state.step === 'add_risk_custom') {
      const name = state.addProp;
      const size = (state.sizes || {})[name];
      const value = parseNumber(text);

      if (size) {
        if (value === null || value <= 0 || value > maxRiskUsd(size, name)) {
          await ctx.reply(badRiskText(size, name));
          return;
        }
        await finishAddAccount(ctx, state, usdToRiskPct(value, size));
      } else {
        if (value === null || value <= 0 || value > 10) {
          await ctx.reply('Не понял. Введи риск в процентах, например 0.5');
          return;
        }
        await finishAddAccount(ctx, state, value);
      }

    } else if (state.step === 'balance_amount') {
      const amount = parseNumber(text);
      if (amount === null || amount <= 0) {
        await ctx.reply('Нужно положительное число, например 95439');
        return;
      }
      state.balanceAmount = amount;

      const was = (state.balances || {})[state.balanceProp];
      const diff = was == null ? null : amount - was;

      // Спрашиваем характер правки: пропущенная сделка должна попасть в месячную
      // статистику, а сброс после фазы или выплата — нет. Разница между этими
      // двумя случаями в месячном проценте бывает в тысячи долларов.
      state.step = 'balance_kind';
      userStates.set(chatId, state);

      await ctx.reply(
        `${state.balanceProp}: ${Number(amount).toLocaleString('ru-RU')}$` +
        (diff === null ? '' : `\nРазница: ${fmtMoney(diff)}`) +
        '\n\nЭто что?',
        {
          reply_markup: { inline_keyboard: [
            [{ text: '📉 Результат торговли', callback_data: 'balkind_trade' }],
            [{ text: '🔄 Сброс фазы или выплата', callback_data: 'balkind_reset' }]
          ] }
        }
      );

    } else if (state.step === 'waiting_prefill') {
      await ctx.reply('Сначала ответь кнопкой:\n\n' + PREFILL_QUESTION, { reply_markup: prefillKeyboard() });

    } else if (state.step === 'waiting_for') {
      state.thoughts = text;
      state.step = 'waiting_against';
      userStates.set(chatId, state);
      await ctx.reply(AGAINST_QUESTION);

    } else if (state.step === 'waiting_against') {
      state.against = text;
      state.step = 'waiting_feelings_before';
      userStates.set(chatId, state);
      await ctx.reply(FEELINGS_BEFORE_QUESTION);

    } else if (state.step === 'waiting_feelings_before') {
      state.feelingsBefore = text.trim();
      state.step = 'waiting_context';
      userStates.set(chatId, state);
      await ctx.reply(CONTEXT_QUESTION, { reply_markup: contextKeyboard() });

    } else if (state.step === 'waiting_entry_class' || state.step === 'waiting_entry_class_own') {
      // Текст вместо кнопки — это и есть «своё».
      const own = text.trim();
      if (!own) { await ctx.reply('Напиши модель входа текстом.'); return; }
      await setEntryClass(ctx, state, own);

    } else if (state.step === 'closing_errors') {
      state.closeErrors = text.trim();
      await askFeelingsAfter(ctx, state);

    } else if (state.step === 'closing_feelings') {
      state.closeFeelings = text.trim();
      await finishClose(ctx, state);

    } else if (state.step === 'closing_result') {
      state.closeResult = text;
      state.closeIdx = 0;
      state.closeResults = [];
      await askUsdForNext(ctx, state);

    } else if (state.step === 'closing_usd') {
      const usd = parseNumber(text);
      if (usd === null) {
        await ctx.reply('Не понял сумму. Введи число в долларах: 250, -180 или 0');
        return;
      }
      const prop = state.closeQueue[state.closeIdx];
      state.closeResults.push({ name: prop.name, usd: usd, risk: prop.risk });
      state.closeIdx++;
      await askUsdForNext(ctx, state);

    } else if (['waiting_asset', 'waiting_accounts', 'waiting_risk', 'waiting_grade', 'waiting_context', 'closing_select_trade'].includes(state.step)) {
      await ctx.reply('Нажми кнопку выше 👆 или /reset чтобы начать заново.');

    } else {
      // Заодно возвращаем кнопку: она приходит только вместе с сообщением,
      // и если её когда-то смахнули, иначе её не вернуть ничем кроме /start.
      await ctx.reply('Не понял. Нажми ВХОД, чтобы записать сделку, или /closetrade чтобы закрыть.',
        { reply_markup: entryKeyboard() });
    }
  } catch (err) {
    console.error('❌ Error in text handler:', err.message, err.stack);
    await ctx.reply('❌ Ошибка: ' + err.message).catch(() => {});
  }
});

/*** Кнопки ***/

bot.on('callback_query', async (ctx) => {
  // Telegram объявляет нажатие просроченным секунд через 15, а ветка ниже может
  // уйти в Apps Script, который думает и минуту — тогда пользователь видит крутилку
  // и в конце «query is too old» (07.10). Поэтому гасим крутилку сами, не дожидаясь
  // конца работы. Полторы секунды форы — чтобы быстрые ветки успели показать свою
  // подсказку («Сначала выбери сессию»): ответить на нажатие можно только один раз.
  let answered = false;
  const ack = async (text, extra) => {
    if (answered) return;
    answered = true;
    await ctx.answerCbQuery(text, extra).catch(() => {});
  };
  const ackTimer = setTimeout(() => { ack(); }, 1500);

  try {
    const chatId = ctx.chat.id;
    const data = ctx.callbackQuery.data;
    const state = userStates.get(chatId) || {};

    if (data.startsWith('asset_')) {
      if (state.step !== 'waiting_asset') {
        await ack('Этот шаг уже пройден');
        return;
      }
      state.asset = data.replace('asset_', '');
      state.symbol = symbolForPair(state.asset);

      // Съёмку запускаем сразу, как узнали актив: она идёт ~полторы минуты
      // параллельно вопросам про аккаунты и риск и успевает к записи.
      if (state.symbol && WORKER_URL) {
        state.snapshots = requestSnapshots(state.symbol, entryShotOpts(state));
        state.snapshots.catch(() => {});   // разберём при записи, здесь только чтобы не падать
      }

      state.step = 'waiting_accounts';
      const info = await fetchPropInfo();
      state.props = info.props;
      state.sizes = info.sizes;
      state.accSelected = [];
      state.accRisks = {};
      state.accRiskUsd = {};
      userStates.set(chatId, state);
      await ctx.editMessageReplyMarkup({ inline_keyboard: [] }).catch(() => {});

      const withDxy = DXY_FOR.includes(state.asset);
      await ctx.reply(state.snapshots
        ? `⏳ ${state.asset}: снимаю 1m, 5m, 1h, 4h, 1d${withDxy ? ' и DXY' : ''} — будут готовы к концу опроса.`
        : `⚠️ ${state.asset}: не знаю символ брокера, скрины придётся дослать вручную.`);

      await ctx.reply('На каких аккаунтах вошёл? (можно несколько)', {
        reply_markup: accountsKeyboard(state.props, state.accSelected)
      });

    } else if (data === 'session_change') {
      await ctx.reply('Какая сессия?', { reply_markup: sessionKeyboard() });

    } else if (data.startsWith('session_')) {
      // Сессию правим уже в записанной строке: бот считает её по часам, а войти
      // можно было раньше, чем нажал кнопку.
      const picked = data.replace('session_', '');
      if (!state.lastRow) {
        await ack('Нечего править — сделка ещё не записана');
        return;
      }
      await ctx.editMessageReplyMarkup({ inline_keyboard: [] }).catch(() => {});
      const reply = await sheetsPost({
        action: 'setCells', requestId: newRequestId(),
        row: state.lastRow, values: { C: picked }
      });
      await ctx.reply(reply && reply.success === true
        ? `✅ Сессия исправлена на ${picked}`
        : '❌ Не записалось: ' + (reply && reply.message));

    } else if (data.startsWith('accsel_')) {
      if (state.step !== 'waiting_accounts') {
        await ack('Этот шаг уже пройден');
        return;
      }
      const name = state.props[parseInt(data.split('_')[1], 10)];
      if (name) {
        const i = state.accSelected.indexOf(name);
        if (i === -1) state.accSelected.push(name); else state.accSelected.splice(i, 1);
        // сохраняем порядок как в списке пропов
        state.accSelected.sort((a, b) => state.props.indexOf(a) - state.props.indexOf(b));
        userStates.set(chatId, state);
        await ctx.editMessageReplyMarkup(accountsKeyboard(state.props, state.accSelected)).catch(() => {});
      }

    } else if (data === 'accdone') {
      if (state.step !== 'waiting_accounts') {
        await ack('Этот шаг уже пройден');
        return;
      }
      if (state.accSelected.length === 0) {
        await ack('Выбери хотя бы один аккаунт', { show_alert: true });
        return;
      }
      state.riskIdx = 0;
      await askRiskForNext(ctx, state);

    } else if (data.startsWith('prisk_')) {
      // та же клавиатура обслуживает и добор аккаунта в открытую сделку
      if (state.step === 'add_risk') {
        const addName = state.addProp;
        const addSize = (state.sizes || {})[addName];
        const picked = data.replace('prisk_', '');
        await ctx.editMessageReplyMarkup({ inline_keyboard: [] }).catch(() => {});
        if (picked === 'custom') {
          state.step = 'add_risk_custom';
          userStates.set(chatId, state);
          await ctx.reply(addSize ? `Введи риск на ${addName} в долларах:` : `Введи риск на ${addName} в %:`);
        } else {
          await finishAddAccount(ctx, state, parseFloat(picked));
        }
        return;
      }

      if (state.step !== 'waiting_risk') {
        await ack('Этот шаг уже пройден');
        return;
      }
      const value = data.replace('prisk_', '');
      const name = state.accSelected[state.riskIdx];
      const size = (state.sizes || {})[name];
      if (value === 'custom') {
        state.step = 'waiting_risk_custom';
        userStates.set(chatId, state);
        await ctx.reply(size ? `Введи риск на ${name} в долларах:` : `Введи риск на ${name} в %:`);
      } else {
        const pct = parseFloat(value);
        state.accRisks[name] = pct;
        if (size) state.accRiskUsd[name] = Math.round(size * pct / 100);
        state.riskIdx++;
        await askRiskForNext(ctx, state);
      }

    } else if (data === 'pre_before' || data === 'pre_skip' || data === 'pre_after') {
      if (state.step !== 'waiting_prefill') {
        await ack('Этот шаг уже пройден');
        return;
      }
      await ctx.editMessageReplyMarkup({ inline_keyboard: [] }).catch(() => {});
      if (data === 'pre_skip') {
        userStates.set(chatId, { step: 'idle' });
        await ctx.reply('👍 Скип. Ставь алерт на откат — он будет всегда. Ничего не записал.',
          { reply_markup: entryKeyboard() });
        return;
      }
      state.filled = data === 'pre_before' ? 'до входа' : 'после входа';
      state.step = 'waiting_for';
      userStates.set(chatId, state);
      await ctx.reply(FOR_QUESTION, { reply_markup: entryKeyboard() });

    } else if (data === 'ctx_with' || data === 'ctx_against') {
      if (state.step !== 'waiting_context') {
        await ack('Этот шаг уже пройден');
        return;
      }
      state.grade = data === 'ctx_with' ? 'По контексту' : 'Против контекста';
      state.step = 'waiting_entry_class';
      userStates.set(chatId, state);
      await ctx.editMessageReplyMarkup({ inline_keyboard: [] }).catch(() => {});
      await ctx.reply(ENTRY_CLASS_QUESTION, { reply_markup: entryClassKeyboard() });

    } else if (data.startsWith('eclass_')) {
      if (state.step !== 'waiting_entry_class') {
        await ack('Этот шаг уже пройден');
        return;
      }
      await ctx.editMessageReplyMarkup({ inline_keyboard: [] }).catch(() => {});
      if (data === 'eclass_own') {
        state.step = 'waiting_entry_class_own';
        userStates.set(chatId, state);
        await ctx.reply('Напиши модель входа:');
      } else {
        const value = ENTRY_CLASSES[parseInt(data.slice('eclass_'.length), 10)];
        if (!value) { await ack('Кнопка устарела'); return; }
        await setEntryClass(ctx, state, value);
      }

    } else if (data === 'errors_skip') {
      if (state.step !== 'closing_errors') {
        await ack('Этот шаг уже пройден');
        return;
      }
      state.closeErrors = '';
      await askFeelingsAfter(ctx, state);

    } else if (data === 'feelings_skip') {
      if (state.step !== 'closing_feelings') {
        await ack('Этот шаг уже пройден');
        return;
      }
      state.closeFeelings = '';
      await ctx.editMessageReplyMarkup({ inline_keyboard: [] }).catch(() => {});
      await finishClose(ctx, state);

    } else if (data.startsWith('close_trade_')) {
      const tradeIdx = parseInt(data.split('_')[2], 10);
      const trade = (state.openTrades || [])[tradeIdx];

      if (!trade) {
        await ctx.reply('Список устарел. Набери /closetrade заново.');
        await ack();
        return;
      }

      state.closingTrade = trade;
      state.closeQueue = trade.openProps;
      // ответы прошлого закрытия не должны попасть в это
      state.closeErrors = '';
      state.closeFeelings = '';

      const open = trade.openProps.map(p => `${p.name} (${p.risk}%)`).join(', ');
      const closed = trade.closedProps.length > 0
        ? `\n✔️ Уже закрыто: ${trade.closedProps.map(p => `${p.name} ${fmtMoney(p.usd)}`).join(', ')}`
        : '';
      const head = `✅ Закрываем: ${[trade.pair, trade.position].filter(Boolean).join(' ')} (${trade.session})\n📍 Открыта: ${trade.date} в ${trade.time}\n💼 Открыто на: ${open}${closed}`;

      // Скрины закрытия бот снимает сам — 1м, 5м и 1ч по тому же брокеру, что и вход.
      // Символ помним с открытия; если не знаем (сделка из старых или бот не на сервере),
      // работает прежний путь — просим скрин руками.
      const closeSymbol = WORKER_URL ? symbolForPair(trade.pair) : null;

      if (closeSymbol) {
        state.closeShots = requestSnapshots(closeSymbol, { tfs: CLOSE_TFS, dxy: null });
        state.closeShots.catch(() => {});
        state.closeResult = '';
        state.closeIdx = 0;
        state.closeResults = [];
        userStates.set(chatId, state);

        await ctx.reply(`${head}\n\n⏳ Скрины закрытия (1м, 5м и 1ч) снимаю сам.`);
        await askUsdForNext(ctx, state);
        await ack().catch(() => {});
        return;
      }

      state.step = 'closing_result';
      userStates.set(chatId, state);
      await ctx.reply(`${head}\n\nОтправь скрин результата:`);

    } else if (data === 'usd_skip') {
      if (state.step !== 'closing_usd') {
        await ack('Этот шаг уже пройден');
        return;
      }
      state.closeIdx++;
      await askUsdForNext(ctx, state);

    } else if (data === 'add_cancel') {
      userStates.set(chatId, { step: 'idle' });
      await ctx.editMessageReplyMarkup({ inline_keyboard: [] }).catch(() => {});
      await ctx.reply('❌ Отменено');

    } else if (data.startsWith('add_trade_')) {
      if (state.step !== 'add_select_trade') {
        await ack('Этот шаг уже пройден');
        return;
      }
      const trade = (state.addTrades || [])[Number(data.replace('add_trade_', ''))];
      if (!trade) {
        await ack('Не нашёл сделку');
        return;
      }
      const info = await fetchPropInfo();
      state.addTrade = trade;
      state.sizes = info.sizes;
      state.addFree = freeProps(trade, info.props);
      state.step = 'add_select_prop';
      userStates.set(chatId, state);
      await ctx.editMessageReplyMarkup({ inline_keyboard: [] }).catch(() => {});

      await ctx.reply(`${trade.pair} · ${trade.date} ${trade.time}\nУже стоят: ${trade.openProps.map(p => p.name).join(', ') || '—'}\n\nКакой аккаунт добавляем?`, {
        reply_markup: {
          inline_keyboard: state.addFree.map((name, i) => [{ text: name, callback_data: `add_prop_${i}` }])
            .concat([[{ text: '❌ Отмена', callback_data: 'add_cancel' }]])
        }
      });

    } else if (data.startsWith('add_prop_')) {
      if (state.step !== 'add_select_prop') {
        await ack('Этот шаг уже пройден');
        return;
      }
      const name = (state.addFree || [])[Number(data.replace('add_prop_', ''))];
      if (!name) {
        await ack('Не нашёл аккаунт');
        return;
      }
      state.addProp = name;
      state.step = 'add_risk';
      userStates.set(chatId, state);
      await ctx.editMessageReplyMarkup({ inline_keyboard: [] }).catch(() => {});

      const size = (state.sizes || {})[name];
      await ctx.reply(
        size ? `Риск на ${name} — сколько $? (аккаунт ${size.toLocaleString('ru-RU')}$)`
             : `Риск на ${name} (% от размера аккаунта)? Размер в Props не задан`,
        { reply_markup: riskKeyboard(size, name) });

    } else if (data === 'bal_cancel') {
      userStates.set(chatId, { step: 'idle' });
      await ctx.editMessageReplyMarkup({ inline_keyboard: [] }).catch(() => {});
      await ctx.reply('❌ Отменено');

    } else if (data.startsWith('bal_')) {
      if (state.step !== 'balance_pick') {
        await ack('Этот шаг уже пройден');
        return;
      }
      const props = await getProps();
      const name = props[Number(data.replace('bal_', ''))];
      if (!name) {
        await ack('Не понял проп');
        return;
      }
      state.balanceProp = name;
      state.step = 'balance_amount';
      userStates.set(chatId, state);
      await ctx.editMessageReplyMarkup({ inline_keyboard: [] }).catch(() => {});

      const was = (state.balances || {})[name];
      await ctx.reply(`${name}${was != null ? ` — сейчас ${Number(was).toLocaleString('ru-RU')}$` : ''}\n\nСколько на счёте? Напиши число, например 95439`);

    } else if (data === 'balkind_trade' || data === 'balkind_reset') {
      if (state.step !== 'balance_kind') {
        await ack('Этот шаг уже пройден');
        return;
      }
      await ctx.editMessageReplyMarkup({ inline_keyboard: [] }).catch(() => {});
      await applyBalance(ctx, state, data === 'balkind_reset');

    } else if (data === 'close_cancel') {
      userStates.set(chatId, { step: 'idle' });
      await ctx.reply('❌ Отменено');
    }

    await ack();
  } catch (err) {
    console.error('❌ Error in callback handler:', err.message, err.stack);
    await ctx.reply('❌ Ошибка: ' + err.message).catch(() => {});
    await ack();
  } finally {
    clearTimeout(ackTimer);
  }
});

/*** Сервер ***/

const app = express();
app.use(express.json());

const PORT = process.env.PORT || 3000;

app.post('/bot', (req, res) => {
  console.log('📨 Incoming update:', JSON.stringify(req.body, null, 2));
  bot.handleUpdate(req.body);
  res.sendStatus(200);
});

// При require из тестов сервер не поднимаем — только экспортируем функции
module.exports = {
  bot, sheetsPost, uploadToGoogleSheets, updateTradeResult, getOpenTrades, getStats,
  parseNumber, fmtMoney, fmtPct, fmtRR, formatStats, usdToRiskPct, detectSession, restoreStates,
  checkWorker, notifyAdmin, runCanary, maybeRunCanary, fetchPropInfo, startPropInfo,
  buildMorningDigest, redNewsToday, tfwWindow, assetsHit, loadRulesCards, riskKeyboard, isWeekendInMinsk, FIRMS,
  checkExits, computeExits, exitsText, deliverNews, remindMarket, marketLines, marketReminderText, remindReport, reportReminderText, DEFAULT_PROPS, RULES_ORDER,
  fpCalendarLine, fpEventsToday, announceFpCalendar, remindNews, reminderText,
  lookupAvoidingBad, markBadIp, wordTick, takeWord, syncWords, loadWords, wordLevel, entryKeyboard
};

// На своём сервере работаем длинным опросом (BOT_MODE=polling): Telegram не ходит
// к нам, а мы к нему — не нужны ни домен, ни сертификат, ни открытые порты.
// На Render остаётся вебхук. Одновременно включать нельзя: Telegram отдаёт
// апдейты либо туда, либо сюда, и второй экземпляр будет получать 409.
if (require.main === module) app.listen(PORT, async () => {
  const POLLING = process.env.BOT_MODE === 'polling';

  restoreStates();
  startWatchdog();

  // Список команд в синем меню рядом с полем ввода — вход должен быть первым.
  bot.telegram.setMyCommands([
    { command: 'vhod', description: '🧨 Начать вход в сделку' },
    { command: 'dobor', description: '➕ Добавить аккаунт в открытую сделку' },
    { command: 'slovo', description: '🤝 Мой уровень и план на сегодня' },
    { command: 'oshibki', description: '📉 Ошибки и выводы недели' },
    { command: 'pravila', description: '📋 За что закроют счёт или срежут выплату' },
    { command: 'closetrade', description: 'Закрыть сделку' },
    { command: 'stats', description: 'Балансы и месяц по пропам' },
    { command: 'balance', description: 'Поправить баланс пропа' },
    { command: 'shots', description: 'Дослать скрины в последнюю сделку' },
    { command: 'tv', description: 'Проверить съёмщик скринов' },
    { command: 'reset', description: 'Сбросить диалог' }
  ]).catch(error => console.error('setMyCommands:', error.message));
  startPropInfo();        // прогреваем список пропов и размеры счетов до первой кнопки

  try {
    await bot.telegram.deleteWebhook();
    console.log('🗑️ Deleted old webhook');

    if (POLLING) {
      // launch() не резолвится, пока бот жив, — поэтому без await.
      // Если опрос упал (таймаут сети, 409 от перехваченного вебхука), процесс
      // обязан умереть: express сам по себе продолжал бы слушать порт, systemd
      // считал бы сервис живым, а бот молчал бы. Restart=always поднимет заново.
      bot.launch().catch(err => {
        console.error('❌ Polling died, exiting for restart:', err.message);
        process.exit(1);
      });
      console.log('🤖 Trade Journal Bot started in polling mode');
    } else {
      const BOT_DOMAIN = process.env.RENDER_EXTERNAL_URL || 'https://trading-journal-bot-18r8.onrender.com';
      const webhookUrl = `${BOT_DOMAIN}/bot`;

      await new Promise(r => setTimeout(r, 1000));

      await bot.telegram.setWebhook(webhookUrl);
      console.log(`🤖 Trade Journal Bot webhook set to ${webhookUrl}`);

      const info = await bot.telegram.getWebhookInfo();
      console.log(`📍 Webhook info:`, JSON.stringify(info, null, 2));
    }
  } catch (err) {
    console.error('❌ Start error:', err.message);
  }

  try {
    const data = await getOpenTrades();
    console.log(`✅ Sheets ok. Props: ${(propsCache || DEFAULT_PROPS).join(', ')}. Today ${data.today}: ${data.todayTrades.length} open, всего незакрытых ${data.allTrades.length}`);
  } catch (err) {
    console.error('❌ Sheets check failed:', err.message);
  }

  console.log(`📡 Server listening on port ${PORT}`);
});

process.on('SIGINT', () => {
  process.exit(0);
});
