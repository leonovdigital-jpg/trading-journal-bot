#!/usr/bin/env python3
"""Проверка связи терминалов с Маком. Торговых команд нет ни здесь, ни в роботах.

Терминал раз в секунду присылает счёт и цену и получает в ответ номер. В следующем
сообщении он возвращает этот номер: так видно, что связь работает в ОБЕ стороны.
"""
import glob, json, os, sys, threading, time, webbrowser
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import urlparse, parse_qs

PORT = int(os.environ.get("SVYAZ_PORT", "47615"))
MT5_GLOB = os.environ.get("SVYAZ_MT5_GLOB") or os.path.expanduser(
    "~/Library/Application Support/*/drive_c/users/*/AppData/Roaming/MetaQuotes/Terminal/Common/Files")
FIELDS = ("term", "account", "symbol", "bid", "ask", "margin", "rtt", "note")
lock = threading.Lock()
links = {}


def ping(way, msg):
    """Учесть сообщение, вернуть номер для ответа."""
    key = "%s|%s|%s" % (way, msg.get("term", "?"), msg.get("account", "?"))
    with lock:
        if key not in links and len(links) > 50:
            return 0
        l = links.setdefault(key, {"way": way, "nonce": 0, "count": 0, "both": 0})
        if l["nonce"] and msg.get("ack") == str(l["nonce"]):
            l["both"] = time.time()
        l.update({f: str(msg.get(f, ""))[:80] for f in FIELDS})
        l["nonce"] += 1
        l["count"] += 1
        l["seen"] = time.time()
        return l["nonce"]


def state():
    now = time.time()
    with lock:
        rows = [dict(l, age=round(now - l["seen"], 1),
                     ok=now - l["seen"] < 5 and now - l["both"] < 5) for l in links.values()]
    return {"rows": sorted(rows, key=lambda r: (r["term"], r["way"])),
            "folders": len(glob.glob(MT5_GLOB))}


def files_loop():
    """Запасной путь для MT5: обмен через общую папку терминалов."""
    seen = {}
    while True:
        for path in glob.glob(os.path.join(MT5_GLOB, "svyaz_out_*.txt")):
            try:
                with open(path, encoding="utf-8", errors="replace") as f:
                    text = f.read().strip()
                if not text.endswith("end=1") or seen.get(path) == text:
                    continue
                first = path not in seen
                seen[path] = text
                if first and time.time() - os.path.getmtime(path) > 5:
                    continue  # файл от прошлого запуска
                nonce = ping("файл", {k: v[0] for k, v in parse_qs(text).items()})
                with open(path.replace("svyaz_out_", "svyaz_in_"), "w") as f:
                    f.write(str(nonce))
            except OSError as e:
                print("Файл не прочитан:", e)
        time.sleep(0.2)


PAGE = """<!doctype html><html lang="ru"><meta charset="utf-8"><title>Проверка связи</title>
<style>body{font:16px -apple-system,sans-serif;margin:32px;background:#f4f4f5;color:#18181b}
.c{background:#fff;border-left:8px solid #dc2626;padding:12px 18px;margin:12px 0;border-radius:6px}
.c.ok{border-color:#16a34a}b{font-size:18px}small{color:#52525b}</style>
<h1>Проверка связи</h1><p>Сделки эта версия открывать не умеет.</p><div id="l"></div><small id="f"></small>
<script>
async function go(){const l=document.getElementById('l'),f=document.getElementById('f');
try{const s=await(await fetch('/state')).json();l.textContent='';
if(!s.rows.length)l.textContent='Пока никто не подключился. Запусти роботов в терминалах.';
for(const r of s.rows){const d=document.createElement('div');d.className='c'+(r.ok?' ok':'');
const b=document.createElement('b');b.textContent=(r.ok?'✅ ':'❌ ')+r.term+', счёт '+r.account+' ('+r.way+')';
const p=document.createElement('div');p.textContent=r.symbol+'  '+r.bid+' / '+r.ask+', свободная маржа '+r.margin;
const m=document.createElement('small');m.textContent=(r.ok?'Связь в обе стороны':(r.age<5?'Сообщения приходят, но ответ до терминала не доходит':'Молчит '+r.age+' с'))
+'. Ответ за '+(r.rtt||'?')+' мс, сообщений: '+r.count+(r.note?'. '+r.note:'');
d.append(b,p,m);l.append(d)}
f.textContent='Папок MT5 найдено: '+s.folders}catch(e){l.textContent='Окно остановлено. Запусти его заново.'}}
go();setInterval(go,1000)</script></html>"""


class Handler(BaseHTTPRequestHandler):
    def do_GET(self):
        u = urlparse(self.path)
        kind = "text/plain"
        if u.path == "/ping":
            body = str(ping("сеть", {k: v[0] for k, v in parse_qs(u.query).items()}))
        elif u.path == "/state":
            body, kind = json.dumps(state(), ensure_ascii=False), "application/json"
        elif u.path == "/":
            body, kind = PAGE, "text/html"
        else:
            return self.send_error(404)
        data = body.encode()
        self.send_response(200)
        self.send_header("Content-Type", kind + "; charset=utf-8")
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def log_message(self, *a):
        pass


if __name__ == "__main__":
    try:
        srv = ThreadingHTTPServer(("127.0.0.1", PORT), Handler)
    except OSError as e:
        sys.exit("Не запустилось (%s). Возможно, окно уже открыто: http://127.0.0.1:%d" % (e, PORT))
    threading.Thread(target=files_loop, daemon=True).start()
    print("Окно: http://127.0.0.1:%d  Остановить: Ctrl + C" % PORT, flush=True)
    if "--no-browser" not in sys.argv:
        webbrowser.open("http://127.0.0.1:%d" % PORT)
    try:
        srv.serve_forever()
    except KeyboardInterrupt:
        pass
