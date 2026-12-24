const e = new URLSearchParams(location.search).get('e'), box = document.getElementById('err');
if (e) { box.hidden = false; box.textContent = e === 'locked' ? 'Слишком много попыток. Подожди 15 минут.' : 'Неверный логин или пароль.'; }
