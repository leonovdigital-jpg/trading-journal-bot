// HTTP-сервис поверх снапшотов. Слушает только localhost: бот живёт на этой же машине,
// наружу ничего открывать не нужно.
//
// POST /snapshots { symbol, tfs?, dxy? } → { links: { ... } }
//   tfs  — список таймфреймов, по умолчанию ["1h","4h","1d"] (ещё умеет "1m", "5m", "15m")
//   dxy  — символ индекса доллара; null отключает его съёмку (нужно при закрытии сделки)
// Ключи ответа: таймфрейм актива как есть ("1h"), у DXY с приставкой ("dxy1h").
// POST /bars { requests: [{ symbol, resolution: "1"|"5", from: unix }] } → { series: [...] }
//   свечи с того же графика, для проверки ранних выходов
// GET  /health                     → { ok, loggedIn, busy }
const express = require("express");
const { takeSnapshots, getPage, isLoggedIn } = require("./snapshot");
const { fetchBars } = require("./bars");

const PORT = Number(process.env.WORKER_PORT || 3100);
const DXY = process.env.DXY_SYMBOL || "CAPITALCOM:DXY";

// Браузер один, поэтому две задачи одновременно выполнять нельзя — они будут
// перебивать друг другу символ и таймфрейм. Вторая ждёт, а не падает.
let queue = Promise.resolve();
let busy = false;

function serialize(fn) {
  const run = queue.then(fn, fn);
  queue = run.catch(() => {});
  return run;
}

const app = express();
app.use(express.json());

app.get("/health", async (_req, res) => {
  try {
    const page = await getPage();
    res.json({ ok: true, loggedIn: await isLoggedIn(page), busy });
  } catch (e) {
    res.status(503).json({ ok: false, error: e.message.split("\n")[0] });
  }
});

app.post("/snapshots", async (req, res) => {
  const symbol = String(req.body && req.body.symbol || "").trim();
  if (!symbol) return res.status(400).json({ error: "нет символа" });

  const body = req.body || {};
  const tfs = Array.isArray(body.tfs) && body.tfs.length ? body.tfs : ["1h", "4h", "1d"];
  const dxy = body.dxy === null || body.dxy === false ? null : String(body.dxy || DXY).trim();
  // dxyTfs — отдельный набор для индекса (5-минутка DXY в журнале не нужна),
  // todayOnly — зажать 5-минутку актива в пределах сегодняшнего дня.
  const dxyTfs = Array.isArray(body.dxyTfs) && body.dxyTfs.length ? body.dxyTfs : tfs;
  const todayOnly = body.todayOnly === true;
  const started = Date.now();
  console.log(`задача: ${symbol} [${tfs.join(", ")}]${dxy ? " + " + dxy : ""}${busy ? " (ждёт очереди)" : ""}`);

  serialize(async () => {
    busy = true;
    try {
      const symbols = dxy ? [symbol, dxy] : [symbol];

      // Браузер могут перезапустить посреди съёмки — например, при обновлении системы.
      // Сервис поднимется сам за несколько секунд, поэтому один раз ждём и повторяем,
      // чтобы бот вообще не узнал о заминке.
      const shotOpts = {
        tfs: tfs, todayOnly: todayOnly,
        tfsBySymbol: dxy ? { [dxy]: dxyTfs } : null
      };

      let raw;
      try {
        raw = await takeSnapshots(symbols, shotOpts);
      } catch (err) {
        const lost = /Target closed|browser has been closed|Target page, context or browser|websocket|ECONNREFUSED|без контекста|нет вкладки/i.test(err.message);
        if (!lost) throw err;
        console.log("браузер пропал посреди съёмки, жду его и повторяю:", err.message.split("\n")[0]);
        await new Promise(r => setTimeout(r, 15000));
        raw = await takeSnapshots(symbols, shotOpts);
      }

      const links = {};
      tfs.forEach(function (tf) { links[tf] = raw[symbol + " " + tf]; });
      if (dxy) dxyTfs.forEach(function (tf) { links["dxy" + tf] = raw[dxy + " " + tf]; });
      const missing = Object.entries(links).filter(([, v]) => !v).map(([k]) => k);
      if (missing.length) throw new Error("не снялось: " + missing.join(", "));
      console.log(`готово за ${((Date.now() - started) / 1000).toFixed(0)} с`
        + (raw.position ? `, план: ${raw.position.kind} ${raw.position.entry} → ${raw.position.target} (RR ${raw.position.rr})` : ", плана на графике нет"));
      res.json({ links, position: raw.position || null, seconds: Math.round((Date.now() - started) / 1000) });
    } catch (e) {
      const msg = e.message.split("\n")[0];
      console.error("ошибка:", msg);
      res.status(500).json({ error: msg });
    } finally {
      busy = false;
    }
  });
});

app.post("/bars", (req, res) => {
  const list = req.body && Array.isArray(req.body.requests) ? req.body.requests : [];
  const ok = r => r && /^[A-Z][A-Z0-9_]*:[A-Z0-9_.]+!?$/.test(r.symbol) && /^(1|5)$/.test(r.resolution) && Number(r.from) > 0;
  if (!list.length || list.length > 6 || !list.every(ok)) return res.status(400).json({ error: "неверный запрос свечей" });
  serialize(async () => {
    busy = true;
    const started = Date.now();
    try {
      const series = await fetchBars(list.map(r => ({ symbol: r.symbol, resolution: r.resolution, from: Number(r.from) })));
      console.log(`свечи: ${series.map(s => `${s.symbol} ${s.resolution}м ${s.bars.length}`).join(", ")} за ${((Date.now() - started) / 1000).toFixed(0)} с`);
      res.json({ series });
    } catch (e) {
      console.error("свечи, ошибка:", e.message.split("\n")[0]);
      res.status(500).json({ error: e.message.split("\n")[0] });
    } finally {
      busy = false;
    }
  });
});

app.listen(PORT, "127.0.0.1", () => console.log(`воркер слушает 127.0.0.1:${PORT}, DXY = ${DXY}`));
