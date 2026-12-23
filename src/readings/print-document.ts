// Standalone print document generator: builds one self-contained HTML
// file (inline CSS, no external assets) from the shared day-grid model
// for the browser print dialog ("Save as PDF"). This replaces the old
// `@media print` CSS unhiding of in-page DOM tables: the app page is
// never printed. Hour columns compact to the first-to-last session
// hours of each day (PR #161); labels are local time. Each day prints
// at a fixed 11pt over as many pages as its rows need, 25 door rows
// per page with the hour header repeated. At 11pt a landscape page
// fits PRINT_MAX_HOUR_SLOTS hour slots without clipping, so longer
// days (at most 15 slots) print in two halves: the first slots, then
// the remainder. The grid follows the layout sections: each housing
// (section) name runs vertically inside the door column, centered
// over the section's rows, with a bracket spine beside the name and
// thicker divider lines at the section boundaries (its range) —
// space reserved ahead of the layout-system rework, which will store
// sections as name + row range. Voided readings sit on a grey cell;
// empty readings are crossed out. Doors with nothing entered in the
// printed slots are omitted. Backfill provenance is never shown in
// print/export.
import {
  PROD_SUBCOLUMN_LABEL,
  UNIT_SUBCOLUMN_LABEL,
  dayGridHourLabel,
  type DayGridCell,
  type DayGridDay,
} from './day-grid.js';

/** Door rows printed on each page of a day. */
export const PRINT_ROWS_PER_PAGE = 25;

/** Hour slots that fit one landscape page at 11pt without clipping readings. */
export const PRINT_MAX_HOUR_SLOTS = 12;

export type PrintHourHalf = 'first' | 'second';

