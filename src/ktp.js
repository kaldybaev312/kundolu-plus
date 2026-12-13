// КТП (календарно-тематический план) в любом привычном виде: Excel (.xlsx/.xlsm) или Word (.docx).
// Находит таблицу, столбцы «Тема», «ДЗ» и «Часы», пропускает разделы, «Итого» и строку нумерации.
// При наличии столбца часов раскладывает тему на нужное число уроков (по умолчанию 2 часа = 1 пара).
import JSZip from 'jszip';
import { cellText, columnLetter, columnIndex, ExcelError, openWorkbook, sheetNames } from './excel.js';

const TOPIC_RE = /(^|[^а-яёөүңa-z])(тема|темы|тем|тақырып|темасы|наименование|содержание|мазмуну)([^а-яёөүңa-z]|$)/i;
const TASK_RE = /(дз|д\/з|домаш|задани|үй тапшырма|тапшырма|самостоятельн)/i;
const HOURS_RE = /(час|саат|кол-во|колич|кол\.)/i;
const SKIP_RE = /^(итого|всего|бардыгы|жалпы|резерв)/i;
const SECTION_RE = /^(раздел|модуль|бөлүм|глава|блок)\b/i;
const HEADER_SCAN_ROWS = 25;

const clean = (v) => String(v ?? '').replace(/[ \t ]+/g, ' ').trim();

// ------------------------------------------------------------ Word: таблицы из document.xml
const decodeXml = (s) => s.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, '&');

function cellTextXml(xml) {
  const parts = [];
  for (const p of xml.split(/<\/w:p>/)) {
    let t = '';
    for (const m of p.matchAll(/<w:t(?:\s[^>]*)?>([\s\S]*?)<\/w:t>|<w:tab\/>|<w:br\/>/g)) t += m[1] !== undefined ? decodeXml(m[1]) : ' ';
    if (t.trim()) parts.push(t.trim());
  }
  return clean(parts.join(' '));
}

/** Верхнего уровня таблицы .docx → [{name, rows: string[][]}] + текст до первой таблицы. Объединения по горизонтали (gridSpan) раскрываются. */
export async function readDocx(buffer) {
  let zip;
  try { zip = await JSZip.loadAsync(buffer); } catch { throw new ExcelError('Не удалось открыть Word-файл'); }
  const f = zip.file('word/document.xml');
  if (!f) throw new ExcelError('Это не похоже на файл Word (.docx)');
  const xml = await f.async('string');
  const tables = [];
  // Только таблицы верхнего уровня: вложенные редки в КТП и только путают
  let depth = 0, start = -1;
  const re = /<w:tbl>|<w:tbl\s[^>]*>|<\/w:tbl>/g;
  let m;
  while ((m = re.exec(xml))) {
    if (m[0].startsWith('</')) { depth--; if (depth === 0) tables.push(xml.slice(start, m.index)); }
    else { if (depth === 0) start = m.index; depth++; }
  }
  const title = cellTextXml(xml.slice(0, xml.search(/<w:tbl[\s>]/) >= 0 ? xml.search(/<w:tbl[\s>]/) : xml.length)).slice(0, 800);
  const out = tables.map((t, i) => {
    const rows = [];
    for (const tr of t.split(/<\/w:tr>/).slice(0, -1)) {
      const row = [];
      for (const tc of tr.split(/<\/w:tc>/).slice(0, -1)) {
        const body = tc.slice(tc.lastIndexOf('<w:tc'));
        const span = +((/<w:gridSpan w:val="(\d+)"/.exec(body) || [])[1] || 1);
        const text = cellTextXml(body);
        for (let k = 0; k < span; k++) row.push(text);
      }
      rows.push(row);
    }
    return { name: `Таблица ${i + 1}`, rows };
  });
  return { tables: out, title };
}

// ------------------------------------------------------------ единая «книга»: листы Excel или таблицы Word
export async function openBook(buffer, filename = '') {
  const lower = filename.toLowerCase();
  if (lower.endsWith('.docx')) {
    const { tables, title } = await readDocx(buffer);
    if (!tables.length) throw new ExcelError('В Word-файле нет таблиц с темами');
    return { kind: 'docx', names: tables.map((t) => t.name), title, grid: (name) => (tables.find((t) => t.name === name) || tables[0]).rows };
  }
  if (lower.endsWith('.doc')) throw new ExcelError('Старый формат .doc: откройте в Word и сохраните как .docx');
  const wb = await openWorkbook(buffer, filename || 'file.xlsx');
  const grids = new Map();
  const grid = (name) => {
    const ws = (name && wb.getWorksheet(name)) || wb.worksheets[wb.views?.[0]?.activeTab ?? 0] || wb.worksheets[0];
    if (!grids.has(ws.name)) {
      const merged = new Map();
      for (const range of ws.model.merges || []) {
        const [a, b] = range.split(':'); const tl = ws.getCell(a), br = ws.getCell(b || a);
        for (let r = tl.row; r <= br.row; r++) for (let c = tl.col; c <= br.col; c++) merged.set(`${r},${c}`, tl.value);
      }
      const cols = Math.max(ws.columnCount, ws.actualColumnCount || 0);
      const rows = [];
      for (let r = 1; r <= ws.rowCount; r++) {
        const row = [];
        for (let c = 1; c <= cols; c++) row.push(cellText(merged.has(`${r},${c}`) ? merged.get(`${r},${c}`) : ws.getCell(r, c).value));
        rows.push(row);
      }
      grids.set(ws.name, rows);
    }
    return grids.get(ws.name);
  };
  const names = sheetNames(wb);
  const first = grid(names[0]);
  const title = clean(first.slice(0, 10).map((r) => r.filter(Boolean).join(' ')).join(' ')).slice(0, 800);
  return { kind: 'xlsx', names, title, grid };
}

