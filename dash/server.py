"""Кабинет торгового журнала (127.0.0.1:8092, наружу — через stunnel по SNI).

Данные читаются из Google-таблицы (tools/sheets.js: weekly + getStats) и лежат снимком в DATA_DIR.
Пишет кабинет только одно: комментарий к сделке (POST /api/comment → setComment).
Обновление: раз в 30 минут и при открытии страницы, если снимок старше 2 минут.
Вход: логин + пароль (scrypt), сессия — случайный токен в cookie, в базе только его SHA-256.
Отдельно от клиентского дашборда: своя база, свой сервис (trade-dash.service).
Пароль: python3 dash/server.py passwd <логин>  (пароль печатается один раз; старые сессии закрываются).
"""
import hashlib
import hmac
import json
import logging
import os
import re
import secrets
import sqlite3
import subprocess
import sys
import threading
import time
from http.cookies import SimpleCookie
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import parse_qs, urlparse

log = logging.getLogger("trade-dash")
HERE = Path(__file__).resolve().parent
DATA_DIR = Path(os.environ.get("TRADE_DASH_DATA", Path.home() / ".local/share/trade-dash"))
COOKIE = "tj_s"
SESSION_DAYS = 90
REFRESH, STALE = 30 * 60, 2 * 60
FAIL_WINDOW, FAIL_PER_LOGIN, FAIL_TOTAL = 15 * 60, 8, 60

SCHEMA = """
CREATE TABLE IF NOT EXISTS users (login TEXT PRIMARY KEY, salt BLOB NOT NULL, pw BLOB NOT NULL);
CREATE TABLE IF NOT EXISTS sessions (token TEXT PRIMARY KEY, login TEXT NOT NULL, expires INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS fails (login TEXT NOT NULL, ts INTEGER NOT NULL);
"""


def db():
    con = sqlite3.connect(DATA_DIR / "users.db", timeout=30)
    con.executescript(SCHEMA)
    return con


def pw_hash(password, salt):
    return hashlib.scrypt(password.encode(), salt=salt, n=2 ** 14, r=8, p=1, dklen=32)


def sha(token):
    return hashlib.sha256((token or "").encode()).hexdigest()


def set_password(login, password):
    salt = secrets.token_bytes(16)
    with db() as con:
        con.execute("INSERT OR REPLACE INTO users VALUES (?,?,?)", (login, salt, pw_hash(password, salt)))
        con.execute("DELETE FROM sessions WHERE login=?", (login,))


def check_login(login, password):
    login, now = login.lower().strip()[:64], int(time.time())
    with db() as con:
        con.execute("DELETE FROM fails WHERE ts < ?", (now - FAIL_WINDOW,))
        if (con.execute("SELECT COUNT(*) FROM fails WHERE login=?", (login,)).fetchone()[0] >= FAIL_PER_LOGIN
                or con.execute("SELECT COUNT(*) FROM fails").fetchone()[0] >= FAIL_TOTAL):
            return "locked"
        row = con.execute("SELECT salt, pw FROM users WHERE login=?", (login,)).fetchone()
        given = pw_hash(password, row[0] if row else b"0" * 16)      # считаем всегда: одинаковое время ответа
        if row and hmac.compare_digest(given, row[1]):
            con.execute("DELETE FROM fails WHERE login=?", (login,))
            return "ok"
        con.execute("INSERT INTO fails VALUES (?,?)", (login, now))
        return "bad"


def new_session(login):
    token, now = secrets.token_urlsafe(32), int(time.time())
    with db() as con:
        con.execute("DELETE FROM sessions WHERE expires < ?", (now,))
        con.execute("INSERT INTO sessions VALUES (?,?,?)", (sha(token), login.lower().strip(), now + SESSION_DAYS * 86400))
    return token


def logged_in(token):
    if not token:
        return False
    with db() as con:
        return bool(con.execute("SELECT 1 FROM sessions WHERE token=? AND expires > ?", (sha(token), int(time.time()))).fetchone())