/** Fixed printed row height in CSS px; section names are centered over their rows arithmetically. */
const PRINT_ROW_HEIGHT_PX = 21;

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
.door-head span { display: inline-block; writing-mode: vertical-rl; transform: rotate(180deg); }
.section-name { position: absolute; left: 2px; writing-mode: vertical-rl; transform: translateY(-50%) rotate(180deg); border-right: 2px solid #0f766e; padding-right: 2px; color: #0f766e; font-weight: 700; }
.hour-head { background: #eef2f5; font-weight: 700; }
.sub-temp { background: #e6f4f1; color: #0f766e; font-weight: 700; }
.sub-product { background: #fdf3e3; color: #92400e; font-weight: 700; }
.door-label { background: #f8fafc; text-align: right; padding-right: 4px; overflow: visible; position: relative; font-weight: 600; }
.section-start th, .section-start td { border-top: 2px solid #0f766e; }
.section-end th, .section-end td { border-bottom: 2px solid #0f766e; }
.cell-temp { color: #0f766e; font-weight: 600; }
.cell-product { color: #92400e; font-weight: 600; }
.is-empty { background-image: linear-gradient(to bottom right, transparent calc(50% - 0.5px), #98a2b3 calc(50% - 0.5px), #98a2b3 calc(50% + 0.5px), transparent calc(50% + 0.5px)), linear-gradient(to top right, transparent calc(50% - 0.5px), #98a2b3 calc(50% - 0.5px), #98a2b3 calc(50% + 0.5px), transparent calc(50% + 0.5px)); }
.is-voided { background-color: #d0d7de; }
.is-empty.is-voided { background-image: linear-gradient(to bottom right, transparent calc(50% - 0.5px), #98a2b3 calc(50% - 0.5px), #98a2b3 calc(50% + 0.5px), transparent calc(50% + 0.5px)), linear-gradient(to top right, transparent calc(50% - 0.5px), #98a2b3 calc(50% - 0.5px), #98a2b3 calc(50% + 0.5px), transparent calc(50% + 0.5px)); }
.is-missing { color: #c3ccd4; }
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

function daySectionHtml(grid: DayGridDay, hourHalf: PrintHourHalf): string {
  const slots = printHourSlots(grid, hourHalf);
  const slotSet = new Set(slots);
  // Doors with nothing entered in the printed slots are not rendered;
  // a housing whose doors all drop out renders no section segment either.
  const renderedSections = grid.sections
    .map(section => ({
      ...section,
      doors: section.doors.filter(door =>
        door.hours.some(hour =>
          slotSet.has(hour.hourSlot) &&
          (hour.temp.kind !== 'missing' || hour.product.kind !== 'missing'))),
    }))
    .filter(section => section.doors.length > 0);
  // Door column sized to the longest rendered label (plus padding and
  // room for the vertical section name at its left), instead of a
  // fixed width that dwarfs short labels like "Door 1".
  const longestDoorLabel = renderedSections
    .flatMap(section => section.doors)
    .reduce((max, door) => Math.max(max, door.doorLabel.length), 0);
  const doorColumnWidth = `${Math.min(24, Math.max(10, longestDoorLabel + 6))}ch`;
  const headHours = slots
    .map(slot => `<th class="hour-head" colspan="2">${escapeHtml(dayGridHourLabel(slot))}</th>`)
    .join('');
  const headSubs = slots
    .map(() => `<th class="sub-temp">${escapeHtml(UNIT_SUBCOLUMN_LABEL)}</th><th class="sub-product">${escapeHtml(PROD_SUBCOLUMN_LABEL)}</th>`)
    .join('');
  const cols = `<colgroup><col class="door-col" style="width:${doorColumnWidth}">${slots.map(() => '<col><col>').join('')}</colgroup>`;
  const head = `<thead><tr><th class="door-head" rowspan="2"><span>Door</span></th>${headHours}</tr>\n<tr>${headSubs}</tr></thead>`;
  // Flatten rendered doors with their section so pages can break
  // mid-section; the vertical section name is re-emitted centered
  // over the segment of its section that starts each page. Doors with
  // no known housing get no name instead of an "Unassigned" row.
  const flatDoors = renderedSections.flatMap(section =>
    section.doors.map((door, doorIndex) => ({
      section,
      door,
      isFirstOfSection: doorIndex === 0,
      isLastOfSection: doorIndex === section.doors.length - 1,
    })));
  const doorRowHtml = (
    entry: (typeof flatDoors)[number],
    sectionNameHtml: string,
  ): string => {
    const { door } = entry;
    const hourBySlot = new Map(door.hours.map(hour => [hour.hourSlot, hour]));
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
    return `<tr${classAttr}><th class="door-label" scope="row">${sectionNameHtml}${escapeHtml(door.doorLabel)}</th>${cells}</tr>`;
  };
  // One table per printed page: at most PRINT_ROWS_PER_PAGE door rows,
  // with the hour header repeated on every page of the day.
  const pages: string[][] = [];
  for (let start = 0; start < flatDoors.length; start += PRINT_ROWS_PER_PAGE) {
    const pageDoors = flatDoors.slice(start, start + PRINT_ROWS_PER_PAGE);
    pages.push(pageDoors.map((entry, index) => {
      const segmentStart = index === 0 || pageDoors[index - 1].section !== entry.section;
      let sectionNameHtml = '';
      if (segmentStart && entry.section.housingLabel !== null) {
        let segmentLength = 1;
        while (index + segmentLength < pageDoors.length &&
          pageDoors[index + segmentLength].section === entry.section) {
          segmentLength += 1;
        }
        const centerPx = segmentLength * PRINT_ROW_HEIGHT_PX / 2;
        sectionNameHtml = `<span class="section-name" style="top:${centerPx}px">${escapeHtml(entry.section.housingLabel)}</span>`;
      }
      return doorRowHtml(entry, sectionNameHtml);
    }));
  }
  if (pages.length === 0) pages.push([]);
  return pages.map((pageRows, pageIndex) => `<section class="day-page">
${pageIndex === 0 ? `<h1>TempLog readings — ${escapeHtml(grid.day)}</h1>\n<p class="legend">${escapeHtml(PRINT_LEGEND)}</p>` : ''}
<table>
${cols}
${head}
<tbody>
${pageRows.join('\n')}
</tbody>
</table>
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
