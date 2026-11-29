const { chromium } = require("/home/ubuntu/tv-worker/node_modules/playwright-core");
(async () => {
  const browser = await chromium.connectOverCDP("http://127.0.0.1:9222");
  const ctx = browser.contexts()[0];
  const page = await ctx.newPage();
  await page.setViewportSize({ width: 1400, height: 800 });
  try {
    await page.goto("https://www.tradingview.com/chart/cuIEk8aJ/", { waitUntil: "domcontentloaded" });
    await page.waitForTimeout(10000);
    const out = await page.evaluate(() => {
      const ch = window.TradingViewApi.activeChart();
      const res = { symbol: ch.symbol(), interval: ch.resolution(), shapes: [] };
      for (const s of ch.getAllShapes()) {
        try {
          const sh = ch.getShapeById(s.id);
          const pts = sh.getPoints().map(p => [new Date(p.time * 1000).toISOString().slice(0, 16), Math.round(p.price * 10) / 10]);
          const pr = sh.getProperties() || {};
          res.shapes.push({ name: s.name, pts, color: pr.linecolor || pr.color, text: pr.text, vis: pr.intervalsVisibilities ? Object.keys(pr.intervalsVisibilities).filter(k => pr.intervalsVisibilities[k] === false) : null });
        } catch (e) { res.shapes.push({ name: s.name, err: e.message }); }
      }
      return res;
    });
    console.log(JSON.stringify(out, null, 1));
  } finally { await page.close(); }
  process.exit(0);
})().catch(e => { console.error(e.message); process.exit(1); });
