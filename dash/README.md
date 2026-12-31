# Кабинет торгового журнала

https://trade.169-58-109-159.sslip.io — сайт со входом. Читает журнал (`tools/sheets.js`: `weekly`, `getStats`, `getWords`), пишет только комментарий к сделке (`setComment`).

- `server.py` — вход и данные, `127.0.0.1:8092`; сервис `trade-dash` (`trade-dash.service`), наружу через stunnel `[trade-dash]`.
- `web/app.js` — все расчёты и экраны. Правила счетов (фаза, порог, цель) — `RULES` вверху файла, меняются руками.
- Данные и логины: `~/.local/share/trade-dash` (не в git).
- Новый пароль: `python3 dash/server.py passwd kirill`.
- Сертификат продлевает certbot, копирует хук `/etc/letsencrypt/renewal-hooks/deploy/stunnel-dash.sh`.
