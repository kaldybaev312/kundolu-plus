// Word-файл сводной ведомости по шаблону: {group} {profRu} {monthLabel} {studyYear} {curatorFullName} {TABLE}
// Таблица строится заново — столько столбцов, сколько предметов.
import JSZip from 'jszip';

const esc = (s) => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
export const PLACEHOLDERS = ['group', 'profRu', 'monthLabel', 'studyYear', 'curatorFullName', 'TABLE'];

/** Слить разорванные Word'ом плейсхолдеры: весь текст абзаца с «{» кладётся в первый w:t */
function mergeRuns(p) {
  const texts = [...p.matchAll(/<w:t(?:\s[^>]*)?>([^<]*)<\/w:t>/g)];
  const full = texts.map((m) => m[1]).join('');
  if (!/\{[A-Za-z]+\}/.test(full)) return p;
  let i = 0;
  return p.replace(/<w:t(?:\s[^>]*)?>([^<]*)<\/w:t>/g, () => (i++ === 0 ? `<w:t xml:space="preserve">${full}</w:t>` : '<w:t></w:t>'));
}

const rPr = (sz, bold) => `<w:rPr><w:rFonts w:ascii="Times New Roman" w:hAnsi="Times New Roman" w:cs="Times New Roman"/>${bold ? '<w:b/>' : ''}<w:sz w:val="${sz}"/><w:szCs w:val="${sz}"/></w:rPr>`;
function tc(text, w, { sz = 16, bold = false, rot = false, align = 'center', fill = '', vmerge = '', span = 1 } = {}) {
  return `<w:tc><w:tcPr><w:tcW w:w="${w}" w:type="dxa"/>${span > 1 ? `<w:gridSpan w:val="${span}"/>` : ''}${vmerge ? `<w:vMerge${vmerge === 'start' ? ' w:val="restart"' : ''}/>` : ''}${fill ? `<w:shd w:val="clear" w:color="auto" w:fill="${fill}"/>` : ''}${rot ? '<w:textDirection w:val="btLr"/>' : ''}<w:vAlign w:val="center"/><w:tcMar><w:left w:w="28" w:type="dxa"/><w:right w:w="28" w:type="dxa"/></w:tcMar></w:tcPr>`
    + `<w:p><w:pPr><w:spacing w:after="0" w:line="216" w:lineRule="auto"/><w:jc w:val="${align}"/></w:pPr>${text === '' ? '' : `<w:r>${rPr(sz, bold)}<w:t xml:space="preserve">${esc(text)}</w:t></w:r>`}</w:p></w:tc>`;
}
const tr = (cells, h, exact) => `<w:tr><w:trPr><w:cantSplit/>${h ? `<w:trHeight w:val="${h}" w:hRule="${exact ? 'exact' : 'atLeast'}"/>` : ''}</w:trPr>${cells.join('')}</w:tr>`;

