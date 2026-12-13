import { test } from 'node:test';
import assert from 'node:assert/strict';
import ExcelJS from 'exceljs';
import JSZip from 'jszip';
import { detectBook, detectGrid, openBook, rowsFromGrid } from '../src/ktp.js';

async function xlsx(build) { const wb = new ExcelJS.Workbook(); build(wb); return Buffer.from(await wb.xlsx.writeBuffer()); }

async function docx(paragraphs, rows) {
  const p = (t) => `<w:p><w:r><w:t>${t}</w:t></w:r></w:p>`;
  const tc = (t, span) => `<w:tc>${span ? `<w:tcPr><w:gridSpan w:val="${span}"/></w:tcPr>` : ''}${p(t)}</w:tc>`;
  const tbl = `<w:tbl>${rows.map((r) => `<w:tr>${r.map((c) => (Array.isArray(c) ? tc(c[0], c[1]) : tc(c))).join('')}</w:tr>`).join('')}</w:tbl>`;
  const zip = new JSZip();
  zip.file('word/document.xml', `<?xml version="1.0"?><w:document xmlns:w="x"><w:body>${paragraphs.map(p).join('')}${tbl}</w:body></w:document>`);
  return zip.generateAsync({ type: 'nodebuffer' });
}

test('КТП в Excel: шапка ниже названия, нумерация, разделы, итого, часы', async () => {
  const buf = await xlsx((wb) => {
    const ws = wb.addWorksheet('КТП');
    ws.addRows([
      ['Календарно-тематический план'],             // «тематический» — не заголовок столбца
      ['Предмет: Основы программирования, группа WEBp-26'],
      [],
      ['№', 'Наименование разделов и тем', 'Кол-во часов', 'Домашнее задание'],
      ['1', '2', '3', '4'],                          // строка нумерации
      ['', 'Раздел 1. Введение', '6', ''],
      ['1', 'Что такое алгоритм', '2', 'Читать §1'],
      ['2', 'Переменные и типы', '4', 'Задачи 1–5'],
      ['', 'Итого по разделу', '6', ''],
      ['3', 'Условия', '2', ''],
    ]);
    ws.mergeCells('B6:D6');
  });
  const b = await openBook(buf, 'ktp.xlsx');
  assert.match(b.title, /Основы программирования/);
  const l = detectBook(b);
  assert.deepEqual(l, { sheet: 'КТП', topic_col: 'B', task_col: 'D', hours_col: 'C', start_row: 5 });
  assert.deepEqual(rowsFromGrid(b.grid(l.sheet), l, { keepBlank: false }).map((r) => r.topic), ['Что такое алгоритм', 'Переменные и типы', 'Условия']);
  const byHours = rowsFromGrid(b.grid(l.sheet), l, { keepBlank: false, hoursPerLesson: 2 });
  assert.deepEqual(byHours.map((r) => [r.topic, r.task]), [
    ['Что такое алгоритм', 'Читать §1'], ['Переменные и типы', ''], ['Переменные и типы', 'Задачи 1–5'], ['Условия', '']]);
});

test('КТП без столбца ДЗ тоже распознаётся', () => {
  const l = detectGrid([['№', 'Тема урока', 'Часы', 'Дата'], ['1', 'Введение', '2', '']]);
  assert.deepEqual(l, { topic_col: 'B', task_col: '', hours_col: 'C', start_row: 2 });
  assert.equal(detectGrid([['Календарно-тематический план'], ['что-то']]), null);
});

test('КТП в Word: текст до таблицы, объединённые ячейки разделов', async () => {
  const buf = await docx(['ПЛ №3', 'КТП по предмету «Электрооборудование автомобилей»'], [
    ['№', 'Тема занятия', 'Кол-во часов', 'Задание на дом'],
    [['Модуль 1. Аккумуляторы', 4]],
    ['1', 'Устройство АКБ', '2', 'Конспект'],
    ['2', 'Зарядка & обслуживание', '2', ''],
  ]);
  const b = await openBook(buf, 'КТП авто.docx');
  assert.equal(b.kind, 'docx');
  assert.match(b.title, /Электрооборудование/);
  const l = detectBook(b);
  assert.equal(l.sheet, 'Таблица 1');
  assert.deepEqual(rowsFromGrid(b.grid(l.sheet), l, { keepBlank: false }).map((r) => r.topic), ['Устройство АКБ', 'Зарядка & обслуживание']);
});

test('старые форматы — понятная ошибка', async () => {
  await assert.rejects(openBook(Buffer.from('x'), 'a.doc'), /docx/);
  await assert.rejects(openBook(Buffer.from('x'), 'a.docx'), /Word/);
});
