const { chromium } = require("/home/ubuntu/tv-worker/node_modules/playwright-core");
(async () => {
  const browser = await chromium.connectOverCDP("http://127.0.0.1:9222");
  const ctx = browser.contexts()[0];
  const page = await ctx.newPage();
  await page.setViewportSize({ width: 1400, height: 800 });
  try {
    await page.goto("https://www.tradingview.com/chart/npRkMYm8/?symbol=COMEX_DL%3AGC1%21&interval=15", { waitUntil: "domcontentloaded" });
    await page.waitForTimeout(9000);
    const out = await page.evaluate(async () => {
      const ra = await window.TradingViewApi.replayApi();
      const r = {};

      await ra.selectDate(Date.UTC(2026, 5, 3, 13) / 1000 * 1000);
      await new Promise(x => setTimeout(x, 12000));
      await new Promise(x => setTimeout(x, 3000));
      const b = window.TradingViewApi.activeChart()._chartWidget.model().mainSeries().bars();
      const rows = []; let first = null, last = null;
      b.each((i, v) => { if (first === null) first = v[0]; last = v[0];
        if (v[0] >= Date.UTC(2026, 4, 31, 22) / 1000 && v[0] <= Date.UTC(2026, 5, 3, 12) / 1000) rows.push([v[0], v[1], v[2], v[3], v[4]]); return false; });
      r.first = first && new Date(first * 1000).toISOString(); r.last = last && new Date(last * 1000).toISOString(); r.rows = rows;
      try { await ra.stopReplay(); } catch (e) {}
      return r;
    });
    require("fs").writeFileSync("/tmp/gc15.json", JSON.stringify(out));
    console.log("first", out.first, "last", out.last, "rows", out.rows.length);
  } finally { await page.close(); }
  process.exit(0);
})().catch(e => { console.error(e.message); process.exit(1); });
