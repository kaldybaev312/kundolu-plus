# Э-Күндөлүк — темы и ДЗ из Excel (Node.js, v16)

Веб-версия программы на Node.js + Express. Переносит темы и домашние задания
из тематического плана (Excel) в журнал `kundoluk.edu.gov.kg`.

Сервер ничего не хранит. Токен живёт во вкладке браузера, а Excel-файлы и расписание лежат в памяти браузера.
Пароль никуда не записывается. Excel разбирается в памяти сервера и сразу забывается.

## Запуск

```bash
npm install
npm start            # http://localhost:8000
HOST=0.0.0.0 npm start   # доступ с других устройств сети лицея
npm test             # тесты без сети (поддельный журнал)
```

Нужен Node.js 18.17+.

## Вход: закладка «⚡» (как в Kundoluk+)

1. Откройте программу, нажмите «Войти» и **перетащите** зелёную кнопку «⚡ Войти в темы и оценки» на панель закладок
   (нет панели — Ctrl+Shift+B в Chrome, ⌘⇧B в Safari). Это делается один раз для каждого адреса программы:
   у `localhost:8000`, `127.0.0.1:8000` и адреса на Vercel будут разные закладки.
2. Войдите на kundoluk.edu.gov.kg как обычно.
3. Нажмите закладку «⚡» на странице Kundoluk.
   * Если программа уже открыта, токен придёт в её вкладку без перезагрузки, и введённые оценки сохранятся.
     На секунду откроется и сама закроется служебная вкладка.
   * Если программа закрыта, она откроется уже с выполненным входом.

Закладка ищет действующий токен Kundoluk (`iss: MONKundoluk`) в памяти сайта (localStorage, sessionStorage, cookie)
и передаёт его только программе: через `postMessage`, который принимается только с `https://kundoluk.edu.gov.kg`,
или через `#kd_token` в адресе, откуда токен сразу стирается. На сервер программы токен не сохраняется.
Когда сессия Kundoluk (около 4 часов) кончится, просто нажмите закладку ещё раз.
Запасные способы — логин с паролем и «Вставить токен вручную» — остались в окне входа.

## Встроить в свой Express-проект

```js
import express from 'express';
import { createApp, createRouter } from 'kundoluk-web'; // или './kundoluk-node/src/index.js'

const app = express();

// Вариант 1: страница + API под префиксом → https://ваш-сайт/kundoluk/
app.use('/kundoluk', createApp());

// Вариант 2: только API (свой фронтенд, React и т.п.) → /api/kundoluk/...
app.use('/api/kundoluk', createRouter());
```

Подключить из соседней папки: `npm install ../kundoluk-node`.

## Использовать без браузера (скрипт, бот, cron)

```js
import { Session, JournalApi, loadYear, excel, loadState, buildPlan, autoOffset, runBatch, todayLocal } from 'kundoluk-web';
import fs from 'node:fs';

const s = new Session(process.env.KUNDOLUK_TOKEN);   // токен из браузера
await s.ensureFresh();
const api = new JournalApi(s.http);
const today = todayLocal();

const subjects = await loadYear(api, today);           // все предметы и уроки года с точными ID
const subj = subjects.find((x) => x.title.includes('Информатика'));

const wb = await excel.openWorkbook(fs.readFileSync('plan.xlsx'), 'plan.xlsx');
const rows = excel.readRows(wb, excel.detectLayoutAny(wb));

const window = await api.editWindow(today);
const st = await loadState(api, subj.lessons, today);
const plan = buildPlan(rows, st.lessons, st.currents, st.conflicts, autoOffset(rows, st.currents) ?? 0, window);

const todo = plan.filter((i) => i.status === 'Заполнить');   // только пустые
const results = await runBatch(api, todo, st.lessons, window, false);
console.table(results.map((r) => ({ day: r.item.lesson.day, status: r.status, msg: r.message })));
```

## Оценки (вкладка «Оценки»): таблица как в Excel

Строки — ученики, столбцы — все уроки за период (2 недели, месяц, 3 месяца, год или свои даты).
Сайт отдаёт оценки только по нескольким урокам за раз, поэтому программа сама склеивает период из нескольких запросов.

* **Выделение:** клик по ячейке; Shift+клик или протягивание мышью — диапазон; клик по дате — весь столбец; Ctrl+A — всё.
* **Ввод:** 1–5 или Н ставится во все выделенные ячейки сразу. Одна ячейка → курсор уходит вниз.
  Delete очищает ввод. Стрелки, Enter и Tab работают как в Excel. На телефоне есть кнопки 5 4 3 2 Н ⌫.
* **Ctrl+V из Excel:** блок оценок вставляется от выбранной ячейки. Если первый столбец — ФИО, каждая строка
  ложится своему ученику, даже если порядок другой. Ненайденные ученики выводятся списком.
* **Ctrl+C** копирует выделенное обратно в Excel.
* Цвета: синий — новая, жёлтый — замена (4→5), серый зачёркнутый — не будет записана (замена выключена).
  После записи: зелёный — подтверждено сайтом, красный — ошибка.
* «Средняя» пересчитывается сразу с учётом введённого.