# ---------------------------------------------------------------- данные

class Journal:
    def __init__(self):
        self.path = DATA_DIR / "journal.json"
        self.busy = threading.Lock()
        self.failed = False
        try:
            self.snap = json.loads(self.path.read_text())
        except (OSError, ValueError):
            self.snap = None

    def _ask(self, payload):
        p = subprocess.run(["node", str(HERE.parent / "tools/sheets.js"), json.dumps(payload)],
                           capture_output=True, text=True, timeout=120)
        if p.returncode:
            raise RuntimeError("sheets.js: код %s" % p.returncode)
        res = json.loads(p.stdout)
        if not res.get("success"):
            raise RuntimeError("таблица ответила ошибкой")
        return res["data"]

    def refresh(self):
        """True — данные свежие. Одновременно идёт не больше одного запроса к таблице."""
        with self.busy:
            if self.snap and time.time() - self.snap["at"] < STALE:
                return
            try:
                week, stats = self._ask({"action": "weekly", "days": 3650}), self._ask({"action": "getStats"})
                words = self._ask({"action": "getWords"})["words"]
                if self.snap and week["count"] < len(self.snap["trades"]) / 2:
                    raise RuntimeError("сделок стало вдвое меньше — снимок не меняю")
                snap = {"at": int(time.time()), "trades": week["trades"], "props": stats["props"], "month": stats["month"], "words": words}
                tmp = self.path.with_suffix(".tmp")
                tmp.write_text(json.dumps(snap, ensure_ascii=False))
                tmp.replace(self.path)
                self.snap, self.failed = snap, False
            except Exception as e:
                self.failed = True
                log.error("Не обновил журнал: %s", e)

    def comment(self, row, opened_at, text):
        """Сначала таблица, потом снимок. Снимок правим отдельно: если как раз идёт обновление, ждать его незачем."""
        self._ask({"action": "setComment", "row": row, "opened": re.sub(r"\D", "", opened_at), "text": text})
        threading.Thread(target=self._patch, args=(opened_at, text), daemon=True).start()

    def _patch(self, opened_at, text):
        with self.busy:
            for t in (self.snap or {}).get("trades", []):
                if t["openedAt"] == opened_at:
                    t["comment"] = text

    def loop(self):
        while True:
            self.refresh()
            time.sleep(REFRESH)


# ---------------------------------------------------------------- HTTP

CSP = ("default-src 'none'; img-src 'self' https://s3.tradingview.com; style-src 'self' 'unsafe-inline'; script-src 'self'; "
       "connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'")
HTML, JS = "text/html; charset=utf-8", "application/javascript; charset=utf-8"
FILES = {"/": ("index.html", HTML, True), "/app.js": ("app.js", JS, True), "/style.css": ("style.css", "text/css", False),
         "/icon.svg": ("icon.svg", "image/svg+xml", False),
         "/login": ("login.html", HTML, False), "/login.js": ("login.js", JS, False)}
journal = None


