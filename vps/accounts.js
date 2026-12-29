// Счета пользователя — общий список для памяток «📋 Правила» (rules-cards.js) и для
// утренней проверки правил (rules-check.js). В одном месте, чтобы они не разошлись.
//
// pick    — статьи фирмы, где лежат правила этого счёта (для памятки).
// notMine — статьи про ДРУГИЕ модели, даже если pick их зацепил: о правках в них
//           пользователь просил не писать (16.11.2026: «зачем мне инфа не по моему
//           аккаунту?» — пришла правка про EXP 001, 1-Step, а у него 2 Step Flex).

// Счета пользователя. Счета Finotive закрыты: 100k challenge 19.11.2026, Instant 24.12.2026.
// Первый FundingPips (Legacy 2 Step Flex) слит 29.12.2026, описание счёта — в git.
// Явно просим не включать чужие варианты: иначе памятка
// раздувается правилами, которые к счёту не относятся.
// The Funded Way: статьи про другие модели фирмы. «Rapid PRO Way» сюда не попадает:
// «Rapid Way» требует пробел между словами, «Pro Way» — без «Rapid» перед ним.
const TFW_OTHER_MODEL = /\b(Rapid Way|Prime Way|Starter Way|Straight Way|Swift( PRO)? Way|Flex Add-On)\b|(?<!Rapid )\bPro Way\b|\b[12]-Step\b/i;

const ACCOUNTS = [
  {
    // Куплен 29.12.2026 взамен слитого. Уже НЕ Legacy: статья «2 Step Flex», цель Phase 2 8%,
    // Profit Concentration Policy (лимит 6 000$ на идею) в ней нет.
    account: 'FundingPips 2', firm: 'FundingPips', size: '100 000 $',
    plan: '2 Step Flex (новая модель, не Legacy)', stage: 'Phase 1 (позже Phase 2 и Master — правила Master тоже нужны, отдельным блоком)',
    bought: '29.12.2026 — значит, действуют правила новой 2 Step Flex, а не Legacy 2 Step Flex',
    options: 'выплаты на Master — раз в 14 дней (Bi-Weekly), сплит 80% или 95% не уточнён. НЕТ: выплаты 100% по запросу (On Demand), надстройки Swing и Swap-Free',
    pick: a => /^(2 Step Flex|News Trading|Overnight & Weekend Holding|Responsible Trading Policy|Copy Trading Policy|Expert Advisors|Forbidden Strategies|IP, VPN & Device Use|Max Loss Limit|Daily Loss Limit|Inactivity|Reward Methods|Trading Mechanics|Master Account Setup|Match-Trader)$/i.test(a.title),
    note: 'Платформа Match-Trader. Правила счёта определяются датой покупки. Трейдер торгует те же сделки в ту же сторону на счетах других фирм.',
    notMine: () => false            // pick и так перечисляет статьи поимённо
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


