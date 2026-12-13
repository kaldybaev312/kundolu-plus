// Чтение тематического плана из Excel (.xlsx / .xlsm) — из Buffer, без записи на диск.
import ExcelJS from 'exceljs';

const TOPIC_WORDS = ['тема', 'темы', 'наименование', 'тақырып', 'тема урока', 'тема занятия'];
const TASK_WORDS = ['дз', 'д/з', 'домаш', 'задани', 'үй тапшырма', 'тапшырма'];
const HEADER_SCAN_ROWS = 15;

export class ExcelError extends Error {
  constructor(message) { super(message); this.name = 'ExcelError'; }
}

/** @param {Buffer|ArrayBuffer} buffer */
export async function openWorkbook(buffer, filename = '') {
  if (filename && !/\.(xlsx|xlsm)$/i.test(filename)) {
    throw new ExcelError('Нужен файл .xlsx или .xlsm (старый .xls сохраните заново в Excel)');
  }
  const wb = new ExcelJS.Workbook();
  try {
    await wb.xlsx.load(buffer);
  } catch (e) {
    throw new ExcelError('Не удалось открыть Excel: ' + (e?.message || e));
  }
  if (!wb.worksheets.length) throw new ExcelError('В файле нет листов');
  return wb;
}

export const sheetNames = (wb) => wb.worksheets.map((ws) => ws.name);

function pad(n) { return String(n).padStart(2, '0'); }

/** Значение ячейки → текст (как data_only=True в openpyxl: у формул берётся результат). */
export function cellText(v) {
  if (v === null || v === undefined) return '';
  if (v instanceof Date) return `${pad(v.getUTCDate())}.${pad(v.getUTCMonth() + 1)}.${v.getUTCFullYear()}`;
  if (typeof v === 'number') return Number.isInteger(v) ? String(v) : String(v);
  if (typeof v === 'boolean') return v ? 'True' : 'False';
  if (typeof v === 'object') {
    if (Array.isArray(v.richText)) return cellText(v.richText.map((p) => p.text).join(''));
    if ('result' in v) return cellText(v.result);
    if ('formula' in v || 'sharedFormula' in v) return '';
    if ('text' in v) return cellText(v.text);
    if ('error' in v) return '';
    return '';
  }
  return String(v).replace(/[ \t]+/g, ' ').trim();
}

function pickSheet(wb, sheet) {
  if (!sheet) {
    const active = wb.views?.[0]?.activeTab ?? 0;
    return wb.worksheets[active] || wb.worksheets[0];
  }
  const ws = wb.getWorksheet(sheet);
  if (!ws) throw new ExcelError(`Лист «${sheet}» не найден`);
  return ws;
}

export function columnIndex(letter) {
  const s = String(letter || '').trim().toUpperCase();
  if (!/^[A-Z]{1,3}$/.test(s)) throw new ExcelError(`Неверное имя столбца: «${letter}»`);
  let n = 0;
  for (const ch of s) n = n * 26 + (ch.charCodeAt(0) - 64);
  if (n > 16384) throw new ExcelError(`Неверное имя столбца: «${letter}»`);
  return n;
}

export function columnLetter(n) {
  let s = '';
  while (n > 0) { const r = (n - 1) % 26; s = String.fromCharCode(65 + r) + s; n = Math.floor((n - 1) / 26); }
  return s;
}

/** Каждая ячейка объединённого диапазона получает значение левой верхней. */
function mergedValueMap(ws) {
  const map = new Map();
  for (const range of ws.model.merges || []) {
    const [a, b] = range.split(':');
    const tl = ws.getCell(a), br = ws.getCell(b || a);
    const value = tl.value;
    for (let r = tl.row; r <= br.row; r++) for (let c = tl.col; c <= br.col; c++) map.set(`${r},${c}`, value);
  }
  return map;
}

function rawValue(ws, merged, r, c) {
  const key = `${r},${c}`;
  if (merged.has(key)) return merged.get(key);
  return ws.getCell(r, c).value;
}

/** Ищет заголовки «Тема» и «Домашнее задание» в первых строках листа. */
export function detectLayout(wb, sheet = '') {
  const ws = pickSheet(wb, sheet);
  const cols = Math.max(ws.columnCount, ws.actualColumnCount || 0);
  for (let r = 1; r <= Math.min(HEADER_SCAN_ROWS, ws.rowCount); r++) {
    let topic = null, task = null;
    for (let c = 1; c <= cols; c++) {
      const cell = ws.getCell(r, c);
      if (cell.isMerged && cell.master !== cell) continue; // как в openpyxl: значение только у левой верхней
      const text = cellText(cell.value).toLowerCase();
      if (!text || text.length > 60) continue;
      if (task === null && TASK_WORDS.some((w) => text.includes(w))) task = c;
      else if (topic === null && TOPIC_WORDS.some((w) => text.includes(w))) topic = c;
    }
    if (topic && task && topic !== task) {
      return { sheet: ws.name, topic_col: columnLetter(topic), task_col: columnLetter(task), start_row: r + 1 };
    }
  }
  return null;
}

/** Как detectLayout, но смотрит и другие листы (план часто не на первом). */
export function detectLayoutAny(wb, preferred = '') {
  const names = sheetNames(wb);
  const order = [...(names.includes(preferred) ? [preferred] : []), ...names.filter((n) => n !== preferred)];
  for (const name of order) {
    const layout = detectLayout(wb, name);
    if (layout) return layout;
  }
  return null;
}

/**
 * Строки от start_row до последней заполненной.
 * keepBlank: пустая строка внутри плана остаётся уроком без данных, чтобы темы не съезжали на другие даты.
 * @returns {{number: number, topic: string, task: string}[]}
 */
export function readRows(wb, layout, keepBlank = true) {
  const start = Number(layout.start_row);
  if (!Number.isInteger(start) || start < 1) throw new ExcelError('Первая строка должна быть не меньше 1');
  const ti = columnIndex(layout.topic_col), di = columnIndex(layout.task_col);
  const ws = pickSheet(wb, layout.sheet);
  const merged = mergedValueMap(ws);
  const rows = [];
  for (let r = start; r <= ws.rowCount; r++) {
    const topic = cellText(rawValue(ws, merged, r, ti)), task = cellText(rawValue(ws, merged, r, di));
    if (keepBlank || topic || task) rows.push({ number: r, topic, task });
  }
  while (rows.length && !rows.at(-1).topic && !rows.at(-1).task) rows.pop();
  return rows;
}