// ------------------------------------------------------------ поиск столбцов
/** Строка заголовка с «Темой» (+ ДЗ, + часы) в первых строках таблицы. */
export function detectGrid(rows) {
  let best = null;
  for (let r = 0; r < Math.min(HEADER_SCAN_ROWS, rows.length); r++) {
    let topic = -1, task = -1, hours = -1;
    const row = rows[r] || [];
    for (let c = 0; c < row.length; c++) {
      const t = clean(row[c]).toLowerCase();
      if (!t || t.length > 70) continue;
      if (c > 0 && clean(row[c - 1]).toLowerCase() === t) continue; // продолжение объединённой ячейки
      if (task < 0 && TASK_RE.test(t)) task = c;
      else if (hours < 0 && HOURS_RE.test(t) && t.length < 40) hours = c;
      else if (topic < 0 && TOPIC_RE.test(t)) topic = c;
    }
    if (topic < 0) continue;
    const score = 2 + (task >= 0 ? 2 : 0) + (hours >= 0 ? 1 : 0);
    if (!best || score > best.score) best = { score, r, topic, task, hours };
    if (score >= 4) break;
  }
  if (!best) return null;
  return {
    topic_col: columnLetter(best.topic + 1),
    task_col: best.task >= 0 ? columnLetter(best.task + 1) : '',
    hours_col: best.hours >= 0 ? columnLetter(best.hours + 1) : '',
    start_row: best.r + 2,
  };
}

/** Перебрать листы/таблицы, начиная с preferred; первая подходящая. */
export function detectBook(book, preferred = '') {
  const order = [...(book.names.includes(preferred) ? [preferred] : []), ...book.names.filter((n) => n !== preferred)];
  for (const name of order) {
    const l = detectGrid(book.grid(name));
    if (l) return { sheet: name, ...l };
  }
  return null;
}

const num = (s) => { const v = parseFloat(String(s).replace(',', '.')); return Number.isFinite(v) ? v : 0; };
const isNumbering = (row) => { const f = row.map(clean).filter(Boolean); return f.length >= 2 && f.every((x) => /^\d{1,2}$/.test(x)); };

/**
 * Строки плана. hoursPerLesson > 0 и есть столбец часов → тема занимает round(часы / hoursPerLesson) уроков
 * (ДЗ — на последнем). keepBlank: пустая строка — урок без темы.
 * @returns {{number, topic, task}[]}
 */
export function rowsFromGrid(rows, layout, { keepBlank = true, hoursPerLesson = 0 } = {}) {
  const start = Number(layout.start_row);
  if (!Number.isInteger(start) || start < 1) throw new ExcelError('Первая строка должна быть не меньше 1');
  const ti = columnIndex(layout.topic_col) - 1;
  const di = layout.task_col ? columnIndex(layout.task_col) - 1 : -1;
  const hi = layout.hours_col ? columnIndex(layout.hours_col) - 1 : -1;
  const out = [];
  for (let r = start - 1; r < rows.length; r++) {
    const row = rows[r] || [];
    const topic = clean(row[ti]), task = di >= 0 ? clean(row[di]) : '';
    if (isNumbering(row)) continue;
    if (topic && (SKIP_RE.test(topic) || SECTION_RE.test(topic))) continue;
    if (topic && di >= 0 && topic === task && topic.length > 3) continue; // строка раздела на всю ширину
    if (!topic && !task) { if (keepBlank) out.push({ number: r + 1, topic: '', task: '' }); continue; }
    const n = hoursPerLesson > 0 && hi >= 0 && num(row[hi]) > 0 ? Math.max(1, Math.round(num(row[hi]) / hoursPerLesson)) : 1;
    for (let k = 0; k < n; k++) out.push({ number: r + 1, topic, task: k === n - 1 ? task : '' });
  }
  while (out.length && !out.at(-1).topic && !out.at(-1).task) out.pop();
  // пустые строки до первой темы — это хвост шапки, а не уроки
  while (out.length && !out[0].topic && !out[0].task) out.shift();
  return out;
}
