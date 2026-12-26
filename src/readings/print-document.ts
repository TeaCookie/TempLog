// Standalone print document generator: builds one self-contained HTML
// file (inline CSS, no external assets) from the shared day-grid model
// for the browser print dialog ("Save as PDF"). This replaces the old
// `@media print` CSS unhiding of in-page DOM tables: the app page is
// never printed. Hour columns compact to the first-to-last session
// hours of each day (PR #161); labels are local time. Each day prints
// at a fixed 11pt over as many pages as its rows need, 30 grid rows
// per page with the hour header repeated; the last page reserves two
// rows of height for the double-height assignee sign-off row. At 11pt a landscape page
// fits PRINT_MAX_HOUR_SLOTS hour slots without clipping, so longer
// days (at most 15 slots) print in two halves: the first slots, then
// the remainder. The grid follows the layout sections (#168): each
// section name runs vertically in the margin outside the grid's left
// edge, centered over the section's rows inside a bracket whose arms
// run into the thicker divider lines at the section boundaries (its
// row range); a name too long for its page segment shrinks toward
// 6pt and then truncates (#186). Rows outside every section print
// in an unnamed trailing group. Voided readings sit on a grey
// cell; empty readings are crossed out. Rows with nothing entered
// in the printed slots are omitted. Backfill provenance is never
// shown in print/export.
import {
  PROD_SUBCOLUMN_LABEL,
  UNIT_SUBCOLUMN_LABEL,
  dayGridHourLabel,
  type DayGridCell,
  type DayGridDay,
  type DayGridRow,
} from './day-grid.js';

/** Grid rows printed on each page of a day (the last page also carries the assignee row). */
export const PRINT_ROWS_PER_PAGE = 30;

/** Row-height units reserved on the last page for the double-height assignee row. */
const ASSIGNEE_ROW_UNITS = 2;

/** Hour slots that fit one landscape page at 11pt without clipping readings. */
export const PRINT_MAX_HOUR_SLOTS = 12;

/** Normal (body) print size; section names start here and shrink to fit. */
export const SECTION_NAME_NORMAL_FONT_PT = 11;

/** Smallest section-name size before the name is truncated instead (#186). */
export const SECTION_NAME_MIN_FONT_PT = 6;

const SECTION_NAME_FONT_STEP_PT = 0.5;
const SECTION_NAME_ELLIPSIS = '…';
/** Grid row height in px (the `height: 21px` on table cells below). */
const PRINT_ROW_HEIGHT_PX = 21;
/** Vertical cell padding of `.section-name-cell` (2px top + 2px bottom). */
const SECTION_NAME_CELL_PADDING_PX = 4;
/** Average glyph advance off-browser, in em; canvas measurement wins in a browser. */
const SECTION_NAME_FALLBACK_CHAR_WIDTH_EM = 0.6;

export type PrintHourHalf = 'first' | 'second';

const PRINT_LEGEND =
  'unit = temp · prod = product · crossed-out = empty · — = not recorded · grey cell = voided';

