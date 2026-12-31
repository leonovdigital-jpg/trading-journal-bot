/*** Trade Journal — Apps Script ***/

// Новый счёт — только в КОНЕЦ списка и вместе с action addPropColumns: на позиции
// колонок завязаны формулы, план и класс входа.
var PROPS = ['Instant', '100k challenge', 'FundingPips', 'CFT', 'TFW', 'ЛД', 'FundingPips 2'];
var PROP_DEFAULT_BALANCE = {
  'Instant': 50000,
  '100k challenge': 100000,
  'FundingPips': 100000,
  'CFT': 100000,
  // The Funded Way, Rapid PRO Way (instant funded) 100k — куплен 21.11.2026
  'TFW': 100000,
  // Личный депозит, не проп: правил фирмы нет (с 15.12.2026)
  'ЛД': 248,
  // 2 Step Flex 100k на Match-Trader, куплен 29.12.2026 взамен слитого FundingPips
  'FundingPips 2': 100000
};

// Закрытые счета: их колонки и история в журнале остаются (на позиции колонок
// завязаны формулы и разметка остальных счетов), но бот их больше не предлагает
// и не показывает. 100k challenge убран по просьбе пользователя 19.11.2026, Instant — 24.12.2026,
// FundingPips — 29.12.2026 (слит гэпом UK100 после праздников).
var RETIRED_PROPS = ['100k challenge', 'Instant', 'FundingPips'];
function activeProps() {
  return PROPS.filter(function (name) { return RETIRED_PROPS.indexOf(name) === -1; });
}

var PROP_START_COL = 23;   // W
var COLS_PER_PROP = 4;     // Risk %, $, %, RR

// 13.10.2026 после «Мыслей до» вставлена колонка «Аргументы против» —
// всё, что правее, сдвинулось на одну.
var COL_AGAINST    = 6;    // F — аргументы против входа
var COL_POSITION   = 7;    // G — Long/Short (историческое: вопрос больше не задаётся)
var COL_ERRORS     = 8;    // H — ошибки после сделки / выводы
var COL_SHOT_5M    = 9;    // I — скрин входа 1-5м
var COL_SHOT_1H    = 10;   // J — остальные таймфреймы и DXY: J..O
var COL_TAKESTOP   = 16;   // P (устаревшее)
var COL_RISK_OLD   = 17;   // Q (устаревшее)
var COL_RR_OLD     = 18;   // R (устаревшее)
var COL_RESULT     = 19;   // S — скрин закрытия, 5 минут
var COL_RESULT_1H  = 20;   // T — скрин закрытия, 1 час
var COL_GRADE      = 21;   // U — класс позиции (A / A (-) / Слив; в старых строках B и C)
var COL_ACCOUNT_OLD = 22;  // V — аккаунт (историческое)

// План сделки, снятый с инструмента позиции на графике в момент входа.
// Колонки добавлены в конец, за служебными моментами закрытия: вставка в середину
// сдвинула бы весь блок пропов с формулами и историей, а выгоды от соседства с
// оценкой на это не хватает.
var PLAN_FIELDS = ['Сторона', 'Вход', 'Стоп', 'Цель', 'RR плана'];
function planCol(k) { return lastDataCol() + 1 + k; }

// Модель входа (кнопки бота или свой текст) — сразу за планом. До 20.11.2026 — «Класс входа».
var ENTRY_CLASS_TITLE = 'Модель входа';
function entryClassCol() { return planCol(PLAN_FIELDS.length); }

// Заполнял бота до входа или уже после (с 20.11.2026): «до входа» / «после входа».
var FILLED_TITLE = 'Заполнено';
function filledCol() { return entryClassCol() + 1; }

// Чувства трейдера (с 11.12.2026): «до» — вопрос при входе, «после» — при закрытии.
// Названия колонок дал пользователь. В конце, как и всё добавленное после пропов.
var FEELINGS_BEFORE_TITLE = 'Чувства до:';
var FEELINGS_AFTER_TITLE = 'Чувства после:';
function feelingsBeforeCol() { return filledCol() + 1; }
function feelingsAfterCol() { return filledCol() + 2; }

// Проверка ранних выходов (с 28.12.2026): что было бы, если держать до стопа или тейка из сетки.
// Считает и пишет бот на следующее утро (checkExits), руками не заполняется.
var WHATIF_FIELDS = ['Если бы держал', 'Если бы держал, R', 'Когда дошла', 'Лучший ход, R'];
function whatIfCol(k) { return feelingsAfterCol() + 1 + k; }

// Скрины на 1 минуте, вход и закрытие (с 29.12.2026). Снимает бот.
var SHOT_1M_TITLE = 'Скрин входа 1м';
function shot1mCol() { return whatIfCol(WHATIF_FIELDS.length); }
var CLOSE_1M_TITLE = 'Скрин закрытия 1м';
function close1mCol() { return shot1mCol() + 1; }

// «Зашёл по ТС?» — ответ кнопкой после закрытия (с 31.12.2026): «да» / «нет» / пусто.
var BY_TS_TITLE = 'По ТС';
function byTsCol() { return close1mCol() + 1; }

// Комментарий к сделке, пишется в кабинете (с 31.12.2026).
var COMMENT_TITLE = 'Комментарий';
function commentCol() { return byTsCol() + 1; }

var PROPS_SHEET = 'Props';
var STATS_SHEET = 'Статистика';
var PROPS_MAX_ROW = 50;
var BALANCES_SHEET = 'Балансы';
var BALANCES_MAX_ROW = 200;

/*** Утилиты ***/

function getTradesSheet(ss) {
  return ss.getSheetByName('Traders')
      || ss.getSheetByName('Trades')
      || ss.getSheets()[0];
}

function isEmpty(value) {
  return value === null || value === undefined || String(value).trim() === '';
}