### Авто по итоговой
1. Впишите итог (2–5) в столбец «Итог». Можно вставить столбцом из Excel вместе с ФИО или нажать «Итог = текущая средняя».
2. Выберите, сколько оценок поставить каждому (или «во все пустые»), и минимальную оценку.
3. «Подобрать оценки»: в пустые прошедшие уроки подставляются оценки вразброс так,
   чтобы средняя вместе с уже стоящими округлялась до итога (2,5→3; 3,5→4; 4,5→5):
   * у каждого ученика свои даты: период делится на равные части, в каждой — случайный урок;
   * оценки вокруг итога (для 4: в основном 4, иногда 5 или 3), средние у всех разные (4,25; 3,75…);
   * «🎲 Другой вариант» — новый разброс вместо прошлого (ручной ввод не трогается).
   Если итог недостижим (мало пустых уроков, мешают старые оценки), программа скажет, что выйдет на самом деле.
   Для итога 3 при «мин. 3» и старых четвёрках возможны только тройки — поставьте «мин. 2», чтобы был разброс.
4. Проверьте таблицу и нажмите «Записать». Сначала ничего не отправляется.

### Запись
Каждый урок записывается отдельно, с проверкой до и после. В ячейке должна оказаться ровно одна нужная оценка,
а чужие оценки меняться не должны. Иначе — остановка со списком проблем.
Без флажка «Заменять существующие» ставятся только пустые ячейки; замены идут по одной.
Будущие уроки не редактируются. Кнопка «Стоп» останавливает после текущего урока.

> Не проверено на настоящем сайте: как официальный клиент заменяет существующую оценку
> (`objectId` оценки в сетке не приходит) и что он шлёт для пропуска (мы шлём `mark: 0, absent: true`,
> так пропуск выглядит в сетке). Перед массовой работой проверьте на одном ученике.

Эндпоинты: `POST /api/marks/grid {lesson}`, `POST /api/marks/plan {grid, lesson, marks, replace}`,
`POST /api/marks/write {lesson, marks: [{studentId, value: '5'|'Н'}], replace}`, `POST /api/marks/match {text, students}`,
`POST /api/marks/range {lessons}` (весь период одной таблицей), `POST /api/marks/auto {students: [{id, existing, slots, target}], min}`.
Из кода: `writeMarks(api, lesson, {studentId: parseMarkInput('5')}, false)`.

## Деплой

* **Vercel**: залейте папку в GitHub, затем на vercel.com нажмите Add New → Project → Deploy. Настройки уже лежат в `vercel.json`.
  Если сайт Э-Күндөлүк не отвечает серверу Vercel (бывает блокировка зарубежных адресов),
  запустите на компьютере или сервере в Кыргызстане.
* **Render**: New → Web Service → репозиторий; Build `npm ci --omit=dev`, Start `npm start` (или Blueprint из `render.yaml`).
  На хостинге сервер сам слушает `0.0.0.0:$PORT`.
* **Любой VPS / Railway**: `npm install && npm start` (порт берётся из `PORT`).
* **PM2**: `pm2 start server.js --name kundoluk`.

## HTTP API

Токен передаётся в заголовке `Authorization: Bearer …`. Если токен обновился, новый приходит в поле `token` любого ответа.

| Метод | Назначение |
|---|---|
| `GET /api/captcha` | `{captchaId, image, cookies}` |
| `POST /api/login` | `{username, password, captchaId, captchaText, code?, cookies?}` → `{token}` или `{needsCode}` |
| `POST /api/token` | `{token}` — вставить токен вручную |
| `POST /api/refresh` | продлить сессию |
| `GET /api/weeks` | какие недели нужны и с какой перекачивать (`refreshFrom`) |
| `GET /api/week?date=YYYY-MM-DD` | расписание недели |
| `POST /api/catalog` | `{rows}` → предметы с уроками |
| `POST /api/excel/inspect` | multipart `file`, `sheet?` → листы и найденные столбцы |
| `POST /api/excel/rows` | multipart `file, sheet, topic_col, task_col, start_row, keep_blank` → строки |
| `POST /api/state` | `{lessons}` → период редактирования, уроки (с заглушками), текущие темы, конфликты |
| `POST /api/plan` | `{rows, lessons, currents, conflicts, window, first}` → строки таблицы со статусами |
| `POST /api/write` | `{lesson, siblings, wanted, replace}` → итог одного урока; `stop: true` — прекратить пакет |

## Защита записи (как в v12)

1. `scheduleItemId` берётся только из расписания этой недели.
2. Перед записью и после неё журнал перечитывается. Если изменилась другая дата или другая пара этого дня,
   пакет останавливается («Ошибка — остановлено»).
3. Пустая ячейка Excel никогда не очищает журнал. Без флажка «Заменять» заполняются только пустые поля.
4. Уроки вне периода редактирования, который разрешает сайт, на сайт не отправляются.

## Структура

```
src/config.js        константы
src/http.js          fetch-клиент, ошибки ApiError / AuthRequired / NetworkError
src/auth.js          Session: капча, вход, 2FA, автопродление
src/journal.js       JournalApi: расписание, период, темы, запись
src/schedule.js      учебный год, недели, каталог предметов, loadYear
src/excel.js         чтение плана (exceljs): автопоиск столбцов, объединённые ячейки
src/mapping.js       сравнение, статусы, автоподбор начала, план
src/journalState.js  состояние журнала, сверка двух API, несколько пар в день
src/filler.js        запись с проверками до/после, пакет
src/marks.js         оценки: сетка, план, запись с проверкой, вставка из Excel по ФИО
src/router.js        Express: createRouter() / createApp()
public/index.html    страница (без сборки)
server.js            отдельный запуск; api/index.js — вход для Vercel
```
