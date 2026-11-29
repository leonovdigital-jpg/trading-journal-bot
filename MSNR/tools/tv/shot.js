// Снимок layout пользователя за диапазон дат: node shot.js <res> <from YYYY-MM-DD> <to YYYY-MM-DD>
const { chromium } = require("/home/ubuntu/tv-worker/node_modules/playwright-core");
const [RES, FROM, TO, FIX] = process.argv.slice(2);
(async () => {
  const browser = await chromium.connectOverCDP("http://127.0.0.1:9222");
  const ctx = browser.contexts()[0];
  const page = await ctx.newPage();
  await page.setViewportSize({ width: 1600, height: 900 });
  const res = {};
  try {
    await page.goto("https://www.tradingview.com/chart/cuIEk8aJ/", { waitUntil: "domcontentloaded" });
    await page.waitForTimeout(10000);
    res.before = await page.evaluate(() => { const c = window.TradingViewApi.activeChart(); return { symbol: c.symbol(), res: c.resolution() }; });
    await page.evaluate(async (r) => { const c = window.TradingViewApi.activeChart(); await new Promise(x => c.setResolution(r, () => x())); }, RES);
    await page.waitForTimeout(3000);
    await page.locator("[data-name='go-to-date']").first().click();
    await page.waitForTimeout(1500);
    const dlg = page.locator("[role=dialog]").last();
    await dlg.getByText(/Custom range/i).first().click();
    await page.waitForTimeout(800);
    const inputs = dlg.locator("input");
    res.inputs = await inputs.count();
    const setDate = async (i, v) => { const el = inputs.nth(i); await el.click(); await page.keyboard.press("Control+a"); await page.keyboard.type(v); };
    await setDate(0, FROM);
    await setDate(res.inputs >= 4 ? 2 : 1, TO);
    await page.waitForTimeout(500);
    await dlg.getByRole("button", { name: /Go to/i }).last().click();
    await page.waitForTimeout(5000);
    if (FIX) {
      res.fixed = await page.evaluate((spec) => { const c = window.TradingViewApi.activeChart(); const out = [];
        for (const s of spec) { const sh = c.getShapeById(s.id);
          sh.setPoints([{ time: s.start, price: s.price }, { time: s.end, price: s.price }]);
          out.push(sh.getPoints().map(x => new Date(x.time*1000).toISOString().slice(0,16) + " " + x.price)); }
        return out; }, JSON.parse(FIX));
      await page.waitForTimeout(1500);
      await page.keyboard.press("Control+s");
      await page.waitForTimeout(3000);
    }
    await page.screenshot({ path: "/tmp/shot.png" });
    const respP = page.waitForResponse(r => r.url().includes("/snapshot/") && r.request().method() === "POST", { timeout: 25000 });
    await page.locator("#header-toolbar-screenshot").click();
    await page.waitForTimeout(700);
    await page.getByText("Copy link", { exact: true }).click();
    res.link = "https://www.tradingview.com/x/" + (await (await respP).text()).trim() + "/";
    await page.keyboard.press("Escape");
    await page.evaluate(async (b) => { const c = window.TradingViewApi.activeChart(); await new Promise(x => c.setResolution(b.res, () => x())); }, res.before);
    await page.waitForTimeout(2500);
  } catch (e) { res.error = e.message; try { await page.screenshot({ path: "/tmp/shot.png" }); } catch (_) {} }
  finally { await page.close(); }
  console.log(JSON.stringify(res));
  process.exit(0);
})().catch(e => { console.error(e.message); process.exit(1); });