// Ссылка на скрин или ничего. 25.09 TradingView ушёл на обслуживание, отдал вместо
// номера снимка HTML-страницу, и она целиком уехала в ячейку закрытия. Журнал —
// последний рубеж: что не похоже на короткую ссылку, в него не попадает.
function cleanLink(value) {
  if (isEmpty(value)) return '';
  var text = String(value).trim();
  if (text.length > 300) return '';
  if (/[<>\s]/.test(text)) return '';
  if (!/^https?:\/\//.test(text)) return '';
  return text;
}

function fmt(value, tz, pattern) {
  if (value instanceof Date) return Utilities.formatDate(value, tz, pattern);
  return String(value || '');
}

function totalUsdCol() {
  return PROP_START_COL + PROPS.length * COLS_PER_PROP;
}

function propCols(i) {
  var base = PROP_START_COL + i * COLS_PER_PROP;
  return { risk: base, usd: base + 1, pct: base + 2, rr: base + 3 };
}

// Момент закрытия по каждому пропу — скрытые колонки после «Итого $».
// Нужен, чтобы сделка, открытая до фиксации баланса и закрытая после, попала
// в «P&L после»: дата в колонке A — это момент открытия.
function closeCol(i) {
  return totalUsdCol() + 1 + i;
}

function lastDataCol() {
  return closeCol(PROPS.length - 1);
}

function propIndexByName(name) {
  var needle = String(name || '').trim().toLowerCase();
  for (var i = 0; i < PROPS.length; i++) {
    if (PROPS[i].toLowerCase() === needle) return i;
  }
  return -1;
}

function a1col(n) {
  var s = '';
  while (n > 0) {
    var m = (n - 1) % 26;
    s = String.fromCharCode(65 + m) + s;
    n = (n - m - 1) / 26;
  }
  return s;
}

function toNumber(value) {
  if (typeof value === 'number') return value;
  if (isEmpty(value)) return null;
  var s = String(value).replace(/\s/g, '').replace(',', '.').replace('+', '');
  var n = parseFloat(s);
  return isNaN(n) ? null : n;
}

// Сравнение, не зависящее от длины совпавшего начала: подбирать ключ по времени
// ответа не выйдет.
function sameKey(a, b) {
  if (a.length !== b.length) return false;
  var diff = 0;
  for (var i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

// null — запрос можно выполнять; иначе готовый отказ.
function checkKey(data) {
  var expected = PropertiesService.getScriptProperties().getProperty('API_KEY');
  if (!expected) return null;                       // ключ ещё не заведён — работаем как раньше
  if (sameKey(String(data.key || ''), expected)) return null;
  return createResponse(false, 'нужен ключ');
}

// Запись секрета в свойства скрипта. Адрес /exec публичен, поэтому менять ключ
// можно только зная идентификатор самой таблицы — он есть лишь у того, у кого
// есть доступ к ней.
function setSecret(ss, data) {
  if (String(data.confirm || '') !== ss.getId()) {
    return createResponse(false, 'нужен confirm с идентификатором таблицы');
  }
  var name = String(data.name || '');
  if (['API_KEY'].indexOf(name) === -1) {
    return createResponse(false, 'такое свойство менять нельзя');
  }
  PropertiesService.getScriptProperties().setProperty(name, String(data.value || ''));
  return createResponse(true, 'записано: ' + name);
}

/*** Роутер ***/

function doPost(e) {
  try {
    if (!e || !e.postData) return createResponse(false, 'No postData');

    var data = JSON.parse(e.postData.contents);
    var ss = SpreadsheetApp.getActiveSpreadsheet();

    // Веб-приложение открыто для анонимных запросов — иначе бот не смог бы писать
    // без входа в гугл. Адрес /exec лежал в публичном репозитории, то есть журнал
    // мог читать и править кто угодно. Теперь каждый запрос несёт общий ключ.
    // setSecret — единственное исключение: им ключ и заводится, и он защищён
    // идентификатором таблицы, который знает только владелец.
    if (data.action !== 'setSecret') {
      var guard = checkKey(data);
      if (guard) return guard;
    }

    var sheet = getTradesSheet(ss);
    detectArgSep(ss);

    if (!sheet) {
      var names = ss.getSheets().map(function (s) { return s.getName(); }).join(', ');
      return createResponse(false, 'Sheet not found. Available: ' + names);
    }

    Logger.log('Action: ' + (data.action || 'new trade'));

    // Идемпотентность: ответ Apps Script иногда приходит боту HTML-страницей
    // при успешно выполненной записи. Бот повторяет запрос с тем же requestId —
    // второй раз ничего не пишем, отдаём сохранённый ответ.
    var cache = CacheService.getScriptCache();
    var cacheKey = data.requestId ? 'req_' + String(data.requestId).slice(0, 200) : null;

    if (cacheKey) {
      var cached = cache.get(cacheKey);
      if (cached) {
        var prev = JSON.parse(cached);
        prev.replayed = true;
        return ContentService.createTextOutput(JSON.stringify(prev))
          .setMimeType(ContentService.MimeType.JSON);
      }
    }

    if (data.action === 'getOpenTrades') return getOpenTrades(sheet);
    if (data.action === 'getStats')      return getStats(ss, sheet);
    if (data.action === 'setBalance')    return remember(cache, cacheKey, setBalance(ss, data));
    if (data.action === 'undoBalance')   return undoBalance(ss, data);
    if (data.action === 'deletePropsRow') return deletePropsRow(ss, data);
    if (data.action === 'updateTrade')   return remember(cache, cacheKey, updateTradeResult(sheet, data));
    if (data.action === 'setup')         return runSetup(ss, sheet);
    if (data.action === 'dump')          return dumpSheet(sheet, data);
    if (data.action === 'weekly')        return weeklyTrades(ss, sheet, data);
    if (data.action === 'setSecret')     return setSecret(ss, data);
    if (data.action === 'saveReport')    return remember(cache, cacheKey, saveReport(ss, data));
    if (data.action === 'pendingReports') return pendingReports(ss);
    if (data.action === 'setRulesDigest') return setRulesDigest(data);
    if (data.action === 'getRulesDigest') return getRulesDigest();
    if (data.action === 'setFpCalendar') return setFpCalendar(data);
    if (data.action === 'setRulesCard')  return setRulesCard(ss, data);
    if (data.action === 'getRulesCards') return getRulesCards(ss);
    if (data.action === 'getFpCalendar') return getFpCalendar();
    if (data.action === 'setByTs')       return setByTs(ss, sheet, data);
    if (data.action === 'setComment')    return setComment(ss, sheet, data);
    if (data.action === 'setWord')       return setWord(ss, data);
    if (data.action === 'getWords')      return getWords(ss);
    if (data.action === 'setMistakes')   return setMistakes(ss, data);
    if (data.action === 'markReportSent') return markReportSent(ss, data);
    if (data.action === 'addPropColumns') {
      // test: прогон на копии листа «Traders тест» — без Props и «Статистики»
      if (data.test) {
        var old = ss.getSheetByName('Traders тест');
        if (old) ss.deleteSheet(old);
        return addPropColumns(ss, sheet.copyTo(ss).setName('Traders тест'), true);
      }
      return addPropColumns(ss, sheet);
    }
    if (data.action === 'dropTestSheet') {
      var t = ss.getSheetByName('Traders тест');
      if (t) ss.deleteSheet(t);
      return createResponse(true, t ? 'dropped' : 'none');
    }
    // Удаляет страховочные копии листа, сделанные перед вставкой колонок нового счёта.
    // Трогает только листы с именем «Traders копия …» — настоящий журнал не задеть.
    if (data.action === 'dropSheetCopies') {
      var dropped = [];
      ss.getSheets().forEach(function (s) {
        var n = s.getName();
        if (n.indexOf('Traders копия ') === 0 && (!data.names || data.names.indexOf(n) >= 0)) {
          ss.deleteSheet(s);
          dropped.push(n);
        }
      });
      return createResponse(true, 'dropped ' + dropped.length, { dropped: dropped,
        left: ss.getSheets().map(function (s) { return s.getName(); }) });
    }
    if (data.action === 'headers')       { buildHeaders(sheet); return createResponse(true, 'headers rebuilt'); }
    if (data.action === 'ping') {
      // sizes — размер аккаунта из Props на сейчас: бот пересчитывает риск $ → %
      var sizes = {};
      activeProps().forEach(function (name) { sizes[name] = balanceFor(ss, name, new Date()); });
      return createResponse(true, 'pong', {
        props: activeProps(),
        sizes: sizes,
        timezone: ss.getSpreadsheetTimeZone(),
        locale: ss.getSpreadsheetLocale(),
        argSep: ARG_SEP,
        maxColumns: sheet.getMaxColumns()
      });
    }
    if (data.action === 'fixDatesOnce')  return fixDatesOnce(ss, sheet);
    if (data.action === 'deleteTestRow') return deleteTestRow(sheet, data);
    if (data.action === 'setScreenshots') return remember(cache, cacheKey, setScreenshots(sheet, data));
    if (data.action === 'setWhatIf')     return setWhatIf(ss, sheet, data);
    if (data.action === 'clearCells')    return clearCells(sheet, data);
    if (data.action === 'setCells')      return setCells(sheet, data);
    if (data.action === 'addAccount')    return remember(cache, cacheKey, addAccount(sheet, data));
    if (data.action === 'addResult1hColumn') return addResult1hColumn(ss, sheet);
    if (data.action === 'addArgumentsColumn') return addArgumentsColumn(ss, sheet);
    if (data.action === 'setTimezone') {
      ss.setSpreadsheetTimeZone(data.timezone);
      return createResponse(true, 'timezone set', { timezone: ss.getSpreadsheetTimeZone() });
    }
    return remember(cache, cacheKey, addNewTrade(sheet, data));
  } catch (error) {
    Logger.log('Error: ' + error);
    return createResponse(false, error.toString() + ' | ' + (error.stack || ''));
  }
}

// Кладёт успешный ответ в кэш под requestId (6 часов) и возвращает его как есть
function remember(cache, cacheKey, output) {
  if (cacheKey) {
    var text = output.getContent();
    try {
      if (JSON.parse(text).success === true) cache.put(cacheKey, text, 21600);
    } catch (e) {}
  }
  return output;
}

function createResponse(success, message, data) {
  var response = { success: success, message: message };
  if (data) response.data = data;
  return ContentService.createTextOutput(JSON.stringify(response))
    .setMimeType(ContentService.MimeType.JSON);
}

/*** Диагностика ***/

// Удаляет строку только если пара начинается с TEST- — защита от случайного
// удаления настоящей сделки при тестировании.
function deleteTestRow(sheet, data) {
  var row = Number(data.row);
  if (!row || row < 2 || row > sheet.getLastRow()) return createResponse(false, 'bad row');

  var pair = String(sheet.getRange(row, 4).getValue());
  // Маркер ищем и в «Мыслях», и в «Аргументах против»: с 15.10 бот спрашивает
  // только аргументы, и положить метку больше некуда.
  var texts = String(sheet.getRange(row, 5).getValue()) + ' ' +
              String(sheet.getRange(row, COL_AGAINST).getValue());

  // Тестовой считаем строку с парой TEST-… или с маркером в тексте (data.match).
  // Маркер нужен, когда тест гоняется на настоящем символе: пару бот берёт из
  // кнопки, подменить её на TEST- нельзя.
  var isTest = pair.indexOf('TEST-') === 0
    || (!isEmpty(data.match) && texts.indexOf(String(data.match)) !== -1);
  if (!isTest) return createResponse(false, 'row ' + row + ' is not a test row: ' + pair);

  sheet.deleteRow(row);
  return createResponse(true, 'deleted', { row: row, pair: pair });
}

// Дозаполняет скрины таймфреймов (I–N) в уже записанной строке. Нужно, когда съёмщик
// не справился в момент записи и скрины добираются потом командой /shots.
// row: номер строки или 'last'. Занятые ячейки не трогаем, пока не передан overwrite.
// Одноразовая миграция: вставляет колонку «Скрин закрытия 1ч» сразу после скрина
// закрытия, чтобы два скрина лежали рядом. Всё правее — оценка, аккаунты и блок
// пропов — сдвигается на колонку, поэтому следом перестраиваем шапку, формулы и
// статистику. Повторный вызов ничего не делает.
// Миграция 13.10.2026: колонка «Аргументы против» сразу после «Мыслей до».
// Идемпотентна — повторный вызов ничего не делает.
function addArgumentsColumn(ss, sheet) {
  if (String(sheet.getRange(1, COL_AGAINST).getValue()).indexOf('ротив') !== -1) {
    return createResponse(true, 'уже сделано');
  }

  sheet.insertColumnAfter(COL_AGAINST - 1);          // вставляем ПОСЛЕ «Мыслей до» (E)
  buildHeaders(sheet);
  var rows = applyAllFormulas(sheet);
  formatSheet(sheet);
  var months = buildStats(ss, sheet);

  return createResponse(true, 'колонка добавлена', {
    formulas: rows, months: months, lastCol: sheet.getLastColumn()
  });
}

function addResult1hColumn(ss, sheet) {
  if (String(sheet.getRange(1, COL_RESULT_1H).getValue()).indexOf('1ч') !== -1) {
    return createResponse(true, 'уже сделано');
  }

  sheet.insertColumnAfter(COL_RESULT);
  buildHeaders(sheet);
  var rows = applyAllFormulas(sheet);
  formatSheet(sheet);
  var months = buildStats(ss, sheet);

  return createResponse(true, 'колонка добавлена', {
    formulas: rows, months: months, lastCol: sheet.getLastColumn()
  });
}

// Точечно вписать значения: { row: 54, values: { AE: -981 } }. Нужно, когда в сумме
// ошибся человек, а не бот: % и RR — формулы, они пересчитаются сами.
// Формулы не принимаем: чинить данные и чинить расчёт — разные вещи.
// Дописать проп в уже открытую сделку: вошёл сначала на одном счёте, через
// пять минут добрал на другом. Пишем только риск — доллары останутся пустыми,
// и проп считается открытым, как при обычном входе.
function addAccount(sheet, data) {
  var row = Number(data.row);
  if (!row || row < 2 || row > sheet.getLastRow()) return createResponse(false, 'bad row');

  var idx = propIndexByName(data.name);
  if (idx === -1) return createResponse(false, 'Неизвестный проп: ' + data.name);

  var risk = toNumber(data.risk);
  if (risk === null || risk <= 0) return createResponse(false, 'Некорректный риск: ' + data.risk);

  var c = propCols(idx);
  var was = sheet.getRange(row, c.risk).getValue();
  if (!isEmpty(was)) {
    return createResponse(false, PROPS[idx] + ' уже стоит в этой сделке (риск ' + was + '%)');
  }

  sheet.getRange(row, c.risk).setValue(risk);

  // колонка «Аккаунты» — текстовый список, дописываем туда же
  var listCell = sheet.getRange(row, COL_ACCOUNT_OLD);
  var list = String(listCell.getValue() || '').split(',').map(function (x) { return x.trim(); })
    .filter(function (x) { return x; });
  if (list.indexOf(PROPS[idx]) === -1) list.push(PROPS[idx]);
  listCell.setValue(list.join(', '));

  applyRowFormulas(sheet, row);

  return createResponse(true, 'account added', {
    row: row, name: PROPS[idx], risk: risk,
    pair: String(sheet.getRange(row, 4).getValue()), accounts: list
  });
}

function setCells(sheet, data) {
  var row = String(data.row) === 'last' ? sheet.getLastRow() : Number(data.row);
  if (!row || row < 2 || row > sheet.getLastRow()) return createResponse(false, 'bad row');

  var values = data.values || {};
  var written = [];

  for (var name in values) {
    var col = colIndex(name);
    if (!col) continue;
    var v = values[name];
    if (typeof v === 'string' && v.charAt(0) === '=') continue;
    var was = sheet.getRange(row, col).getValue();
    sheet.getRange(row, col).setValue(v);
    written.push({ col: name, was: was, now: v });
  }

  return createResponse(true, 'cells set', { row: row, written: written });
}

// Сделка по времени входа 'yyyyMMddHHmmss'. Строки могли сдвинуться, пока кнопка висела в чате или была
// открыта страница: сверяем время, не совпало — ищем сделку по нему. 0 — такой нет.
function tradeRow(ss, sheet, data) {
  var tz = ss.getSpreadsheetTimeZone(), last = sheet.getLastRow();
  var same = function (v) { return v instanceof Date && Utilities.formatDate(v, tz, 'yyyyMMddHHmmss') === String(data.opened); };
  var dates = last > 1 ? sheet.getRange(2, 1, last - 1, 1).getValues() : [];
  var want = Number(data.row) - 2;
  if (dates[want] && same(dates[want][0])) return want + 2;
  for (var i = 0; i < dates.length; i++) if (same(dates[i][0])) return i + 2;
  return 0;
}

// { row, opened, value: 'да' | 'нет' | '' }
function setByTs(ss, sheet, data) {
  var value = String(data.value || '').toLowerCase();
  if (['да', 'нет', ''].indexOf(value) === -1) return createResponse(false, 'нужно «да» или «нет»');
  var row = tradeRow(ss, sheet, data);
  if (!row) return createResponse(false, 'сделка не найдена');
  ensureColumns(sheet, byTsCol());
  sheet.getRange(1, byTsCol()).setValue(BY_TS_TITLE).setFontWeight('bold');
  sheet.getRange(row, byTsCol()).setValue(value);
  return createResponse(true, 'записано', { row: row, value: value });
}

// { row, opened, text } — комментарий из кабинета целиком; пустой текст его стирает.
function setComment(ss, sheet, data) {
  var row = tradeRow(ss, sheet, data);
  if (!row) return createResponse(false, 'сделка не найдена');
  var text = String(data.text || '').slice(0, 2000);
  ensureColumns(sheet, commentCol());
  sheet.getRange(1, commentCol()).setValue(COMMENT_TITLE).setFontWeight('bold');
  // Формат «текст» и апостроф не дают комментарию с «=» стать формулой, а «31.12» — датой
  sheet.getRange(row, commentCol()).setNumberFormat('@').setValue(text.replace(/^(?=[='+])/, "'"));
  return createResponse(true, 'записано', { row: row });
}

// { items: [{ row, openedAt, outcome, r, at, best }] }. openedAt сверяем с колонкой A:
// если строки в таблице сдвинулись, результат не должен попасть в чужую сделку.
function setWhatIf(ss, sheet, data) {
  var tz = ss.getSpreadsheetTimeZone(), written = [], skipped = [];
  ensureColumns(sheet, whatIfCol(WHATIF_FIELDS.length - 1));
  sheet.getRange(1, whatIfCol(0), 1, WHATIF_FIELDS.length).setValues([WHATIF_FIELDS]).setFontWeight('bold');
  (data.items || []).forEach(function (it) {
    var row = Number(it.row), opened = row > 1 && row <= sheet.getLastRow() ? sheet.getRange(row, 1).getValue() : null;
    if (!(opened instanceof Date) || Utilities.formatDate(opened, tz, "yyyy-MM-dd'T'HH:mm:ss") !== it.openedAt) {
      skipped.push(it.row);
      return;
    }
    var cell = function (v) { return v === null || v === undefined ? '' : v; };
    sheet.getRange(row, whatIfCol(0), 1, WHATIF_FIELDS.length)
      .setValues([[cell(it.outcome), cell(it.r), it.at ? new Date(Number(it.at) * 1000) : '', cell(it.best)]]);
    sheet.getRange(row, whatIfCol(2)).setNumberFormat('dd.MM.yyyy HH:mm');
    written.push(row);
  });
  return createResponse(true, 'whatif', { written: written, skipped: skipped });
}

// Точечно стереть ячейки: { row: 58, cols: ['S'] }. Нужно, когда в журнал
// всё-таки попало что-то негодное и это надо убрать, не трогая соседние колонки.
function clearCells(sheet, data) {
  var row = String(data.row) === 'last' ? sheet.getLastRow() : Number(data.row);
  if (!row || row < 2 || row > sheet.getLastRow()) return createResponse(false, 'bad row');

  var cols = data.cols || [];
  var cleared = [];
  cols.forEach(function (name) {
    var col = colIndex(name);
    if (!col) return;
    sheet.getRange(row, col).clearContent();
    cleared.push(name);
  });

  return createResponse(true, 'cleared', { row: row, cleared: cleared });
}

function colIndex(name) {
  var text = String(name).toUpperCase().replace(/[^A-Z]/g, '');
  if (!text) return 0;
  var n = 0;
  for (var i = 0; i < text.length; i++) n = n * 26 + (text.charCodeAt(i) - 64);
  return n;
}

function ensureShot1m(sheet) {
  ensureColumns(sheet, close1mCol());
  sheet.getRange(1, shot1mCol(), 1, 2).setValues([[SHOT_1M_TITLE, CLOSE_1M_TITLE]]).setFontWeight('bold');
}

function setScreenshots(sheet, data) {
  var row = String(data.row) === 'last' ? sheet.getLastRow() : Number(data.row);
  if (!row || row < 2 || row > sheet.getLastRow()) return createResponse(false, 'bad row');

  var links = data.links || {};
  if (!isEmpty(links.m1) || !isEmpty(links.close1m)) ensureShot1m(sheet);
  var cells = [[shot1mCol(), links.m1], [close1mCol(), links.close1m], [COL_SHOT_5M, links.m5], [COL_SHOT_1H, links.h1], [COL_SHOT_1H + 1, links.h4], [COL_SHOT_1H + 2, links.d1],
               [COL_SHOT_1H + 3, links.dxy1h], [COL_SHOT_1H + 4, links.dxy4h], [COL_SHOT_1H + 5, links.dxy1d],
               [COL_RESULT, links.close5m], [COL_RESULT_1H, links.close1h]];
  var written = [];
  var skipped = [];

  cells.forEach(function (cell) {
    cell[1] = cleanLink(cell[1]);
    if (isEmpty(cell[1])) return;
    if (!data.overwrite && !isEmpty(sheet.getRange(row, cell[0]).getValue())) {
      skipped.push(a1col(cell[0]));
      return;
    }
    sheet.getRange(row, cell[0]).setValue(cell[1]);
    written.push(a1col(cell[0]));
  });

  return createResponse(true, 'screenshots set', {
    row: row,
    pair: String(sheet.getRange(row, 4).getValue()),
    written: written,
    skipped: skipped
  });
}

function dumpSheet(sheet, data) {
  // data.sheet — посмотреть другой лист («Статистика», «Балансы», «Props»),
  // иначе читаем журнал сделок.
  if (data.sheet) {
    var other = sheet.getParent().getSheetByName(String(data.sheet));
    if (!other) return createResponse(false, 'нет листа ' + data.sheet);
    sheet = other;
  }
  var values = sheet.getDataRange().getValues();
  var rows = Number(data.rows || 3);
  // from — с какой строки таблицы начать (1-based). По умолчанию с шапки.
  // from: 'last' отдаёт последние rows строк — так удобно смотреть свежие сделки.
  var from = String(data.from || '') === 'last' ? Math.max(1, values.length - rows + 1)
           : Math.max(1, Number(data.from || 1));
  var width = Math.min(2000, Number(data.width || 40));   // сколько символов ячейки показывать
  var out = [];

  for (var i = from - 1; i < Math.min(values.length, from - 1 + rows + (from === 1 ? 1 : 0)); i++) {
    var row = [];
    for (var j = 0; j < values[i].length; j++) {
      var v = values[i][j];
      var type = v instanceof Date ? 'Date' : typeof v;
      row.push(a1col(j + 1) + ':' + type + ':' + String(v).slice(0, width));
    }
    out.push(row);
  }

  return createResponse(true, 'dump', {
    sheet: sheet.getName(),
    lastRow: sheet.getLastRow(),
    lastCol: sheet.getLastColumn(),
    sheets: sheet.getParent().getSheets().map(function (s) { return s.getName(); }),
    rows: out
  });
}

/*** Выгрузка недели для аналитики ***/

// Еженедельный разбор журнала запускается в облаке Claude и ничего не знает ни о
// форме таблицы, ни о порядке колонок. Поэтому разбирает строки не он, а скрипт:
// отдаём готовые объекты, которые остаются верными после любой миграции колонок.
//
//   {"action":"weekly"}                     — последние 7 суток
//   {"action":"weekly","days":14}           — последние 14
//   {"action":"weekly","from":"2026-11-01","to":"2026-11-08"}
function weeklyTrades(ss, sheet, data) {
  var tz = ss.getSpreadsheetTimeZone();
  var values = sheet.getDataRange().getValues();

  var to = data.to ? new Date(String(data.to) + 'T23:59:59') : new Date();
  var from;
  if (data.from) {
    from = new Date(String(data.from) + 'T00:00:00');
  } else {
    var days = Number(data.days || 7);
    from = new Date(to.getTime() - days * 24 * 3600 * 1000);
  }

  var trades = [];

  for (var i = 1; i < values.length; i++) {
    var row = values[i];
    if (isEmpty(row[3])) continue;                  // нет пары — строка не сделка

    var opened = row[0];
    if (!(opened instanceof Date)) continue;
    if (opened < from || opened > to) continue;

    var accounts = [];
    var closes = [];

    for (var p = 0; p < PROPS.length; p++) {
      var c = propCols(p);
      var risk = toNumber(row[c.risk - 1]);
      if (risk === null) continue;                  // на этом пропе не входил

      var closedAt = row[closeCol(p) - 1];
      var closed = closedAt instanceof Date ? closedAt : null;
      if (closed) closes.push(closed);

      accounts.push({
        prop: PROPS[p],
        riskPct: risk,
        usd: toNumber(row[c.usd - 1]),
        pct: toNumber(row[c.pct - 1]),
        rr: toNumber(row[c.rr - 1]),
        closedAt: closed ? Utilities.formatDate(closed, tz, "yyyy-MM-dd'T'HH:mm:ss") : null,
        holdMin: closed ? Math.round((closed.getTime() - opened.getTime()) / 60000) : null
      });
    }

    // R сделки — среднее по пропам: риск в процентах у них разный, а R общий.
    var rrs = [];
    for (var a = 0; a < accounts.length; a++) {
      if (accounts[a].rr !== null) rrs.push(accounts[a].rr);
    }
    var rrAvg = null;
    if (rrs.length) {
      var sum = 0;
      for (var k = 0; k < rrs.length; k++) sum += rrs[k];
      rrAvg = Math.round((sum / rrs.length) * 1000) / 1000;
    }

    var firstClose = null;
    for (var z = 0; z < closes.length; z++) {
      if (!firstClose || closes[z] < firstClose) firstClose = closes[z];
    }

    trades.push({
      row: i + 1,
      openedAt: Utilities.formatDate(opened, tz, "yyyy-MM-dd'T'HH:mm:ss"),
      day: String(row[1] || ''),
      session: String(row[2] || ''),
      pair: String(row[3]),
      thoughts: String(row[4] || ''),
      against: String(row[COL_AGAINST - 1] || ''),
      notes: String(row[COL_ERRORS - 1] || ''),
      grade: String(row[COL_GRADE - 1] || ''),
      entryClass: String(row[entryClassCol() - 1] || ''),
      filled: String(row[filledCol() - 1] || ''),
      byTs: String(row[byTsCol() - 1] || ''),
      comment: String(row[commentCol() - 1] || ''),
      shots: {
        m1: String(row[shot1mCol() - 1] || ''),
        m5: String(row[COL_SHOT_5M - 1] || ''),
        h1: String(row[COL_SHOT_1H - 1] || ''),
        h4: String(row[COL_SHOT_1H] || ''),
        d1: String(row[COL_SHOT_1H + 1] || ''),
        dxyH1: String(row[COL_SHOT_1H + 2] || ''),
        dxyH4: String(row[COL_SHOT_1H + 3] || ''),
        dxyD1: String(row[COL_SHOT_1H + 4] || ''),
        close1m: String(row[close1mCol() - 1] || ''),
        close5m: String(row[COL_RESULT - 1] || ''),
        close1h: String(row[COL_RESULT_1H - 1] || '')
      },
      // План с графика. Есть только у сделок с 06.11.2026 — раньше уровни нигде
      // не записывались, поэтому у старых строк тут пусто.
      plan: isEmpty(row[planCol(0) - 1]) ? null : {
        side: String(row[planCol(0) - 1]),
        entry: toNumber(row[planCol(1) - 1]),
        stop: toNumber(row[planCol(2) - 1]),
        target: toNumber(row[planCol(3) - 1]),
        rr: toNumber(row[planCol(4) - 1])
      },
      whatIf: isEmpty(row[whatIfCol(0) - 1]) ? null : {
        outcome: String(row[whatIfCol(0) - 1]),
        r: toNumber(row[whatIfCol(1) - 1]),
        at: row[whatIfCol(2) - 1] instanceof Date ? Utilities.formatDate(row[whatIfCol(2) - 1], tz, "yyyy-MM-dd'T'HH:mm:ss") : null,
        best: toNumber(row[whatIfCol(3) - 1])
      },
      accounts: accounts,
      totalUsd: toNumber(row[totalUsdCol() - 1]),
      rr: rrAvg,
      closedAt: firstClose ? Utilities.formatDate(firstClose, tz, "yyyy-MM-dd'T'HH:mm:ss") : null,
      holdMin: firstClose ? Math.round((firstClose.getTime() - opened.getTime()) / 60000) : null,
      open: closes.length < accounts.length
    });
  }

  return createResponse(true, 'weekly', {
    from: Utilities.formatDate(from, tz, 'yyyy-MM-dd HH:mm'),
    to: Utilities.formatDate(to, tz, 'yyyy-MM-dd HH:mm'),
    timezone: tz,
    props: PROPS,
    count: trades.length,
    trades: trades
  });
}

/*** Сводка по правилам пропов ***/

// Утром сервер сверяет правила пропов со вчерашними и пишет сюда итог по каждой
// фирме, а бот через полчаса вставляет его в утреннее сообщение.
// По свойству на фирму: предел свойства 9 КБ, а кириллица — два байта на букву,
// так что одна общая сводка на несколько фирм в него не влезла бы.
var RULES_PREFIX = 'RULESFIRM_';

function setRulesDigest(data) {
  var firm = String(data.firm || '').trim();
  var status = String(data.status || '');
  if (!firm) return createResponse(false, 'нет фирмы');
  if (['none', 'changed', 'error', 'started'].indexOf(status) === -1) return createResponse(false, 'неизвестный статус');
  var value = JSON.stringify({
    firm: firm,
    date: String(data.date || ''),
    status: status,
    text: String(data.text || '').trim().slice(0, 3500)
  });
  PropertiesService.getScriptProperties().setProperty(RULES_PREFIX + firm, value);
  return createResponse(true, 'сводка сохранена');
}

function getRulesDigest() {
  var all = PropertiesService.getScriptProperties().getProperties();
  var out = [];
  for (var k in all) {
    if (k.indexOf(RULES_PREFIX) === 0) out.push(JSON.parse(all[k]));
  }
  return createResponse(true, 'сводка', out);
}

/*** Карточки правил по счетам ***/

// Памятка «за что закроют счёт или срежут выплату» — по одной на счёт. Собирает
// сервер из официальных текстов фирм, показывает бот по кнопке «📋 Правила».
// Лежит на листе, а не в свойствах скрипта: свойство держит 9 КБ, а памятка по счёту
// с двумя наборами правил (оценка и Master) в него не влезала и обрезалась на
// самом важном — «что режет выплату».
var RULES_SHEET = 'Правила';

function ensureRulesSheet(ss) {
  var sheet = ss.getSheetByName(RULES_SHEET);
  if (sheet) return sheet;
  sheet = ss.insertSheet(RULES_SHEET);
  sheet.getRange(1, 1, 1, 5).setValues([['Счёт', 'Фирма', 'Источников', 'Собрано', 'Памятка']]).setFontWeight('bold');
  sheet.setColumnWidth(5, 800);
  sheet.setFrozenRows(1);
  return sheet;
}

function setRulesCard(ss, data) {
  var account = String(data.account || '').trim();
  var text = String(data.text || '').trim();
  if (!account || !text) return createResponse(false, 'нет счёта или текста');
  var sheet = ensureRulesSheet(ss);
  var row = [account, String(data.firm || ''), Number(data.sources || 0),
             String(data.generatedAt || new Date().toISOString()), text.slice(0, 20000)];
  var last = sheet.getLastRow();
  var names = last > 1 ? sheet.getRange(2, 1, last - 1, 1).getValues() : [];
  for (var i = 0; i < names.length; i++) {
    if (String(names[i][0]) === account) {
      sheet.getRange(i + 2, 1, 1, 5).setValues([row]);
      sheet.getRange(i + 2, 5).setWrap(true).setVerticalAlignment('top');
      return createResponse(true, 'карточка обновлена');
    }
  }
  sheet.appendRow(row);
  sheet.getRange(sheet.getLastRow(), 5).setWrap(true).setVerticalAlignment('top');
  return createResponse(true, 'карточка добавлена');
}

function getRulesCards(ss) {
  var sheet = ss.getSheetByName(RULES_SHEET);
  if (!sheet || sheet.getLastRow() < 2) return createResponse(true, 'карточки', []);
  var values = sheet.getRange(2, 1, sheet.getLastRow() - 1, 5).getValues();
  var out = [];
  for (var i = 0; i < values.length; i++) {
    if (isEmpty(values[i][0])) continue;
    out.push({ account: String(values[i][0]), firm: String(values[i][1]), sources: Number(values[i][2]),
               generatedAt: String(values[i][3]), text: String(values[i][4]) });
  }
  return createResponse(true, 'карточки', out);
}

/*** Слово дня ***/

// «Цена слова этого дня» (просьба пользователя 29.12.2026): утром он пишет боту план, вечером
// отвечает, сдержал ли слово. Одна строка на день. Бот присылает запись целиком, поэтому повтор безопасен.
var WORDS_SHEET = 'Слово дня';

function setWord(ss, data) {
  var day = String(data.day || '');
  if (!/^\d{4}-\d\d-\d\d$/.test(day)) return createResponse(false, 'нет даты');
  var sheet = ss.getSheetByName(WORDS_SHEET);
  if (!sheet) {
    sheet = ss.insertSheet(WORDS_SHEET, ss.getSheets().length);
    sheet.getRange(1, 1, 1, 5).setValues([['День', 'План на день', 'Записан', 'Сдержал слово', 'Ответил']]).setFontWeight('bold');
    sheet.setColumnWidth(2, 600);
    sheet.setFrozenRows(1);
  }
  var last = sheet.getLastRow(), at = last + 1;
  var days = last > 1 ? sheet.getRange(2, 1, last - 1, 1).getDisplayValues() : [];
  for (var i = 0; i < days.length; i++) if (days[i][0] === day) at = i + 2;
  if (data.remove) {
    if (at <= last) sheet.deleteRow(at);
    return createResponse(true, at <= last ? 'удалено' : 'такого дня нет');
  }
  // Формат «текст» не даёт дню стать датой, апостроф — плану с «=» стать формулой
  sheet.getRange(at, 1, 1, 5).setNumberFormat('@').setVerticalAlignment('top')
    .setValues([[day, String(data.text || '').slice(0, 5000).replace(/^(?=[='+])/, "'"), String(data.at || ''), String(data.kept || ''), String(data.keptAt || '')]]);
  sheet.getRange(at, 2).setWrap(true);
  return createResponse(true, 'слово записано', { row: at });
}

// «Ошибки недели» (31.12.2026): его разбор за неделю, ключ — понедельник. Запись целиком, повтор безопасен.
var MISTAKES_SHEET = 'Ошибки недели';
function setMistakes(ss, data) {
  var week = String(data.week || '');
  if (!/^\d{4}-\d\d-\d\d$/.test(week)) return createResponse(false, 'нет недели');
  var sheet = ss.getSheetByName(MISTAKES_SHEET);
  if (!sheet) {
    sheet = ss.insertSheet(MISTAKES_SHEET, ss.getSheets().length);
    sheet.getRange(1, 1, 1, 3).setValues([['Неделя с', 'Ошибки и выводы', 'Записан']]).setFontWeight('bold');
    sheet.setColumnWidth(2, 600);
    sheet.setFrozenRows(1);
  }
  var last = sheet.getLastRow(), at = last + 1;
  var weeks = last > 1 ? sheet.getRange(2, 1, last - 1, 1).getDisplayValues() : [];
  for (var i = 0; i < weeks.length; i++) if (weeks[i][0] === week) at = i + 2;
  sheet.getRange(at, 1, 1, 3).setNumberFormat('@').setVerticalAlignment('top')
    .setValues([[week, String(data.text || '').slice(0, 5000).replace(/^(?=[='+])/, "'"), String(data.at || '')]]);
  sheet.getRange(at, 2).setWrap(true);
  return createResponse(true, 'записано', { row: at });
}

function getWords(ss) {
  var sheet = ss.getSheetByName(WORDS_SHEET), out = [];
  if (sheet && sheet.getLastRow() > 1) {
    sheet.getRange(2, 1, sheet.getLastRow() - 1, 5).getDisplayValues().forEach(function (r) {
      if (r[0]) out.push({ day: r[0], text: r[1], at: r[2], kept: r[3], keptAt: r[4] });
    });
  }
  return createResponse(true, 'слова', { words: out });
}

/*** Календарь FundingPips с Мака ***/

// Календарь FundingPips закрыт от ботов и доступен только в кабинете, поэтому его
// читает скрипт в Safari на Маке пользователя, где он уже вошёл. Сюда скрипт кладёт
// итог чтения за день, а бот на сервере его забирает. status: ok — прочитано;
// logged_out — выкинуло из кабинета; vpn — включён VPN, страницу не трогали;
// blocked — защита сайта не пустила; error — что-то ещё.
function setFpCalendar(data) {
  var status = String(data.status || '');
  if (['ok', 'empty', 'logged_out', 'vpn', 'blocked', 'error'].indexOf(status) === -1) {
    return createResponse(false, 'неизвестный статус');
  }
  var payload = {
    date: String(data.date || ''),
    status: status,
    reason: String(data.reason || '').slice(0, 300),
    checkedAt: new Date().toISOString(),
    data: data.data || null
  };
  var value = JSON.stringify(payload);
  // Ячейка листа, а не свойство скрипта: свойство держит 9 КБ, а за день в календаре
  // бывают десятки строк со значками. В ячейку влезает 50 000 знаков; сначала
  // жертвуем образцом разметки — он нужен только для отладки.
  if (value.length > 45000 && payload.data) { payload.data.sample = ''; value = JSON.stringify(payload); }
  if (value.length > 45000) return createResponse(false, 'слишком большой календарь: ' + value.length);
  fpCalendarCell(true).setValue(value);
  return createResponse(true, 'календарь сохранён');
}

function fpCalendarCell(create) {
  var ss = SpreadsheetApp.getActiveSpreadsheet();
  var sheet = ss.getSheetByName('Календарь FP');
  if (!sheet) {
    if (!create) return null;
    sheet = ss.insertSheet('Календарь FP');
    sheet.getRange(1, 2).setValue('← последнее чтение календаря FundingPips с Мака (служебное)');
  }
  return sheet.getRange(1, 1);
}

function getFpCalendar() {
  var cell = fpCalendarCell(false);
  var raw = cell ? String(cell.getValue() || '') : '';
  return createResponse(true, 'календарь', raw ? JSON.parse(raw) : null);
}

/*** Почтовый ящик отчётов ***/

// Аналитика считается в облаке Claude, а доставляет её в телеграм бот на сервере:
// сам скрипт в интернет ходить не может — для UrlFetchApp нужна авторизация
// владельца через браузер, а лишних кликов в этой системе быть не должно.
// Поэтому облако кладёт отчёт сюда, а бот забирает его и отмечает отправленным.
var REPORTS_SHEET = 'Аналитика';

function ensureReportsSheet(ss) {
  var sheet = ss.getSheetByName(REPORTS_SHEET);
  if (sheet) return sheet;

  sheet = ss.insertSheet(REPORTS_SHEET);
  sheet.getRange(1, 1, 1, 5)
    .setValues([['Создан', 'Период с', 'Период по', 'Отчёт', 'Отправлен']])
    .setFontWeight('bold');
  sheet.setColumnWidth(4, 700);
  sheet.setFrozenRows(1);
  return sheet;
}

function saveReport(ss, data) {
  var text = String(data.text || '').trim();
  if (!text) return createResponse(false, 'пустой отчёт');

  var sheet = ensureReportsSheet(ss);
  sheet.appendRow([new Date(), String(data.from || ''), String(data.to || ''), text, '']);
  var row = sheet.getLastRow();
  sheet.getRange(row, 4).setWrap(true).setVerticalAlignment('top');

  return createResponse(true, 'отчёт сохранён', { row: row });
}

function pendingReports(ss) {
  var sheet = ss.getSheetByName(REPORTS_SHEET);
  if (!sheet || sheet.getLastRow() < 2) return createResponse(true, 'нет отчётов', { reports: [] });

  var values = sheet.getRange(2, 1, sheet.getLastRow() - 1, 5).getValues();
  var out = [];
  for (var i = 0; i < values.length; i++) {
    if (!isEmpty(values[i][4])) continue;            // уже отправлен
    if (isEmpty(values[i][3])) continue;
    out.push({ row: i + 2, from: String(values[i][1]), to: String(values[i][2]), text: String(values[i][3]) });
  }
  return createResponse(true, 'отчёты', { reports: out });
}

function markReportSent(ss, data) {
  var sheet = ss.getSheetByName(REPORTS_SHEET);
  var row = Number(data.row || 0);
  if (!sheet || row < 2) return createResponse(false, 'нет такой строки');
  sheet.getRange(row, 5).setValue(new Date());
  return createResponse(true, 'отмечен отправленным');
}

/*** Балансы пропов ***/

function ensurePropsSheet(ss) {
  var sheet = ss.getSheetByName(PROPS_SHEET);

  if (!sheet) {
    sheet = ss.insertSheet(PROPS_SHEET);
  }

  if (sheet.getLastRow() < 2) {
    sheet.getRange('A1:C1').setValues([['Проп', 'Баланс', 'Действует с']]);
    var rows = PROPS.map(function (name) {
      return [name, PROP_DEFAULT_BALANCE[name] || 0, new Date(2026, 0, 1)];
    });
    sheet.getRange(2, 1, rows.length, 3).setValues(rows);
  } else {
    // добиваем пропы, которых ещё нет
    var existing = sheet.getRange(2, 1, sheet.getLastRow() - 1, 1).getValues()
      .map(function (r) { return String(r[0]).trim().toLowerCase(); });

    PROPS.forEach(function (name) {
      if (existing.indexOf(name.toLowerCase()) === -1) {
        sheet.appendRow([name, PROP_DEFAULT_BALANCE[name] || 0, new Date(2026, 0, 1)]);
      }
    });
  }

  sheet.getRange('A1:C1').setFontWeight('bold').setBackground('#37474F').setFontColor('white');
  sheet.getRange(2, 2, PROPS_MAX_ROW, 1).setNumberFormat('#,##0');
  sheet.getRange(2, 3, PROPS_MAX_ROW, 1).setNumberFormat('dd.MM.yyyy');
  sheet.setColumnWidth(1, 160);
  sheet.setColumnWidth(3, 120);

  // сортировка по дате — от неё зависит поиск «последнего действующего баланса»
  if (sheet.getLastRow() > 2) {
    sheet.getRange(2, 1, sheet.getLastRow() - 1, 3).sort([{ column: 1 }, { column: 3 }]);
  }

  return sheet;
}

// Баланс пропа, действующий на дату: последняя строка Props с «Действует с» <= date
function balanceInfoFor(ss, propName, date) {
  var sheet = ss.getSheetByName(PROPS_SHEET);
  if (!sheet || sheet.getLastRow() < 2) return { balance: null, from: null };

  var values = sheet.getRange(2, 1, sheet.getLastRow() - 1, 3).getValues();
  var when = (date instanceof Date) ? date : new Date();
  var best = null;
  var bestDate = null;

  for (var i = 0; i < values.length; i++) {
    if (String(values[i][0]).trim().toLowerCase() !== String(propName).trim().toLowerCase()) continue;

    var from = values[i][2];
    if (!(from instanceof Date)) continue;
    if (from > when) continue;

    if (!bestDate || from > bestDate) {
      bestDate = from;
      best = Number(values[i][1]);
    }
  }

  return { balance: best, from: bestDate };
}

function balanceFor(ss, propName, date) {
  return balanceInfoFor(ss, propName, date).balance;
}

/*** Фактический баланс — лист «Балансы» ***/
// Props = РАЗМЕР аккаунта (база для %), меняется только при смене аккаунта.
// «Балансы» = фиксации фактического баланса с точным временем (/balance в боте).
// Текущий баланс = последняя фиксация + сумма $ по сделкам, ЗАКРЫТЫМ после неё
// (момент закрытия — closeCol; если его нет, берётся дата открытия из A).

function ensureBalancesSheet(ss) {
  var sheet = ss.getSheetByName(BALANCES_SHEET);
  if (!sheet) {
    sheet = ss.insertSheet(BALANCES_SHEET);
    sheet.setColumnWidth(1, 160);
    sheet.setColumnWidth(3, 160);
  }
  // D — изменение баланса, которое НЕ является результатом торговли: сброс счёта
  // после пройденной фазы, выплата, доливка. Такие суммы вычитаются из P&L,
  // иначе сброс 107 550 → 100 000 выглядел бы как минус 7 550 за месяц.
  sheet.getRange('A1:D1').setValues([['Проп', 'Баланс', 'Зафиксирован', 'Корректировка $']])
    .setFontWeight('bold').setBackground('#37474F').setFontColor('white');
  sheet.setColumnWidth(4, 150);
  sheet.getRange(2, 2, BALANCES_MAX_ROW, 1).setNumberFormat('#,##0.00');
  sheet.getRange(2, 3, BALANCES_MAX_ROW, 1).setNumberFormat('dd.MM.yyyy HH:mm');
  sheet.getRange(2, 4, BALANCES_MAX_ROW, 1).setNumberFormat('+#,##0.00" $";-#,##0.00" $";""');
  return sheet;
}

// Сумма не торговых изменений баланса в промежутке (after, until].
// Границы такие же, как у balanceAt: фиксация ровно в момент `after` уже учтена
// в балансе на этот момент, поэтому строго больше.
function adjustSumBetween(ss, propName, after, until) {
  var sheet = ss.getSheetByName(BALANCES_SHEET);
  if (!sheet || sheet.getLastRow() < 2) return 0;

  var values = sheet.getRange(2, 1, sheet.getLastRow() - 1, 4).getValues();
  var sum = 0;
  for (var i = 0; i < values.length; i++) {
    if (String(values[i][0]).trim().toLowerCase() !== String(propName).trim().toLowerCase()) continue;
    var at = values[i][2];
    if (!(at instanceof Date) || at <= after || at > until) continue;
    sum += toNumber(values[i][3]) || 0;
  }
  return sum;
}

// Последняя фиксация баланса пропа не позже момента `when`
function balanceSnapshotFor(ss, propName, when) {
  var sheet = ss.getSheetByName(BALANCES_SHEET);
  if (!sheet || sheet.getLastRow() < 2) return null;

  var values = sheet.getRange(2, 1, sheet.getLastRow() - 1, 3).getValues();
  var best = null;

  for (var i = 0; i < values.length; i++) {
    if (String(values[i][0]).trim().toLowerCase() !== String(propName).trim().toLowerCase()) continue;
    var at = values[i][2];
    if (!(at instanceof Date) || at > when) continue;
    if (!best || at > best.at) best = { balance: Number(values[i][1]), at: at };
  }
  return best;
}

// /balance: фиксирует фактический баланс на текущий момент (или data.at — ISO-строка).
//
// data.neutral === true — баланс изменился НЕ из-за торговли (сброс после фазы,
// выплата, доливка). Тогда разница между новым балансом и тем, что было секунду
// назад, пишется в колонку «Корректировка $» и вычитается из P&L. Без этого
// сброс 107 550 → 100 000 съел бы весь плюс месяца.
// data.adjust — та же поправка, но заданная вручную, если считать надо не от текущего.
function setBalance(ss, data) {
  var idx = propIndexByName(data.name);
  if (idx === -1) return createResponse(false, 'Неизвестный проп: ' + data.name);

  var balance = toNumber(data.balance);
  if (balance === null || balance <= 0) return createResponse(false, 'Некорректный баланс: ' + data.balance);

  var at = data.at ? new Date(data.at) : new Date();
  if (isNaN(at.getTime())) return createResponse(false, 'Некорректное время: ' + data.at);

  var adjust = toNumber(data.adjust);
  var was = null;
  if (adjust === null && data.neutral === true) {
    var trades = getTradesSheet(ss).getDataRange().getValues();
    was = balanceAt(ss, trades, idx, at);
    if (was === null) return createResponse(false, 'не смог посчитать баланс до сброса');
    adjust = balance - was;
  }

  var sheet = ensureBalancesSheet(ss);
  sheet.appendRow([PROPS[idx], balance, at, adjust === null ? '' : adjust]);
  sheet.getRange(sheet.getLastRow(), 3).setNumberFormat('dd.MM.yyyy HH:mm');

  var tz = ss.getSpreadsheetTimeZone();
  return createResponse(true, 'Balance set', {
    name: PROPS[idx],
    balance: balance,
    was: was,
    adjust: adjust,
    at: Utilities.formatDate(at, tz, 'dd.MM.yyyy HH:mm')
  });
}

// Откат: удаляет последнюю фиксацию пропа
function undoBalance(ss, data) {
  var idx = propIndexByName(data.name);
  if (idx === -1) return createResponse(false, 'Неизвестный проп: ' + data.name);

  var sheet = ss.getSheetByName(BALANCES_SHEET);
  if (!sheet || sheet.getLastRow() < 2) return createResponse(false, 'no snapshots');

  var values = sheet.getRange(2, 1, sheet.getLastRow() - 1, 3).getValues();
  var bestRow = -1, bestAt = null;
  for (var i = 0; i < values.length; i++) {
    if (String(values[i][0]).trim().toLowerCase() !== PROPS[idx].toLowerCase()) continue;
    if (values[i][2] instanceof Date && (!bestAt || values[i][2] > bestAt)) { bestAt = values[i][2]; bestRow = i + 2; }
  }
  if (bestRow === -1) return createResponse(false, 'no snapshots for ' + PROPS[idx]);

  sheet.deleteRow(bestRow);
  return createResponse(true, 'deleted', { name: PROPS[idx], row: bestRow });
}

// Служебное: удалить строку Props (размер аккаунта) по пропу и дате yyyy-MM-dd
function deletePropsRow(ss, data) {
  var idx = propIndexByName(data.name);
  if (idx === -1) return createResponse(false, 'Неизвестный проп: ' + data.name);

  var sheet = ss.getSheetByName(PROPS_SHEET);
  var tz = ss.getSpreadsheetTimeZone();
  var values = sheet.getRange(2, 1, sheet.getLastRow() - 1, 3).getValues();

  for (var i = values.length - 1; i >= 0; i--) {
    var sameProp = String(values[i][0]).trim().toLowerCase() === PROPS[idx].toLowerCase();
    var sameDate = values[i][2] instanceof Date && Utilities.formatDate(values[i][2], tz, 'yyyy-MM-dd') === String(data.date);
    if (sameProp && sameDate) {
      sheet.deleteRow(i + 2);
      return createResponse(true, 'deleted', { name: PROPS[idx], date: data.date });
    }
  }
  return createResponse(false, 'row not found');
}

/*** Сводка для /stats в боте ***/

// Баланс пропа на момент `when`: последняя фиксация не позже него + $ сделок,
// закрытых после фиксации и не позже `when`. Без фиксаций — размер аккаунта
// с даты «Действует с». Момент закрытия — closeCol, у старых строк — дата открытия.
function balanceAt(ss, values, p, when) {
  var size = balanceInfoFor(ss, PROPS[p], when);
  var snap = balanceSnapshotFor(ss, PROPS[p], when);
  var base = snap ? snap.balance : size.balance;
  var since = snap ? snap.at : size.from;
  if (base === null || !since) return null;

  var c = propCols(p);
  var sum = 0;

  for (var i = 1; i < values.length; i++) {
    var date = values[i][0];
    if (!(date instanceof Date) || isEmpty(values[i][3])) continue;
    if (isEmpty(values[i][c.risk - 1]) || isEmpty(values[i][c.usd - 1])) continue;

    var closedRaw = values[i][closeCol(p) - 1];
    var closedAt = closedRaw instanceof Date ? closedRaw : date;
    if (closedAt > when) continue;
    if (snap ? closedAt > since : closedAt >= since) sum += toNumber(values[i][c.usd - 1]) || 0;
  }

  return base + sum;
}

// Месяц считается ОТ БАЛАНСА: текущий − баланс на 1-е число. Сумма $ по сделкам
// журнала для этого не используется — журнал может быть неполным, счёт — нет.
function getStats(ss, sheet) {
  var tz = ss.getSpreadsheetTimeZone();
  var now = new Date();
  var monthKey = Utilities.formatDate(now, tz, 'yyyy-MM');
  var monthStart = Utilities.parseDate(monthKey + '-01 00:00:00', tz, 'yyyy-MM-dd HH:mm:ss');
  var values = sheet.getDataRange().getValues();
  var props = [];

  for (var p = 0; p < PROPS.length; p++) {
    if (RETIRED_PROPS.indexOf(PROPS[p]) !== -1) continue;
    var c = propCols(p);
    var size = balanceInfoFor(ss, PROPS[p], now);
    var snap = balanceSnapshotFor(ss, PROPS[p], now);
    var current = balanceAt(ss, values, p, now);
    var atMonthStart = balanceAt(ss, values, p, monthStart);

    var stat = {
      name: PROPS[p],
      accountSize: size.balance,
      snapshotBalance: snap ? snap.balance : null,
      snapshotAt: snap ? Utilities.formatDate(snap.at, tz, 'dd.MM.yyyy HH:mm') : null,
      pnlSince: (current !== null && snap) ? current - snap.balance : 0,
      currentBalance: current,
      monthStartBalance: atMonthStart,
      // из месяца вычитаем сбросы и выплаты — они не результат торговли
      monthUsd: (current !== null && atMonthStart !== null)
        ? current - atMonthStart - adjustSumBetween(ss, PROPS[p], monthStart, now)
        : null,
      monthPct: null,
      monthTrades: 0,
      monthWins: 0,
      open: 0
    };

    if (stat.monthUsd !== null && size.balance) stat.monthPct = stat.monthUsd / size.balance * 100;

    // счётчики сделок — из журнала (по дате открытия)
    for (var i = 1; i < values.length; i++) {
      var date = values[i][0];
      if (!(date instanceof Date) || isEmpty(values[i][3]) || isEmpty(values[i][c.risk - 1])) continue;

      var usd = values[i][c.usd - 1];
      if (isEmpty(usd)) { stat.open++; continue; }

      if (Utilities.formatDate(date, tz, 'yyyy-MM') === monthKey) {
        stat.monthTrades++;
        if ((toNumber(usd) || 0) > 0) stat.monthWins++;
      }
    }

    props.push(stat);
  }

  return createResponse(true, 'stats', { month: monthKey, props: props });
}

/*** Формулы ***/

// Apps Script ставит формулы в локали таблицы: в ru_RU аргументы разделяются «;»,
// а «,» — десятичный разделитель (=SUM(1,2) даёт 1.2). Формулы ниже пишутся
// с запятыми и без десятичных дробей, а loc() подставляет нужный разделитель.
var ARG_SEP = ',';

function detectArgSep(ss) {
  var locale = String(ss.getSpreadsheetLocale() || 'en').toLowerCase();
  var semicolonLocales = /^(ru|be|uk|de|fr|es|it|pl|pt|nl|tr|cs|sk|hu|ro|bg|sv|da|fi|no|nb|el|hr|sl|sr|lt|lv|et|id|vi)/;
  ARG_SEP = semicolonLocales.test(locale) ? ';' : ',';
  return ARG_SEP;
}

function loc(formula) {
  return ARG_SEP === ',' ? formula : formula.split(',').join(ARG_SEP);
}

function pctFormula(row, propIndex) {
  var c = propCols(propIndex);
  var usd = '$' + a1col(c.usd) + row;
  var name = PROPS[propIndex].replace(/"/g, '""');

  // баланс = строка Props этого пропа с максимальной датой «Действует с» <= даты сделки.
  // MAXIFS + SUMIFS не зависят от порядка строк в Props (в отличие от LOOKUP).
  var P = PROPS_SHEET + '!';
  var effDate = 'MAXIFS(' + P + '$C:$C,' + P + '$A:$A,"' + name + '",' + P + '$C:$C,"<="&$A' + row + ')';
  var balance = 'SUMIFS(' + P + '$B:$B,' + P + '$A:$A,"' + name + '",' + P + '$C:$C,' + effDate + ')';

  return loc('=IF(' + usd + '="","",IFERROR(' + usd + '/' + balance + '*100,""))');
}

function rrFormula(row, propIndex) {
  var c = propCols(propIndex);
  var pct = '$' + a1col(c.pct) + row;
  var risk = '$' + a1col(c.risk) + row;

  return loc('=IF(OR(' + pct + '="",' + risk + '="",' + risk + '=0),"",' + pct + '/' + risk + ')');
}

function totalFormula(row) {
  var refs = PROPS.map(function (_, i) {
    return '$' + a1col(propCols(i).usd) + row;
  }).join(',');

  return loc('=IF(COUNT(' + refs + ')=0,"",SUM(' + refs + '))');
}

// План сделки: сторона, вход, стоп, цель и RR. Плана может не быть — инструмент
// позиции на графике не нарисован, — тогда просто ничего не пишем.
function writePlan(sheet, row, plan) {
  if (!plan || !plan.entry) return false;

  ensureColumns(sheet, planCol(PLAN_FIELDS.length - 1));
  sheet.getRange(1, planCol(0), 1, PLAN_FIELDS.length).setValues([PLAN_FIELDS]).setFontWeight('bold');
  sheet.getRange(row, planCol(0), 1, PLAN_FIELDS.length).setValues([[
    plan.kind === 'short' ? 'Short' : 'Long',
    toNumber(plan.entry),
    toNumber(plan.stop),
    toNumber(plan.target),
    toNumber(plan.rr)
  ]]);
  return true;
}

function applyRowFormulas(sheet, row) {
  for (var i = 0; i < PROPS.length; i++) {
    var c = propCols(i);
    sheet.getRange(row, c.pct).setFormula(pctFormula(row, i));
    sheet.getRange(row, c.rr).setFormula(rrFormula(row, i));
  }
  sheet.getRange(row, totalUsdCol()).setFormula(totalFormula(row));
}

/*** Чтение открытых сделок ***/

function getOpenTrades(sheet) {
  var tz = sheet.getParent().getSpreadsheetTimeZone();
  var values = sheet.getDataRange().getValues();
  var openTrades = [];

  for (var i = 1; i < values.length; i++) {
    var pair = values[i][3];
    if (isEmpty(pair)) continue;

    var openProps = [];
    var closedProps = [];

    for (var p = 0; p < PROPS.length; p++) {
      var c = propCols(p);
      var risk = values[i][c.risk - 1];
      var usd  = values[i][c.usd - 1];

      if (isEmpty(risk)) continue;

      if (isEmpty(usd)) {
        openProps.push({ name: PROPS[p], risk: toNumber(risk) });
      } else {
        closedProps.push({ name: PROPS[p], risk: toNumber(risk), usd: toNumber(usd) });
      }
    }

    if (openProps.length === 0) continue;

    var dateTime = values[i][0];

    openTrades.push({
      row: i + 1,
      pair: String(pair),
      session: String(values[i][2] || ''),
      position: String(values[i][COL_POSITION - 1] || ''),
      openProps: openProps,
      closedProps: closedProps,
      date: fmt(dateTime, tz, 'dd.MM.yyyy'),
      time: fmt(dateTime, tz, 'HH:mm'),
      dateTime: fmt(dateTime, tz, 'dd.MM.yyyy, HH:mm:ss')
    });
  }

  return ContentService.createTextOutput(JSON.stringify({
    success: true,
    sheet: sheet.getName(),
    props: activeProps(),
    today: Utilities.formatDate(new Date(), tz, 'dd.MM.yyyy'),
    trades: openTrades
  })).setMimeType(ContentService.MimeType.JSON);
}

/*** Новая сделка ***/

function addNewTrade(sheet, data) {
  var now = new Date();

  // старый бот присылал скрин 1-5m в поле rating; новый — screenshot5m, а grade = оценка
  var shot5m = data.screenshot5m || (/^https?:/.test(String(data.rating || '')) ? data.rating : '');
  var grade = /^https?:/.test(String(data.rating || '')) ? '' : (data.grade || data.rating || '');

  var row = [
    now,
    data.day || '',
    data.session || '',
    data.pair || '',
    data.thoughts || '',
    data.against || '',
    data.position || '',
    data.errors || '',
    cleanLink(shot5m),
    cleanLink(data.screenshot1h),
    cleanLink(data.screenshot4h),
    cleanLink(data.screenshot1d),
    cleanLink(data.dxySmt1),
    cleanLink(data.dxySmt4),
    cleanLink(data.dxySmt1d)
  ];

  sheet.appendRow(row);
  var lastRow = sheet.getLastRow();

  sheet.getRange(lastRow, 1).setValue(now).setNumberFormat('dd.MM.yyyy, HH:mm:ss');
  if (grade) sheet.getRange(lastRow, COL_GRADE).setValue(grade);

  var accounts = data.accounts || [];

  // обратная совместимость со старым форматом { account, risk }
  if (accounts.length === 0 && data.account) {
    accounts = [{ name: data.account, risk: data.risk }];
  }

  var written = [];

  accounts.forEach(function (acc) {
    var idx = propIndexByName(acc.name);
    if (idx === -1) return;

    var c = propCols(idx);
    var risk = toNumber(acc.risk);
    sheet.getRange(lastRow, c.risk).setValue(risk === null ? '' : risk);
    written.push(PROPS[idx]);
  });

  if (written.length > 0) {
    sheet.getRange(lastRow, COL_ACCOUNT_OLD).setValue(written.join(', '));
  }

  writePlan(sheet, lastRow, data.plan);
  if (data.entryClass) {
    ensureColumns(sheet, entryClassCol());
    sheet.getRange(1, entryClassCol()).setValue(ENTRY_CLASS_TITLE).setFontWeight('bold');
    sheet.getRange(lastRow, entryClassCol()).setValue(String(data.entryClass));
  }
  if (data.filled) {
    ensureColumns(sheet, filledCol());
    sheet.getRange(1, filledCol()).setValue(FILLED_TITLE).setFontWeight('bold');
    sheet.getRange(lastRow, filledCol()).setValue(String(data.filled));
  }
  if (!isEmpty(data.feelingsBefore)) {
    ensureColumns(sheet, whatIfCol(WHATIF_FIELDS.length - 1));
    sheet.getRange(1, feelingsBeforeCol()).setValue(FEELINGS_BEFORE_TITLE).setFontWeight('bold');
    sheet.getRange(lastRow, feelingsBeforeCol()).setValue(String(data.feelingsBefore));
  }
  var shot1m = cleanLink(data.screenshot1m);
  if (shot1m) {
    ensureShot1m(sheet);
    sheet.getRange(lastRow, shot1mCol()).setValue(shot1m);
  }
  applyRowFormulas(sheet, lastRow);

  return createResponse(true, 'Trade added', { row: lastRow, accounts: written });
}

/*** Закрытие сделки ***/

function updateTradeResult(sheet, data) {
  var values = sheet.getDataRange().getValues();
  var rowIndex = -1;

  if (data.row) {
    var i = Number(data.row) - 1;
    if (i >= 1 && i < values.length && String(values[i][3]) == String(data.pair)) rowIndex = i;
  }

  if (rowIndex === -1) {
    for (var j = values.length - 1; j >= 1; j--) {
      if (String(values[j][3]) == String(data.pair)) { rowIndex = j; break; }
    }
  }

  if (rowIndex === -1) return createResponse(false, 'Trade not found');

  var row = rowIndex + 1;

  if (cleanLink(data.result)) {
    sheet.getRange(row, COL_RESULT).setValue(cleanLink(data.result));
  }

  if (cleanLink(data.result1h)) {
    sheet.getRange(row, COL_RESULT_1H).setValue(cleanLink(data.result1h));
  }

  if (cleanLink(data.result1m)) {
    ensureShot1m(sheet);
    sheet.getRange(row, close1mCol()).setValue(cleanLink(data.result1m));
  }

  // выводы по сделке: при закрытии по частям дописываем, а не затираем
  if (!isEmpty(data.errors)) {
    var prevErrors = values[rowIndex][COL_ERRORS - 1];
    sheet.getRange(row, COL_ERRORS).setValue(isEmpty(prevErrors) ? data.errors : prevErrors + ' | ' + data.errors);
  }

  // чувства после закрытия: так же — при закрытии по частям дописываем через « | »
  if (!isEmpty(data.feelingsAfter)) {
    ensureColumns(sheet, whatIfCol(WHATIF_FIELDS.length - 1));
    sheet.getRange(1, feelingsAfterCol()).setValue(FEELINGS_AFTER_TITLE).setFontWeight('bold');
  sheet.getRange(1, whatIfCol(0), 1, WHATIF_FIELDS.length).setValues([WHATIF_FIELDS]).setFontWeight('bold');
    var fCell = sheet.getRange(row, feelingsAfterCol());
    var prevFeel = fCell.getValue();
    fCell.setValue(isEmpty(prevFeel) ? String(data.feelingsAfter) : prevFeel + ' | ' + data.feelingsAfter);
  }

  var results = data.results || [];
  var written = [];

  results.forEach(function (res) {
    var idx = propIndexByName(res.name);
    if (idx === -1) return;

    var usd = toNumber(res.usd);
    if (usd === null) return;

    var c = propCols(idx);
    sheet.getRange(row, c.usd).setValue(usd);
    sheet.getRange(row, closeCol(idx)).setValue(new Date());

    if (!isEmpty(res.risk) && isEmpty(values[rowIndex][c.risk - 1])) {
      sheet.getRange(row, c.risk).setValue(toNumber(res.risk));
    }

    written.push(PROPS[idx] + ': ' + usd + '$');
  });

  applyRowFormulas(sheet, row);
  SpreadsheetApp.flush();

  // читаем обратно посчитанные % и RR, чтобы бот показал их в подтверждении
  var report = [];
  results.forEach(function (res) {
    var idx = propIndexByName(res.name);
    if (idx === -1) return;
    var c = propCols(idx);
    report.push({
      name: PROPS[idx],
      usd: sheet.getRange(row, c.usd).getValue(),
      pct: sheet.getRange(row, c.pct).getValue(),
      rr: sheet.getRange(row, c.rr).getValue()
    });
  });

  return createResponse(true, 'Trade updated', { row: row, written: written, report: report });
}

/*** Перестройка таблицы ***/

function runSetup(ss, sheet) {
  var log = [];

  ensurePropsSheet(ss);
  ensureBalancesSheet(ss);
  log.push('Props/Балансы: ok');

  log.push('Даты: ' + normalizeDates(ss, sheet) + ' строк пересчитано, пояс ' + ss.getSpreadsheetTimeZone());

  buildHeaders(sheet);
  log.push('Заголовки: ok');

  var migration = migrateLegacy(ss, sheet);
  log.push('Миграция: перенесено ' + migration.migrated + ', без пропа ' + migration.unattributed.length);

  var rows = applyAllFormulas(sheet);
  log.push('Формулы: ' + rows + ' строк');

  formatSheet(sheet);
  log.push('Форматирование: ok');

  var months = buildStats(ss, sheet);
  log.push('Статистика: ' + months + ' месяцев');

  // пустой лист из первой версии бота больше не нужен
  var legacy = ss.getSheetByName('Analytics');
  if (legacy && legacy.getLastRow() <= 1) {
    ss.deleteSheet(legacy);
    log.push('Analytics: удалён');
  }

  return createResponse(true, 'Setup complete', {
    log: log,
    unattributed: migration.unattributed,
    skipped: migration.skipped
  });
}

var TARGET_TZ = 'Europe/Minsk';

// Старые строки бот писал текстом через toLocaleString на сервере (UTC), а Sheets
// распарсил их как время в часовом поясе таблицы (America/Los_Angeles). Стенные
// часы в ячейке = UTC. Переводим каждую ячейку в настоящий момент времени и
// переключаем таблицу на Минск. Выполняется один раз: пока таблица не в TARGET_TZ.
function normalizeDates(ss, sheet) {
  var currentTz = ss.getSpreadsheetTimeZone();
  var lastRow = sheet.getLastRow();

  // заголовок «1-5» Sheets превратил в дату 1 мая
  sheet.getRange('H1').setNumberFormat('@').setValue('1-5');

  if (lastRow < 2) {
    if (currentTz !== TARGET_TZ) ss.setSpreadsheetTimeZone(TARGET_TZ);
    return 0;
  }

  var range = sheet.getRange(2, 1, lastRow - 1, 1);
  var values = range.getValues();
  var changed = 0;

  if (currentTz !== TARGET_TZ) {
    for (var i = 0; i < values.length; i++) {
      var v = values[i][0];
      var wall = null;

      if (v instanceof Date) {
        wall = Utilities.formatDate(v, currentTz, 'yyyy-MM-dd HH:mm:ss');
      } else if (!isEmpty(v)) {
        var t = String(v).match(/^(\d{1,2})\.(\d{1,2})\.(\d{4})[,\s]+(\d{1,2}):(\d{2})(?::(\d{2}))?$/);
        if (t) {
          wall = t[3] + '-' + ('0' + t[2]).slice(-2) + '-' + ('0' + t[1]).slice(-2) +
            ' ' + ('0' + t[4]).slice(-2) + ':' + t[5] + ':' + (t[6] || '00');
        }
      }

      if (!wall) continue;

      var m = wall.match(/^(\d{4})-(\d{2})-(\d{2}) (\d{2}):(\d{2}):(\d{2})$/);
      values[i][0] = new Date(Date.UTC(
        Number(m[1]), Number(m[2]) - 1, Number(m[3]),
        Number(m[4]), Number(m[5]), Number(m[6])
      ));
      changed++;
    }

    if (changed > 0) range.setValues(values);
    ss.setSpreadsheetTimeZone(TARGET_TZ);
  }

  range.setNumberFormat('dd.MM.yyyy, HH:mm:ss');
  return changed;
}

// Одноразовая коррекция после первого прогона normalizeDates: серийные значения
// были посчитаны ещё в поясе America/Los_Angeles, а пояс переключился на Минск
// в том же батче. Стенные часы ячейки сейчас = LA-время нужного момента.
// Защита от повторного запуска — флаг в ScriptProperties.
function fixDatesOnce(ss, sheet) {
  var store = PropertiesService.getScriptProperties();
  if (store.getProperty('DATE_FIX_DONE')) {
    return createResponse(false, 'DATE_FIX_DONE already set — второй раз запускать нельзя');
  }

  var tz = ss.getSpreadsheetTimeZone();
  var lastRow = sheet.getLastRow();
  var range = sheet.getRange(2, 1, lastRow - 1, 1);
  var values = range.getValues();
  var sample = [];
  var fixed = 0;

  for (var i = 0; i < values.length; i++) {
    var v = values[i][0];
    if (!(v instanceof Date)) continue;

    var wall = Utilities.formatDate(v, tz, 'yyyy-MM-dd HH:mm:ss');
    var corrected = Utilities.parseDate(wall, 'America/Los_Angeles', 'yyyy-MM-dd HH:mm:ss');
    values[i][0] = corrected;
    fixed++;

    if (sample.length < 4) {
      sample.push(wall + ' -> ' + Utilities.formatDate(corrected, tz, 'yyyy-MM-dd HH:mm:ss'));
    }
  }

  range.setValues(values);

  // даты «Действует с» в Props тоже были записаны до смены пояса
  var propsSheet = ss.getSheetByName(PROPS_SHEET);
  if (propsSheet && propsSheet.getLastRow() >= 2) {
    var n = propsSheet.getLastRow() - 1;
    var dates = [];
    for (var k = 0; k < n; k++) dates.push([new Date(2026, 0, 1)]);
    propsSheet.getRange(2, 3, n, 1).setValues(dates);
  }

  SpreadsheetApp.flush();
  store.setProperty('DATE_FIX_DONE', '1');

  return createResponse(true, 'dates fixed', { fixed: fixed, sample: sample, timezone: tz });
}

function ensureColumns(sheet, needed) {
  var max = sheet.getMaxColumns();
  if (max < needed) sheet.insertColumnsAfter(max, needed - max);
}

// Переносит журнал на раскладку с новым (последним в PROPS) счётом: вставляет его
// блок из 4 колонок перед «Итого $» и колонку закрытия после остальных закрытий.
// Всё правее (Итого, закрытия, план, класс входа) Sheets сдвигает сам вместе с
// формулами. Перед этим копирует лист целиком. Повторный вызов ничего не делает.
function addPropColumns(ss, sheet, test) {
  var header = sheet.getRange(1, 1, 1, sheet.getLastColumn()).getValues()[0];
  var totalAt = header.indexOf('Итого $') + 1;
  if (totalAt === totalUsdCol()) return createResponse(true, 'already', { total: a1col(totalAt) });
  var oldN = PROPS.length - 1;
  if (totalAt !== PROP_START_COL + oldN * COLS_PER_PROP) {
    return createResponse(false, 'Итого $ в неожиданной колонке ' + totalAt + ' — ничего не трогаю');
  }
  var stamp = Utilities.formatDate(new Date(), ss.getSpreadsheetTimeZone(), 'dd.MM HH:mm');
  if (!test) sheet.copyTo(ss).setName('Traders копия ' + stamp);

  sheet.insertColumnsAfter(totalAt - 1, COLS_PER_PROP);
  // закрытия старых счетов теперь начинаются за новым «Итого $»
  var lastOldClose = totalAt + COLS_PER_PROP + oldN;
  sheet.insertColumnsAfter(lastOldClose, 1);

  sheet.showColumns(totalUsdCol() + 1, PROPS.length);
  buildHeaders(sheet);
  var rows = applyAllFormulas(sheet);
  formatSheet(sheet);
  if (!test) {
    ensurePropsSheet(ss);
    buildStats(ss, sheet);
  }
  return createResponse(true, test ? 'test ok' : 'added', {
    prop: PROPS[PROPS.length - 1], rows: rows, total: a1col(totalUsdCol()),
    plan: a1col(planCol(0)), entryClass: a1col(entryClassCol()), backup: 'Traders копия ' + stamp
  });
}

function buildHeaders(sheet) {
  ensureColumns(sheet, lastDataCol());

  // в шапке и в новом блоке не должно быть чужих правил проверки данных
  // (на O1 висел список Take/Stop, из-за него падала запись заголовка)
  sheet.getRange(1, 1, 1, sheet.getMaxColumns()).clearDataValidations();
  sheet.getRange(1, PROP_START_COL, sheet.getMaxRows(), sheet.getMaxColumns() - PROP_START_COL + 1)
    .clearDataValidations();

  sheet.getRange(1, 5).setValue('Факторы за');   // E — до 20.11.2026 «Мысли до»
  sheet.getRange(1, COL_AGAINST).setValue('Факторы против');   // F — до 22.11.2026 «Аргументы против»
  sheet.getRange(1, COL_TAKESTOP).setValue('Take/Stop (ист.)');
  sheet.getRange(1, COL_RISK_OLD).setValue('Risk (ист.)');
  sheet.getRange(1, COL_RR_OLD).setValue('RR (ист.)');
  sheet.getRange(1, COL_RESULT).setValue('Скрин закрытия 5м');
  sheet.getRange(1, COL_RESULT_1H).setValue('Скрин закрытия 1ч');
  sheet.getRange(1, COL_GRADE).setValue('Оценка');
  sheet.getRange(1, COL_ACCOUNT_OLD).setValue('Аккаунты');

  var colors = ['#1B5E20', '#0D47A1', '#4A148C', '#B71C1C', '#004D40', '#E65100'];

  for (var i = 0; i < PROPS.length; i++) {
    var c = propCols(i);
    var name = PROPS[i];

    sheet.getRange(1, c.risk, 1, COLS_PER_PROP).setValues([[
      name + ' Risk %',
      name + ' $',
      name + ' %',
      name + ' RR'
    ]]);

    sheet.getRange(1, c.risk, 1, COLS_PER_PROP)
      .setFontWeight('bold')
      .setBackground(colors[i % colors.length])
      .setFontColor('white');
  }

  var total = totalUsdCol();
  sheet.getRange(1, total).setValue('Итого $')
    .setFontWeight('bold').setBackground('#212121').setFontColor('white');

  for (var k = 0; k < PROPS.length; k++) {
    sheet.getRange(1, closeCol(k)).setValue(PROPS[k] + ' закрыто')
      .setFontWeight('normal').setBackground('#EEEEEE').setFontColor('#616161');
  }

  // чистим хвост от прежней схемы (старые колонки U/V и т.п.)
  var last = lastDataCol();
  var tail = sheet.getMaxColumns() - last;
  if (tail > 0) {
    sheet.getRange(1, last + 1, 1, tail).clearContent().setBackground(null);
  }
  // план и класс входа живут правее служебных колонок — их подписи возвращаем
  ensureShot1m(sheet);
  ensureColumns(sheet, commentCol());
  sheet.getRange(1, byTsCol(), 1, 2).setValues([[BY_TS_TITLE, COMMENT_TITLE]]).setFontWeight('bold');
  sheet.getRange(1, planCol(0), 1, PLAN_FIELDS.length).setValues([PLAN_FIELDS]).setFontWeight('bold');
  sheet.getRange(1, entryClassCol()).setValue(ENTRY_CLASS_TITLE).setFontWeight('bold');
  sheet.getRange(1, filledCol()).setValue(FILLED_TITLE).setFontWeight('bold');
  sheet.getRange(1, feelingsBeforeCol()).setValue(FEELINGS_BEFORE_TITLE).setFontWeight('bold');
  sheet.getRange(1, feelingsAfterCol()).setValue(FEELINGS_AFTER_TITLE).setFontWeight('bold');
  sheet.getRange(1, whatIfCol(0), 1, WHATIF_FIELDS.length).setValues([WHATIF_FIELDS]).setFontWeight('bold');
}

function migrateLegacy(ss, sheet) {
  var lastRow = sheet.getLastRow();
  var result = { migrated: 0, unattributed: [], skipped: [] };
  if (lastRow < 2) return result;

  var values = sheet.getDataRange().getValues();

  for (var i = 1; i < values.length; i++) {
    var pair = values[i][3];
    if (isEmpty(pair)) continue;

    var row = i + 1;
    var account = values[i][COL_ACCOUNT_OLD - 1];
    var riskOld = values[i][COL_RISK_OLD - 1];
    var rrOld   = values[i][COL_RR_OLD - 1];
    var date    = values[i][0];

    // уже есть данные в блоке пропов — не трогаем
    var alreadyMigrated = false;
    for (var p = 0; p < PROPS.length; p++) {
      if (!isEmpty(values[i][propCols(p).risk - 1])) alreadyMigrated = true;
    }
    if (alreadyMigrated) continue;

    if (isEmpty(account)) {
      result.unattributed.push({
        row: row,
        date: date instanceof Date ? Utilities.formatDate(date, ss.getSpreadsheetTimeZone(), 'dd.MM.yyyy HH:mm') : String(date),
        pair: String(pair),
        risk: isEmpty(riskOld) ? null : toNumber(riskOld),
        rr: isEmpty(rrOld) ? null : toNumber(rrOld)
      });
      continue;
    }

    var idx = propIndexByName(account);
    if (idx === -1) {
      result.skipped.push({ row: row, account: String(account), reason: 'неизвестный проп' });
      continue;
    }

    var c = propCols(idx);
    var risk = toNumber(riskOld);

    if (risk === null) {
      result.skipped.push({ row: row, account: String(account), reason: 'нет риска' });
      continue;
    }

    sheet.getRange(row, c.risk).setValue(risk);

    if (!isEmpty(rrOld)) {
      var rr = toNumber(rrOld);
      var balance = balanceFor(ss, PROPS[idx], date);

      if (rr !== null && balance) {
        var usd = Math.round(rr * (risk / 100) * balance * 100) / 100;
        sheet.getRange(row, c.usd).setValue(usd);
      }
    }

    result.migrated++;
  }

  return result;
}

function applyAllFormulas(sheet) {
  var lastRow = sheet.getLastRow();
  if (lastRow < 2) return 0;

  var n = lastRow - 1;

  for (var i = 0; i < PROPS.length; i++) {
    var c = propCols(i);
    var pctF = [];
    var rrF = [];

    for (var r = 2; r <= lastRow; r++) {
      pctF.push([pctFormula(r, i)]);
      rrF.push([rrFormula(r, i)]);
    }

    sheet.getRange(2, c.pct, n, 1).setFormulas(pctF);
    sheet.getRange(2, c.rr, n, 1).setFormulas(rrF);
  }

  var totalF = [];
  for (var t = 2; t <= lastRow; t++) totalF.push([totalFormula(t)]);
  sheet.getRange(2, totalUsdCol(), n, 1).setFormulas(totalF);

  return n;
}

function formatSheet(sheet) {
  var lastRow = Math.max(sheet.getLastRow(), 2);
  var n = lastRow - 1;

  for (var i = 0; i < PROPS.length; i++) {
    var c = propCols(i);
    sheet.getRange(2, c.risk, n, 1).setNumberFormat('0.0"%"');
    sheet.getRange(2, c.usd,  n, 1).setNumberFormat('#,##0.00" $"');
    sheet.getRange(2, c.pct,  n, 1).setNumberFormat('0.00"%"');
    sheet.getRange(2, c.rr,   n, 1).setNumberFormat('0.00');

    sheet.setColumnWidth(c.risk, 75);
    sheet.setColumnWidth(c.usd, 95);
    sheet.setColumnWidth(c.pct, 75);
    sheet.setColumnWidth(c.rr, 65);
  }

  sheet.getRange(2, totalUsdCol(), n, 1).setNumberFormat('#,##0.00" $"');
  sheet.setColumnWidth(totalUsdCol(), 100);

  sheet.getRange(2, closeCol(0), n, PROPS.length).setNumberFormat('dd.MM.yyyy HH:mm');

  sheet.hideColumns(COL_TAKESTOP, 3);   // O:Q — историческая тройка
  sheet.hideColumns(closeCol(0), PROPS.length);   // моменты закрытия — служебные
  sheet.setFrozenRows(1);
}

/*** Лист статистики ***/

function buildStats(ss, tradesSheet) {
  var name = tradesSheet.getName();
  var sheet = ss.getSheetByName(STATS_SHEET);

  if (sheet) {
    sheet.getRange(1, 1, sheet.getMaxRows(), sheet.getMaxColumns()).breakApart();
    sheet.clear();
  } else {
    sheet = ss.insertSheet(STATS_SHEET, 0);
  }

  var months = collectMonths(tradesSheet);
  if (months.length === 0) return 0;

  var colors = ['#1B5E20', '#0D47A1', '#4A148C', '#B71C1C', '#004D40', '#E65100'];

  /* ---- Блок «Сейчас»: текущий баланс и текущий месяц по каждому пропу ---- */

  var nowHead = ['Сейчас', 'Размер аккаунта', 'Баланс зафиксирован', 'Когда', 'P&L после',
    'Текущий баланс', 'Этот месяц $', 'Этот месяц %', 'Сделок в месяце', 'Открыто'];
  sheet.getRange(1, 1, 1, nowHead.length).setValues([nowHead])
    .setFontWeight('bold').setBackground('#212121').setFontColor('white');

  var monthStart = 'DATE(YEAR(TODAY()),MONTH(TODAY()),1)';
  var thisMonth = name + '!$A:$A,">="&' + monthStart + ',' + name + '!$A:$A,"<"&EDATE(' + monthStart + ',1)';
  var P = PROPS_SHEET + '!';
  var B = BALANCES_SHEET + '!';

  // Формула «баланс пропа на момент T» — та же логика, что balanceAt() в getStats:
  // последняя фиксация не позже T + $ сделок, закрытых после неё и не позже T;
  // без фиксаций — размер аккаунта + сделки с даты «Действует с». Момент закрытия —
  // служебная колонка, для старых строк без него — дата открытия (колонка A).
  function balanceAtF(p, T) {
    var c = propCols(p);
    var usd   = name + '!$' + a1col(c.usd) + ':$' + a1col(c.usd);
    var close = name + '!$' + a1col(closeCol(p)) + ':$' + a1col(closeCol(p));
    var open  = name + '!$A:$A';
    var prop  = '"' + PROPS[p].replace(/"/g, '""') + '"';
    var sizeDate = 'MAXIFS(' + P + '$C:$C,' + P + '$A:$A,' + prop + ',' + P + '$C:$C,"<="&' + T + ')';
    var size     = 'SUMIFS(' + P + '$B:$B,' + P + '$A:$A,' + prop + ',' + P + '$C:$C,' + sizeDate + ')';
    var snapAt   = 'MAXIFS(' + B + '$C:$C,' + B + '$A:$A,' + prop + ',' + B + '$C:$C,"<="&' + T + ')';
    var snapBal  = 'SUMIFS(' + B + '$B:$B,' + B + '$A:$A,' + prop + ',' + B + '$C:$C,' + snapAt + ')';

    function closedBetween(op, after) {
      return 'SUMIFS(' + usd + ',' + close + ',"' + op + '"&' + after + ',' + close + ',"<="&' + T + ')' +
        '+SUMIFS(' + usd + ',' + close + ',"",' + open + ',"' + op + '"&' + after + ',' + open + ',"<="&' + T + ')';
    }

    return 'IF(' + snapAt + '=0,' + size + '+' + closedBetween('>=', sizeDate) + ',' +
      snapBal + '+' + closedBetween('>', snapAt) + ')';
  }

  // Сумма не торговых изменений баланса в (after, until] — сбросы после фазы,
  // выплаты, доливки. Вычитается из любого P&L, который через них перешагивает.
  function adjustSumF(p, after, until) {
    var prop = '"' + PROPS[p].replace(/"/g, '""') + '"';
    return 'SUMIFS(' + B + '$D:$D,' + B + '$A:$A,' + prop +
      ',' + B + '$C:$C,">"&' + after + ',' + B + '$C:$C,"<="&' + until + ')';
  }

  // Текущий баланс — без верхней границы по времени: NOW() в таблице и часы
  // сервера, ставящего момент закрытия, могут разойтись на секунды.
  var farFuture = 'DATE(2999,1,1)';

  for (var s = 0; s < PROPS.length; s++) {
    var sr = 2 + s;
    var sc = propCols(s);
    var sUsd  = name + '!$' + a1col(sc.usd)  + ':$' + a1col(sc.usd);
    var sRisk = name + '!$' + a1col(sc.risk) + ':$' + a1col(sc.risk);
    var propsMatch = P + '$A:$A,$A' + sr;
    var sizeDateNow = 'MAXIFS(' + P + '$C:$C,' + propsMatch + ',' + P + '$C:$C,"<="&TODAY())';
    var snapAtNow   = 'MAXIFS(' + B + '$C:$C,' + B + '$A:$A,$A' + sr + ',' + B + '$C:$C,"<="&NOW())';

    sheet.getRange(sr, 1).setValue(PROPS[s])
      .setFontWeight('bold').setBackground(colors[s % colors.length]).setFontColor('white');
    // B — размер аккаунта (база для %)
    sheet.getRange(sr, 2).setFormula(loc(
      '=IFERROR(SUMIFS(' + P + '$B:$B,' + propsMatch + ',' + P + '$C:$C,' + sizeDateNow + '),"")'));
    // D — момент последней фиксации ("" если фиксаций нет)
    sheet.getRange(sr, 4).setFormula(loc('=IFERROR(IF(' + snapAtNow + '=0,"",' + snapAtNow + '),"")'));
    // C — зафиксированный баланс
    sheet.getRange(sr, 3).setFormula(loc(
      '=IF($D' + sr + '="","",SUMIFS(' + B + '$B:$B,' + B + '$A:$A,$A' + sr + ',' + B + '$C:$C,$D' + sr + '))'));
    // F — текущий баланс
    sheet.getRange(sr, 6).setFormula(loc('=IF($B' + sr + '="","",' + balanceAtF(s, farFuture) + ')'));
    // E — P&L после фиксации (или от размера аккаунта, если фиксаций нет)
    sheet.getRange(sr, 5).setFormula(loc(
      '=IF($F' + sr + '="","",$F' + sr + '-IF($D' + sr + '="",$B' + sr + ',$C' + sr + '))'));
    // G/H — месяц ОТ БАЛАНСА: текущий − баланс на 1-е число; % от размера аккаунта
    sheet.getRange(sr, 7).setFormula(loc(
      '=IF($F' + sr + '="","",$F' + sr + '-' + balanceAtF(s, monthStart) +
      '-' + adjustSumF(s, monthStart, 'NOW()') + ')'));
    sheet.getRange(sr, 8).setFormula(loc('=IF($G' + sr + '="","",$G' + sr + '/$B' + sr + '*100)'));
    sheet.getRange(sr, 9).setFormula(loc('=COUNTIFS(' + thisMonth + ',' + sUsd + ',"<>")'));
    sheet.getRange(sr, 10).setFormula(loc('=COUNTIFS(' + sRisk + ',"<>",' + sUsd + ',"")'));
  }

  var nowRows = PROPS.length;
  sheet.getRange(2, 2, nowRows, 1).setNumberFormat('#,##0" $"');
  sheet.getRange(2, 3, nowRows, 1).setNumberFormat('#,##0.00" $"');
  sheet.getRange(2, 4, nowRows, 1).setNumberFormat('dd.MM.yyyy HH:mm');
  sheet.getRange(2, 5, nowRows, 1).setNumberFormat('+#,##0.00" $";-#,##0.00" $";0" $"');
  sheet.getRange(2, 6, nowRows, 1).setNumberFormat('#,##0.00" $"').setFontWeight('bold');
  sheet.getRange(2, 7, nowRows, 1).setNumberFormat('+#,##0.00" $";-#,##0.00" $";0" $"');
  sheet.getRange(2, 8, nowRows, 1).setNumberFormat('+0.00"%";-0.00"%";0"%"').setFontWeight('bold');
  sheet.getRange(2, 9, nowRows, 2).setNumberFormat('0');

  /* ---- Помесячная таблица ---- */

  var top = nowRows + 3;          // строка первой шапки помесячной таблицы
  var head1 = ['Месяц'];
  var head2 = [''];

  PROPS.forEach(function (prop) {
    head1 = head1.concat([prop, '', '', '', '']);
    head2 = head2.concat(['Сделок', '$', '%', 'Winrate', 'Ср. RR']);
  });

  head1 = head1.concat(['Всего', '', '']);
  head2 = head2.concat(['Сделок', '$', 'Открыто']);

  sheet.getRange(top, 1, 1, head1.length).setValues([head1]);
  sheet.getRange(top + 1, 1, 1, head2.length).setValues([head2]);

  for (var i = 0; i < PROPS.length; i++) {
    var start = 2 + i * 5;
    sheet.getRange(top, start, 1, 5).merge()
      .setHorizontalAlignment('center')
      .setFontWeight('bold')
      .setBackground(colors[i % colors.length])
      .setFontColor('white');
    sheet.getRange(top + 1, start, 1, 5)
      .setFontWeight('bold')
      .setBackground(colors[i % colors.length])
      .setFontColor('white');
  }

  var totalStart = 2 + PROPS.length * 5;
  sheet.getRange(top, totalStart, 1, 3).merge()
    .setHorizontalAlignment('center').setFontWeight('bold')
    .setBackground('#212121').setFontColor('white');
  sheet.getRange(top + 1, totalStart, 1, 3)
    .setFontWeight('bold').setBackground('#212121').setFontColor('white');

  sheet.getRange(top, 1, 2, 1).merge()
    .setFontWeight('bold').setBackground('#212121').setFontColor('white')
    .setVerticalAlignment('middle').setHorizontalAlignment('center');

  // строки по месяцам
  var firstDataRow = top + 2;

  for (var m = 0; m < months.length; m++) {
    var r = firstDataRow + m;
    sheet.getRange(r, 1).setValue(months[m]).setNumberFormat('mmmm yyyy');

    var from = '">="&$A' + r;
    var to = '"<"&EDATE($A' + r + ',1)';
    var dateFilter = name + '!$A:$A,' + from + ',' + name + '!$A:$A,' + to;

    for (var p = 0; p < PROPS.length; p++) {
      var c = propCols(p);
      var usdCol = name + '!$' + a1col(c.usd) + ':$' + a1col(c.usd);
      var rrCol  = name + '!$' + a1col(c.rr)  + ':$' + a1col(c.rr);
      var col = 2 + p * 5;

      // $ — от баланса: баланс на конец месяца (для текущего — сейчас) минус на 1-е число
      var monthEnd = 'EDATE($A' + r + ',1)';
      var endBalance = 'IF(' + monthEnd + '>NOW(),$F$' + (2 + p) + ',' + balanceAtF(p, monthEnd) + ')';
      var usdCell = '$' + a1col(col + 1) + r;

      sheet.getRange(r, col).setFormula(loc(
        '=COUNTIFS(' + dateFilter + ',' + usdCol + ',"<>")'));
      sheet.getRange(r, col + 1).setFormula(loc(
        '=IF($F$' + (2 + p) + '="","",' + endBalance + '-' + balanceAtF(p, '$A' + r) +
        '-' + adjustSumF(p, '$A' + r, monthEnd) + ')'));
      sheet.getRange(r, col + 2).setFormula(loc(
        '=IF(' + usdCell + '="","",' + usdCell + '/$B$' + (2 + p) + '*100)'));
      sheet.getRange(r, col + 3).setFormula(loc(
        '=IFERROR(COUNTIFS(' + dateFilter + ',' + usdCol + ',">0")' +
        '/COUNTIFS(' + dateFilter + ',' + usdCol + ',"<>"),"")'));
      sheet.getRange(r, col + 4).setFormula(loc(
        '=IFERROR(AVERAGEIFS(' + rrCol + ',' + dateFilter + ',' + usdCol + ',"<>"),"")'));
    }

    var pairCol = name + '!$D:$D';
    // «Всего $» — сумма помесячных $ пропов (те считаются от баланса)
    var allUsd = PROPS.map(function (_, p) {
      return 'N($' + a1col(2 + p * 5 + 1) + r + ')';
    }).join('+');

    var openCount = PROPS.map(function (_, p) {
      var c = propCols(p);
      return 'COUNTIFS(' + dateFilter +
        ',' + name + '!$' + a1col(c.risk) + ':$' + a1col(c.risk) + ',"<>"' +
        ',' + name + '!$' + a1col(c.usd) + ':$' + a1col(c.usd) + ',"")';
    }).join('+');

    sheet.getRange(r, totalStart).setFormula(loc(
      '=COUNTIFS(' + dateFilter + ',' + pairCol + ',"<>")'));
    sheet.getRange(r, totalStart + 1).setFormula(loc('=' + allUsd));
    sheet.getRange(r, totalStart + 2).setFormula(loc('=' + openCount));
  }

  // форматы
  var n = months.length;

  for (var q = 0; q < PROPS.length; q++) {
    var base = 2 + q * 5;
    sheet.getRange(firstDataRow, base + 1, n, 1).setNumberFormat('#,##0.00" $"');
    sheet.getRange(firstDataRow, base + 2, n, 1).setNumberFormat('0.00"%"');
    sheet.getRange(firstDataRow, base + 3, n, 1).setNumberFormat('0%');
    sheet.getRange(firstDataRow, base + 4, n, 1).setNumberFormat('0.00');
  }

  sheet.getRange(firstDataRow, totalStart + 1, n, 1).setNumberFormat('#,##0.00" $"');
  sheet.setColumnWidth(1, 140);
  for (var w = 2; w <= 11; w++) sheet.setColumnWidth(w, 120);
  sheet.setFrozenRows(0);
  sheet.setFrozenColumns(1);

  return n;
}

function collectMonths(sheet) {
  var lastRow = sheet.getLastRow();
  if (lastRow < 2) return [];

  var values = sheet.getRange(2, 1, lastRow - 1, 1).getValues();
  var min = null;

  for (var i = 0; i < values.length; i++) {
    var v = values[i][0];
    if (!(v instanceof Date)) continue;
    if (!min || v < min) min = v;
  }

  if (!min) return [];

  var now = new Date();
  var cursor = new Date(min.getFullYear(), min.getMonth(), 1);
  var end = new Date(now.getFullYear(), now.getMonth() + 3, 1);
  var months = [];

  while (cursor <= end && months.length < 60) {
    months.push(new Date(cursor.getFullYear(), cursor.getMonth(), 1));
    cursor = new Date(cursor.getFullYear(), cursor.getMonth() + 1, 1);
  }

  return months;
}
