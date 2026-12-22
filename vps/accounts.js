// Счета пользователя — общий список для памяток «📋 Правила» (rules-cards.js) и для
// утренней проверки правил (rules-check.js). В одном месте, чтобы они не разошлись.
//
// pick    — статьи фирмы, где лежат правила этого счёта (для памятки).
// notMine — статьи про ДРУГИЕ модели, даже если pick их зацепил: о правках в них
//           пользователь просил не писать (16.11.2026: «зачем мне инфа не по моему
//           аккаунту?» — пришла правка про EXP 001, 1-Step, а у него 2 Step Flex).

// Счета пользователя. Типы подтвердил пользователь 13.11.2026: Instant — Lite.
// 100k challenge (Finotive Two Step) закрыт 19.11.2026 — из списка убран. Явно просим не включать чужие варианты: иначе памятка
// раздувается правилами, которые к счёту не относятся.
// The Funded Way: статьи про другие модели фирмы. «Rapid PRO Way» сюда не попадает:
// «Rapid Way» требует пробел между словами, «Pro Way» — без «Rapid» перед ним.
const TFW_OTHER_MODEL = /\b(Rapid Way|Prime Way|Starter Way|Straight Way|Swift( PRO)? Way|Flex Add-On)\b|(?<!Rapid )\bPro Way\b|\b[12]-Step\b/i;

const ACCOUNTS = [
  {
    account: 'FundingPips', firm: 'FundingPips', size: '100 000 $',
    plan: '2 Step Flex', stage: 'Evaluation (позже будет Master — правила Master тоже нужны, отдельным блоком)',
    // Куплен до 15.09.2026 (в журнале с этой даты есть сделки на нём). Справка FundingPips:
    // 2 Step Flex, купленные до 28.09.2026, живут по статье «Legacy 2 Step Flex» — там цель
    // Phase 2 6% вместо 8% и Profit Concentration Policy. До 22.12.2026 памятка собиралась по
    // новой статье и писала «в Evaluation режущих правил нет» — это неверно для его счёта.
    bought: 'до 15.09.2026 — значит, действуют правила Legacy 2 Step Flex (для купленных до 28.09.2026), а не новой 2 Step Flex',
    // Варианты и надстройки, которые у него есть / которых нет. Правки только про то, чего у него
    // нет, не присылаем (11.12.2026: пришла правка про выплату On Demand 100% — «нахер мне правила
    // счетов, которых у меня нет»).
    options: 'выплаты на Master — раз в 14 дней (Bi-Weekly). НЕТ: выплаты 100% по запросу (On Demand) и надстройки Swing',
    // Статьи, где лежат правила этой модели. Всё остальное в справке — про другие модели.
    pick: a => /^(Legacy 2 Step Flex|News Trading & Weekend Holding|Responsible Trading Policy|Trade Copier|Reward Methods|Understanding Trading Mechanics|Master Account Setup)$/i.test(a.title),
    // Profit Concentration не закрывает счёт и не режет прибыль, поэтому сборщик памятки
    // его выкидывал, а пользователь им руководствуется (22.12.2026: «тейк не больше 6 000»).
    note: 'Поддержка FundingPips: правила счёта определяются датой покупки. Обязательно включи Profit Concentration Policy отдельным разделом «УСЛОВИЕ ВЫПЛАТЫ» с суммами для 100 000 $ по каждой фазе и с тем, что считается одной идеей: она не закрывает счёт, но добавляет условие к каждой выплате на Master.',
    notMine: () => false            // pick и так перечисляет статьи поимённо
  },
  {
    account: 'Instant', firm: 'Finotive', size: '50 000 $',
    plan: 'Instant Funding Lite (именно Lite — правила Standard и Pro не включай)', stage: 'funded',
    bought: 'до 15.09.2026',
    pick: a => /instant|prohibited|news|straddl|hedg|copier|expert advisor|scalping|high-frequency|liquidity|consistency|drawdown|breach|strike|reward payment|payout|profit concentration|over-sizing|inactiv|weekend|terms|rules/i.test(a.title + ' ' + a.url),
    note: 'Поддержка Finotive 13.11.2026: правила из Terms действуют на этот счёт, включая 7.15 Profit Concentration и 7.9 News Straddling; новые правила в Terms помечаются как новые. FAQ и Terms описывают одно и то же. Оговорку про дату покупки не пиши.',
    notMine: a => /standard|\bpro\b|one[- ]?step|1-step|two[- ]?step|2-step|solo|challenge/i.test(a.title) && !/lite/i.test(a.title)
  },
  {
    // Куплен 20.11.2026. Источник — две страницы (FAQ и Terms) на все программы сразу,
    // поэтому pick берёт обе, а касается ли правка его счёта, решает разбор первой строкой.
    account: 'CFT', firm: 'Crypto Fund Trader', size: '100 000 $',
    plan: '2-Phase Evaluation (именно 2-Phase — правила 1-Step, former 1-Phase, 3-Phase, Break, Ascend, Instant и Bybit-счетов не включай)',
    stage: 'Phase 1 (потом Phase 2 и Final Stage — правила Final Stage дай отдельным блоком)',
    bought: '20.11.2026',
    pick: () => true,
    note: 'Платформа MT5 или Match-Trader (не Bybit). Трейдер торгует те же сделки в ту же сторону на счетах других фирм.',
    notMine: () => false
  },
  {
    // Куплен 21.11.2026. Справка на Intercom описывает все программы фирмы — статьи
    // про чужие модели отсекаем по названию; общие (новости, запреты, просадки) — его.
    account: 'TFW', firm: 'The Funded Way', size: '100 000 $',
    plan: 'Rapid PRO Way — instant funded, без испытания (правила Rapid Way, Prime Way, 1-Step и 2-Step не включай)',
    stage: 'funded (instant)',
    bought: '21.11.2026',
    pick: a => !TFW_OTHER_MODEL.test(a.title),
    note: 'Платформа MT5. Трейдер торгует те же сделки в ту же сторону на счетах других фирм, вручную. Риск на сделку — 500$ или 700$.',
    notMine: a => TFW_OTHER_MODEL.test(a.title)
  }
];

// Касается ли статья хоть одного счёта пользователя у этой фирмы.
function isMine(firm, article) {
  return ACCOUNTS.some(acc => acc.firm === firm && acc.pick(article) && !acc.notMine(article));
}

// Коротко о счетах фирмы — для разбора правок.
function describeAccounts(firm) {
  return ACCOUNTS.filter(a => a.firm === firm)
    .map(a => `«${a.account}» — ${a.plan}, ${a.size}, этап: ${a.stage}${a.options ? `, варианты: ${a.options}` : ''}`).join('; ');
}

module.exports = { ACCOUNTS, isMine, describeAccounts };