class Handler(BaseHTTPRequestHandler):
    server_version, sys_version = "tj", ""
    timeout = 30

    def log_message(self, *a):
        pass

    def send(self, code, body=b"", ctype="text/plain; charset=utf-8", headers=()):
        self.send_response(code)
        for k, v in (("Content-Type", ctype), ("Content-Length", str(len(body))), ("Content-Security-Policy", CSP),
                     ("X-Content-Type-Options", "nosniff"), ("Referrer-Policy", "same-origin"), ("X-Robots-Tag", "noindex"),
                     ("Strict-Transport-Security", "max-age=31536000"), ("Cache-Control", "no-store"), *headers):
            self.send_header(k, v)
        self.end_headers()
        if self.command != "HEAD":
            self.wfile.write(body)

    def go(self, to, *headers):
        self.send(303, headers=(("Location", to), *headers))

    def token(self):
        c = SimpleCookie(self.headers.get("Cookie") or "")
        return c[COOKIE].value if COOKIE in c else None

    def cookie(self, value, age):
        return "Set-Cookie", f"{COOKIE}={value}; Path=/; Max-Age={age}; HttpOnly; Secure; SameSite=Lax"

    def do_HEAD(self):
        self.do_GET()

    def do_GET(self):
        u, ok = urlparse(self.path), logged_in(self.token())
        if u.path in FILES:
            name, ctype, private = FILES[u.path]
            if private and not ok:
                return self.go("/login")
            if u.path == "/login" and ok:
                return self.go("/")
            return self.send(200, (HERE / "web" / name).read_bytes(), ctype)
        if u.path == "/api/data":
            if not ok:
                return self.send(401, b"{}", "application/json")
            if "fresh" in parse_qs(u.query, keep_blank_values=True) or not journal.snap:
                journal.refresh()
            if not journal.snap:
                return self.send(503, b"{}", "application/json")
            body = json.dumps({**journal.snap, "failed": journal.failed}, ensure_ascii=False).encode()
            return self.send(200, body, "application/json; charset=utf-8")
        self.send(404, b"not found")

    def do_POST(self):
        site, origin = self.headers.get("Sec-Fetch-Site"), self.headers.get("Origin")
        same = site in ("same-origin", "none") if site else not origin or urlparse(origin).netloc == self.headers.get("Host")
        if not same:
            return self.send(403, b"forbidden")
        try:
            n = int(self.headers.get("Content-Length") or 0)
        except ValueError:
            n = -1
        if not 0 <= n <= (32768 if self.path == "/api/comment" else 4096):   # 2000 букв кириллицы — до 12 КБ
            return self.send(413, b"too large")
        form = parse_qs(self.rfile.read(n).decode("utf-8", "replace"))
        if self.path == "/api/comment":
            return self.comment(form)
        if self.path == "/login":
            login = form.get("login", [""])[0]
            res = check_login(login, form.get("password", [""])[0])
            if res == "ok":
                return self.go("/", self.cookie(new_session(login), SESSION_DAYS * 86400))
            return self.go("/login?e=" + res)
        if self.path == "/logout":
            with db() as con:
                con.execute("DELETE FROM sessions WHERE token=?", (sha(self.token()),))
            return self.go("/login", self.cookie("", 0))
        self.send(404, b"not found")

    def comment(self, form):
        if not logged_in(self.token()):
            return self.send(401, b"{}", "application/json")
        row, opened = form.get("row", [""])[0], form.get("openedAt", [""])[0]
        text = form.get("text", [""])[0].replace("\r\n", "\n").strip()
        if not re.fullmatch(r"\d{1,6}", row) or not re.fullmatch(r"\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d", opened) or len(text) > 2000:
            return self.send(400, b"{}", "application/json")
        try:
            journal.comment(int(row), opened, text)
        except Exception as e:
            log.error("Комментарий не записан: %s", type(e).__name__)
            return self.send(502, b"{}", "application/json")
        self.send(200, b"{}", "application/json")


def main():
    global journal
    os.umask(0o077)
    DATA_DIR.mkdir(parents=True, exist_ok=True)
    if sys.argv[1:2] == ["passwd"]:
        password = secrets.token_urlsafe(12)
        set_password(sys.argv[2].lower().strip(), password)
        return print(password)
    logging.basicConfig(level=logging.INFO, format="%(levelname)s %(message)s")
    db().close()
    journal = Journal()
    threading.Thread(target=journal.loop, daemon=True).start()
    port = int(os.environ.get("TRADE_DASH_PORT", "8092"))
    log.info("Кабинет слушает 127.0.0.1:%s", port)
    ThreadingHTTPServer(("127.0.0.1", port), Handler).serve_forever()


if __name__ == "__main__":
    main()