/** sheet: {subjects:[{name}], rows:[{name, cells:[{text,mark}], avg, abs}], footer:{success,quality,avg,abs,groupSuccess,groupQuality}} */
export function tableXml(sheet, width = 10772) {
  const n = sheet.subjects.length;
  const wNo = 380, extra = 2;
  let wName = 2700, wCol = Math.floor((width - wNo - wName) / (n + extra));
  if (wCol < 260) { wCol = 260; wName = Math.max(1800, width - wNo - wCol * (n + extra)); }
  if (wCol > 700) { wCol = 700; wName = width - wNo - wCol * (n + extra); }
  const grid = `<w:tblGrid><w:gridCol w:w="${wNo}"/><w:gridCol w:w="${wName}"/>${Array(n + extra).fill(`<w:gridCol w:w="${wCol}"/>`).join('')}</w:tblGrid>`;
  const b = (k) => `<w:${k} w:val="single" w:sz="4" w:space="0" w:color="000000"/>`;
  const pr = `<w:tblPr><w:tblW w:w="${wNo + wName + wCol * (n + extra)}" w:type="dxa"/><w:jc w:val="center"/><w:tblBorders>${['top', 'left', 'bottom', 'right', 'insideH', 'insideV'].map(b).join('')}</w:tblBorders><w:tblLayout w:type="fixed"/><w:tblCellMar><w:left w:w="28" w:type="dxa"/><w:right w:w="28" w:type="dxa"/></w:tblCellMar></w:tblPr>`;
  const longest = Math.max(10, ...sheet.subjects.map((s) => s.name.length));
  const lines = Math.max(1, Math.floor((wCol - 60) / 260));
  const headH = Math.min(4400, Math.max(1500, Math.ceil(longest / lines) * (n > 18 ? 110 : 125) + 300));
  const head = tr([tc('№', wNo, { bold: true }), tc('Ф.И.О. учащегося', wName, { bold: true }),
    ...sheet.subjects.map((s) => tc(s.name, wCol, { rot: true, sz: n > 18 ? 14 : 16 })),
    tc('Средний балл', wCol, { rot: true, bold: true }), tc('Пропуски', wCol, { rot: true, bold: true })], headH, true);
  const fill = (m) => (m === 2 ? 'F8D7DA' : '');
  const body = sheet.rows.map((r, i) => tr([tc(String(i + 1), wNo), tc(r.name, wName, { align: 'left', sz: 18 }),
    ...r.cells.map((c) => tc(c.text, wCol, { fill: fill(c.mark), bold: c.mark === 2 })),
    tc(r.avg, wCol, { bold: true }), tc(r.abs ? String(r.abs) : '', wCol)], 280));
  const f = sheet.footer || {};
  const p = (x) => (x == null ? '' : String(x));
  const foot = [
    tr([tc('', wNo), tc('Успеваемость, %', wName, { align: 'left', bold: true }), ...(f.success || []).map((x) => tc(p(x), wCol, { sz: 14 })), tc(p(f.groupSuccess), wCol, { bold: true, sz: 14 }), tc('', wCol)], 280),
    tr([tc('', wNo), tc('Качество знаний, %', wName, { align: 'left', bold: true }), ...(f.quality || []).map((x) => tc(p(x), wCol, { sz: 14 })), tc(p(f.groupQuality), wCol, { bold: true, sz: 14 }), tc(f.abs ? String(f.abs) : '', wCol, { sz: 14 })], 280),
  ];
  return `<w:tbl>${pr}${grid}${head}${body.join('')}${foot.join('')}</w:tbl>`;
}

/**
 * template: Buffer/Uint8Array .docx; sheets: [{meta:{group,profRu,monthLabel,studyYear,curatorFullName}, ...sheet}]
 * Несколько листов — тело шаблона повторяется с разрывом страницы.
 */
export async function summaryDocx(template, sheets) {
  const zip = await JSZip.loadAsync(template);
  const f = zip.file('word/document.xml');
  if (!f) throw new Error('Это не Word-файл (.docx)');
  const xml = await f.async('string');
  const bs = xml.indexOf('<w:body>'), sect = xml.lastIndexOf('<w:sectPr'), be = xml.lastIndexOf('</w:body>');
  if (bs < 0 || be < 0) throw new Error('Не удалось прочитать шаблон');
  const end = sect > bs ? sect : be;
  const body = xml.slice(bs + 8, end).replace(/<w:p[ >][\s\S]*?<\/w:p>/g, mergeRuns);
  if (!body.includes('{TABLE}')) throw new Error('В шаблоне нет метки {TABLE} — туда вставляется таблица');
  const m = /<w:pgSz[^>]*w:w="(\d+)"/.exec(xml), ml = /<w:pgMar[^>]*w:right="(\d+)"[^>]*w:left="(\d+)"/.exec(xml) || /<w:pgMar[^>]*w:left="(\d+)"[^>]*w:right="(\d+)"/.exec(xml);
  const width = m ? +m[1] - (ml ? +ml[1] + +ml[2] : 1134) : 10772;
  const pages = sheets.map((s, i) => {
    const meta = s.meta || {};
    let b = body.replace(/<w:p[ >](?:(?!<\/w:p>)[\s\S])*\{TABLE\}[\s\S]*?<\/w:p>/, tableXml(s, width));
    b = b.replace(/\{([A-Za-z]+)\}/g, (all, k) => (k in meta ? esc(meta[k]) : all));
    return (i ? '<w:p><w:r><w:br w:type="page"/></w:r></w:p>' : '') + b;
  });
  zip.file('word/document.xml', xml.slice(0, bs + 8) + pages.join('') + xml.slice(end));
  return zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' });
}
