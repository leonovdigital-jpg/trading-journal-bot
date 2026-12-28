// Свечи с графика пользователя: тот же брокер и символ, на котором стояла его сетка.
// fetchBars([{symbol, resolution: "5", from: unix}]) → [{symbol, resolution, bars: [[t,o,h,l,c], …]}]
// Работает в своей вкладке; шаблон при этом не сохраняется (openLayout блокирует сохранение).
const { getPage, openLayout } = require("./snapshot");

const LAYOUT = process.env.DEFAULT_LAYOUT || "cuIEk8aJ";

async function fetchBars(requests) {
  const page = await openLayout(await getPage(), LAYOUT);
  try {
    const out = [];
    for (const rq of requests) {
      out.push(await page.evaluate(async ({ symbol, resolution, from }) => {
        const sleep = ms => new Promise(r => setTimeout(r, ms));
        const ch = window.TradingViewApi.activeChart();
        const change = fn => new Promise(r => { fn(r); setTimeout(r, 6000); });
        await change(done => ch.setSymbol(symbol, done));
        await change(done => ch.setResolution(resolution, done));
        await sleep(1500);
        if (ch.symbol() !== symbol || ch.resolution() !== resolution) {
          throw new Error(`график показывает ${ch.symbol()} ${ch.resolution()}, а нужен ${symbol} ${resolution}`);
        }
        const series = ch._chartWidget.model().mainSeries();
        const bars = () => series.bars();
        const first = () => bars().valueAt(bars().firstIndex())[0];
        // Догружаем историю назад, пока не дойдём до нужной даты или она не кончится.
        for (let i = 0, still = 0; i < 40 && first() > from && still < 3; i++) {
          const before = bars().size();
          series.requestMoreData(1000);
          await sleep(900);
          still = bars().size() === before ? still + 1 : 0;
        }
        const list = [];
        for (let i = bars().firstIndex(); i <= bars().lastIndex(); i++) {
          const b = bars().valueAt(i);
          if (b && b[0] >= from) list.push(b.slice(0, 5));
        }
        return { symbol, resolution, first: first(), bars: list };
      }, rq));
    }
    return out;
  } finally {
    await page.close().catch(() => {});
  }
}

module.exports = { fetchBars };