function escapeHtml(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

/**
 * Print-visible slots for one day: first-to-last session hours
 * inclusive (PR #161), then the requested half. 'first' takes the
 * first PRINT_MAX_HOUR_SLOTS slots; 'second' takes the remainder, or
 * the whole compacted range when it fits in the first half already.
 */
export function printHourSlots(grid: DayGridDay, half: PrintHourHalf = 'first'): string[] {
  const first = grid.sessionHourSlots[0];
  const last = grid.sessionHourSlots[grid.sessionHourSlots.length - 1];
  if (!first || !last) return [];
  const compacted = grid.hourSlots.filter(slot => slot >= first && slot <= last);
  if (half === 'first') return compacted.slice(0, PRINT_MAX_HOUR_SLOTS);
  const rest = compacted.slice(PRINT_MAX_HOUR_SLOTS);
  return rest.length > 0 ? rest : compacted;
}

// `print-color-adjust: exact` (with the `-webkit-` prefix) on every
// rule carrying a background: browsers strip background colours and
// images from print/PDF output by default, which dropped the grey
// voided cells (#189) even though the on-screen tab showed them.
const PRINT_CSS = `
@page { size: Letter landscape; margin: 6mm; }
* { box-sizing: border-box; }
body { margin: 0; color: #1d2939; font-family: system-ui, -apple-system, "Segoe UI", sans-serif; font-size: 11pt; line-height: 1.2; }
.day-page { page-break-after: always; break-after: page; }
.day-page:last-child { page-break-after: auto; break-after: auto; }
h1 { margin: 0 0 1mm; font-size: 13pt; letter-spacing: -0.01em; }
.legend { margin: 0 0 3mm; color: #667085; }
table { width: 100%; border-collapse: collapse; table-layout: fixed; font-variant-numeric: tabular-nums; }
th, td { border: 1px solid #d0d7de; padding: 1px; text-align: center; overflow: hidden; white-space: nowrap; height: 21px; }
.row-head { text-align: right; padding-right: 4px; }
.row-head span { display: inline-block; writing-mode: vertical-rl; transform: rotate(180deg); }
.section-name-col { width: 1.75em; }
.section-name-head { border: none; background: transparent; }
.section-name-cell { background: transparent; border-right: none; vertical-align: middle; padding: 2px 1px; }
.section-name-cell.is-named { border-left: 3px solid #0f766e; border-top: 3px solid #0f766e; border-bottom: 3px solid #0f766e; }
.section-name-cell span { display: inline-block; writing-mode: vertical-rl; transform: rotate(180deg); color: #0f766e; font-weight: 700; overflow: hidden; }
.hour-head { background: #eef2f5; font-weight: 700; -webkit-print-color-adjust: exact; print-color-adjust: exact; }
.sub-temp { background: #e6f4f1; color: #0f766e; font-weight: 700; -webkit-print-color-adjust: exact; print-color-adjust: exact; }
.sub-product { background: #fdf3e3; color: #92400e; font-weight: 700; -webkit-print-color-adjust: exact; print-color-adjust: exact; }
.row-label { background: #f8fafc; text-align: right; padding-right: 4px; font-weight: 600; -webkit-print-color-adjust: exact; print-color-adjust: exact; }
.section-start th, .section-start td { border-top: 2px solid #0f766e; }
.section-end th, .section-end td { border-bottom: 2px solid #0f766e; }
.cell-temp { color: #0f766e; font-weight: 600; }
.cell-product { color: #92400e; font-weight: 600; }
.is-empty { background-image: linear-gradient(to bottom right, transparent calc(50% - 0.5px), #98a2b3 calc(50% - 0.5px), #98a2b3 calc(50% + 0.5px), transparent calc(50% + 0.5px)), linear-gradient(to top right, transparent calc(50% - 0.5px), #98a2b3 calc(50% - 0.5px), #98a2b3 calc(50% + 0.5px), transparent calc(50% + 0.5px)); -webkit-print-color-adjust: exact; print-color-adjust: exact; }
.is-voided { background-color: #bfc9d4; -webkit-print-color-adjust: exact; print-color-adjust: exact; }
.is-empty.is-voided { background-image: linear-gradient(to bottom right, transparent calc(50% - 0.5px), #667085 calc(50% - 0.5px), #667085 calc(50% + 0.5px), transparent calc(50% + 0.5px)), linear-gradient(to top right, transparent calc(50% - 0.5px), #667085 calc(50% - 0.5px), #667085 calc(50% + 0.5px), transparent calc(50% + 0.5px)); -webkit-print-color-adjust: exact; print-color-adjust: exact; }
.is-missing { color: #c3ccd4; }
.assignee-table { margin: 0; }
.assignee-label { background: #f8fafc; text-align: right; padding-right: 4px; font-weight: 600; -webkit-print-color-adjust: exact; print-color-adjust: exact; }
.assignee-cell { height: 42px; }
`;

/** Print cell text: the number, a blank (crossed-out) empty, or `—` missing. Voids are shown by the grey cell background only. */
function printCellText(cell: DayGridCell): string {
  if (cell.kind === 'missing') return '—';
  if (cell.kind === 'empty') return '';
  return String(cell.value);
}

function cellHtml(cell: DayGridCell, fieldClass: 'cell-temp' | 'cell-product'): string {
  const voidedClass = cell.voided && cell.kind !== 'missing' ? ' is-voided' : '';
  return `<td class="cell ${fieldClass} is-${cell.kind}${voidedClass}">${escapeHtml(printCellText(cell))}</td>`;
}

let rowLabelMeasureContext: CanvasRenderingContext2D | null | undefined;

/**
 * Widest rendered row label in CSS px at the print font, measured on
 * a canvas in the browser. Character-width estimates (ch units)
 * overstate proportional label text, leaving the row column wider
 * than its labels need; off-browser (tests) returns null and the
 * caller falls back to the ch estimate.
 */
function measureRowLabelsPx(labels: readonly string[]): number | null {
  if (typeof document === 'undefined') return null;
  rowLabelMeasureContext ??= document.createElement('canvas').getContext('2d');
  const ctx = rowLabelMeasureContext;
  if (!ctx) return null;
  ctx.font = '600 11pt system-ui, -apple-system, "Segoe UI", sans-serif';
  return labels.reduce((max, label) => Math.max(max, ctx.measureText(label).width), 0);
}

let sectionNameMeasureContext: CanvasRenderingContext2D | null | undefined;

/**
 * Rendered width in CSS px of text at a bold print size, measured on
 * a canvas in the browser (same pattern as `measureRowLabelsPx`).
 * Off-browser (tests) falls back to a per-character estimate so the
 * shrink/truncate decision still runs deterministically.
 */
function measureSectionNamePx(text: string, fontSizePt: number): number {
  const characters = [...text];
  if (characters.length === 0) return 0;
  if (typeof document !== 'undefined') {
    sectionNameMeasureContext ??= document.createElement('canvas').getContext('2d');
    const ctx = sectionNameMeasureContext;
    if (ctx) {
      ctx.font = `700 ${fontSizePt}pt system-ui, -apple-system, "Segoe UI", sans-serif`;
      return ctx.measureText(text).width;
    }
  }
  return characters.length * fontSizePt * (96 / 72) * SECTION_NAME_FALLBACK_CHAR_WIDTH_EM;
}

function formatFontSizePt(fontSizePt: number): string {
  return Number.isInteger(fontSizePt) ? String(fontSizePt) : fontSizePt.toFixed(1);
}

/**
 * Fit a vertical section name into one page segment (#186): shrink
 * from the normal 11pt in 0.5pt steps down to a 6pt floor so the
 * rendered length fits the segment height (segment rows × 21px
 * minus the cell's vertical padding); at 6pt, truncate with an
 * ellipsis instead of overflowing. Fit is per segment, since the
 * name is re-emitted on every page. A name that fits at 11pt is
 * returned unchanged at the normal size.
 */
export function fitSectionName(
  name: string,
  segmentRows: number,
): { text: string; fontSizePt: number } {
  if (!name) return { text: name, fontSizePt: SECTION_NAME_NORMAL_FONT_PT };
  const availablePx = Math.max(
    0,
    segmentRows * PRINT_ROW_HEIGHT_PX - SECTION_NAME_CELL_PADDING_PX,
  );
  const steps = Math.round(
    (SECTION_NAME_NORMAL_FONT_PT - SECTION_NAME_MIN_FONT_PT) / SECTION_NAME_FONT_STEP_PT,
  );
  for (let step = 0; step <= steps; step += 1) {
    const fontSizePt = SECTION_NAME_NORMAL_FONT_PT - step * SECTION_NAME_FONT_STEP_PT;
    if (measureSectionNamePx(name, fontSizePt) <= availablePx) {
      return { text: name, fontSizePt };
    }
  }
  const characters = [...name];
  let prefixLength = characters.length;
  while (
    prefixLength > 0 &&
    measureSectionNamePx(
      `${characters.slice(0, prefixLength).join('')}${SECTION_NAME_ELLIPSIS}`,
      SECTION_NAME_MIN_FONT_PT,
    ) > availablePx
  ) {
    prefixLength -= 1;
  }
  const text = prefixLength > 0
    ? `${characters.slice(0, prefixLength).join('')}${SECTION_NAME_ELLIPSIS}`
    : measureSectionNamePx(SECTION_NAME_ELLIPSIS, SECTION_NAME_MIN_FONT_PT) <= availablePx
      ? SECTION_NAME_ELLIPSIS
      : '';
  return { text, fontSizePt: SECTION_NAME_MIN_FONT_PT };
}

function daySectionHtml(grid: DayGridDay, hourHalf: PrintHourHalf): string {
  const slots = printHourSlots(grid, hourHalf);
  const slotSet = new Set(slots);
  // Rows with nothing entered in the printed slots are not rendered;
  // a section whose rows all drop out renders no segment either.
  const renderedSections = grid.sections
    .map(section => ({
      ...section,
      rows: section.rows.filter(row =>
        row.hours.some(hour =>
          slotSet.has(hour.hourSlot) &&
          (hour.temp.kind !== 'missing' || hour.product.kind !== 'missing'))),
    }))
    .filter(section => section.rows.length > 0);
  // Sections come from the layout (#168): each grid section is one
  // print section; the unnamed trailing group stays unnamed.
  const printSections: Array<{ sectionName: string | null; rows: DayGridRow[] }> = [];
  for (const section of renderedSections) {
    for (const row of section.rows) {
      const name = section.sectionName;
      const last = printSections[printSections.length - 1];
      if (last && last.sectionName === name) last.rows.push(row);
      else printSections.push({ sectionName: name, rows: [row] });
    }
  }
  // Row column sized to the longest rendered label, measured in the
  // browser so proportional label text does not leave the column
  // wider than needed (off-browser falls back to the ch estimate).
  // The section name sits outside the grid's left edge in the margin
  // bracket cell; row labels are right-aligned.
  const rowLabels = renderedSections.flatMap(section => section.rows.map(row => row.rowLabel));
  const longestRowLabel = rowLabels.reduce((max, label) => Math.max(max, label.length), 0);
  const measuredRowPx = measureRowLabelsPx(rowLabels);
  const rowColumnWidth = measuredRowPx !== null
    ? `${Math.ceil(measuredRowPx) + 8}px`
    : `${Math.min(20, Math.max(6, longestRowLabel + 2))}ch`;
  const headHours = slots
    .map(slot => `<th class="hour-head" colspan="2">${escapeHtml(dayGridHourLabel(slot))}</th>`)
    .join('');
  const headSubs = slots
    .map(() => `<th class="sub-temp">${escapeHtml(UNIT_SUBCOLUMN_LABEL)}</th><th class="sub-product">${escapeHtml(PROD_SUBCOLUMN_LABEL)}</th>`)
    .join('');
  const cols = `<colgroup><col class="section-name-col"><col class="row-col" style="width:${rowColumnWidth}">${slots.map(() => '<col><col>').join('')}</colgroup>`;
  const head = `<thead><tr><th class="section-name-head" rowspan="2"></th><th class="row-head" rowspan="2"><span>Row</span></th>${headHours}</tr>\n<tr>${headSubs}</tr></thead>`;
  // Flatten rendered rows with their section so pages can break
  // mid-section; the vertical section name is re-emitted centered
  // over the segment of its section that starts each page. Rows in
  // no section get no name instead of an "Unassigned" row.
  const flatRows = printSections.flatMap(section =>
    section.rows.map((row, rowIndex) => ({
      section,
      row,
      isFirstOfSection: rowIndex === 0,
      isLastOfSection: rowIndex === section.rows.length - 1,
    })));
  const gridRowHtml = (
    entry: (typeof flatRows)[number],
    sectionCellHtml: string,
  ): string => {
    const { row } = entry;
    const hourBySlot = new Map(row.hours.map(hour => [hour.hourSlot, hour]));
    const cells = slots.map(slot => {
      const hour = hourBySlot.get(slot);
      return hour
        ? `${cellHtml(hour.temp, 'cell-temp')}${cellHtml(hour.product, 'cell-product')}`
        : '<td class="cell cell-temp is-missing">—</td><td class="cell cell-product is-missing">—</td>';
    }).join('');
    const rowClasses = [
      entry.isFirstOfSection ? 'section-start' : '',
      entry.isLastOfSection ? 'section-end' : '',
    ].filter(Boolean).join(' ');
    const classAttr = rowClasses ? ` class="${rowClasses}"` : '';
    return `<tr${classAttr}>${sectionCellHtml}<th class="row-label" scope="row">${escapeHtml(row.rowLabel)}</th>${cells}</tr>`;
  };
  // One table per printed page: at most PRINT_ROWS_PER_PAGE grid rows,
  // with the hour header repeated on every page of the day. The last
  // page reserves ASSIGNEE_ROW_UNITS rows of height for the assignee
  // sign-off row appended below.
  const lastPageRowCapacity = PRINT_ROWS_PER_PAGE - ASSIGNEE_ROW_UNITS;
  const pages: string[][] = [];
  for (let start = 0; start < flatRows.length;) {
    const remaining = flatRows.length - start;
    const take = remaining > PRINT_ROWS_PER_PAGE
      ? PRINT_ROWS_PER_PAGE
      : Math.min(remaining, lastPageRowCapacity);
    const pageRows = flatRows.slice(start, start + take);
    start += take;
    pages.push(pageRows.map((entry, index) => {
      const segmentStart = index === 0 || pageRows[index - 1].section !== entry.section;
      let sectionCellHtml = '';
      if (segmentStart) {
        let segmentLength = 1;
        while (index + segmentLength < pageRows.length &&
          pageRows[index + segmentLength].section === entry.section) {
          segmentLength += 1;
        }
        const namedClass = entry.section.sectionName !== null ? ' is-named' : '';
        const fitted = fitSectionName(entry.section.sectionName ?? '', segmentLength);
        const nameStyle = fitted.fontSizePt < SECTION_NAME_NORMAL_FONT_PT
          ? ` style="font-size:${formatFontSizePt(fitted.fontSizePt)}pt"`
          : '';
        sectionCellHtml = `<td class="section-name-cell${namedClass}" rowspan="${segmentLength}"><span${nameStyle}>${escapeHtml(fitted.text)}</span></td>`;
      }
      return gridRowHtml(entry, sectionCellHtml);
    }));
  }
  if (pages.length === 0) pages.push([]);
  // Assignee sign-off is its own table flush under the day grid
  // (margin 0, same column widths so cells align) so its label never
  // widens the measured row column of the main grid.
  const assigneeTableHtml = `<table class="assignee-table">
${cols}
<tbody>
<tr><th class="assignee-label" colspan="2" scope="row">Assignee</th>${slots.map(() => '<td class="assignee-cell" colspan="2"></td>').join('')}</tr>
</tbody>
</table>`;
  return pages.map((pageRows, pageIndex) => `<section class="day-page">
${pageIndex === 0 ? `<h1>TempLog readings — ${escapeHtml(grid.day)}</h1>\n<p class="legend">${escapeHtml(PRINT_LEGEND)}</p>` : ''}
<table>
${cols}
${head}
<tbody>
${pageRows.join('\n')}
</tbody>
</table>${pageIndex === pages.length - 1 ? `\n${assigneeTableHtml}` : ''}
</section>`).join('\n');
}

/**
 * Build one standalone HTML document: each day prints over landscape
 * pages of at most PRINT_ROWS_PER_PAGE grid rows. Opening it in a
 * browser shows the print preview and auto-opens the print dialog
 * (Save as PDF). No external assets; safe to save/share.
 */
export function buildPrintDocumentHtml(
  grids: readonly DayGridDay[],
  options: { hourHalf?: PrintHourHalf } = {},
): string {
  const hourHalf = options.hourHalf ?? 'first';
  const firstDay = grids[0]?.day ?? '';
  const lastDay = grids[grids.length - 1]?.day ?? firstDay;
  const title = firstDay && lastDay !== firstDay
    ? `TempLog readings — ${firstDay} to ${lastDay}`
    : `TempLog readings — ${firstDay}`;
  const sections = grids.map(grid => daySectionHtml(grid, hourHalf)).join('\n');
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<title>${escapeHtml(title)}</title>
<style>${PRINT_CSS}</style>
</head>
<body>
${sections}
<script>window.addEventListener('load', function () { setTimeout(function () { window.print(); }, 50); });</script>
</body>
</html>
`;
}
