const { chromium } = require("/home/ubuntu/tv-worker/node_modules/playwright-core");
const SPEC = JSON.parse(process.argv[2]);
(async () => {
  const browser = await chromium.connectOverCDP("http://127.0.0.1:9222");
  const ctx = browser.contexts()[0];
  const page = await ctx.newPage();
  await page.setViewportSize({ width: 1600, height: 900 });
  const res = {};
  try {
    await page.goto("https://www.tradingview.com/chart/cuIEk8aJ/", { waitUntil: "domcontentloaded" });
    await page.waitForTimeout(10000);
    res.removed = await page.evaluate((ids) => { const c = window.TradingViewApi.activeChart(); const ok = [];
      for (const id of ids) { try { c.removeEntity(id); ok.push(id); } catch (e) {} } return ok; }, SPEC.remove);
    // сначала переходим к дате, чтобы июньские свечи загрузились
    await page.locator(".chart-gui-wrapper").first().click({ position: { x: 600, y: 400 } });
    await page.keyboard.press("Alt+g");
    await page.waitForTimeout(1500);
    const inp = page.locator("[role=dialog]").last().locator("input").first();
    await inp.click(); await page.keyboard.press("Control+a"); await page.keyboard.type(SPEC.goto);
    await page.keyboard.press("Enter");
    await page.waitForTimeout(5000);
    res.created = await page.evaluate(async (spec) => {
      const c = window.TradingViewApi.activeChart(); const ids = [];
      for (const p of spec.positions) {
        const t = x => Math.round(Math.abs(x) * 10);
        ids.push(await c.createShape({ time: p.time, price: p.entry }, { shape: "long_position", overrides: { stopLevel: t(p.entry - p.stop), profitLevel: t(p.target - p.entry) } }));
      }
      return ids;
    }, SPEC);
    await page.waitForTimeout(1500);
    await page.keyboard.press("Control+s");
    await page.waitForTimeout(3000);
    await page.screenshot({ path: "/tmp/draw-check.png" });
    const respP = page.waitForResponse(r => r.url().includes("/snapshot/") && r.request().method() === "POST", { timeout: 25000 });
    await page.locator("#header-toolbar-screenshot").click();
    await page.waitForTimeout(700);
    await page.getByText("Copy link", { exact: true }).click();
    res.link = "https://www.tradingview.com/x/" + (await (await respP).text()).trim() + "/";
    await page.keyboard.press("Escape");
    await page.keyboard.press("Control+s");
    await page.waitForTimeout(4000);
  } catch (e) { res.error = e.message; }
  finally { await page.close(); }
  console.log(JSON.stringify(res));
  process.exit(0);
})().catch(e => { console.error(e.message); process.exit(1); });
