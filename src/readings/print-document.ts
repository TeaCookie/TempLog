// Standalone print document generator: builds one self-contained HTML
// file (inline CSS, no external assets) from the shared day-grid model
// for the browser print dialog ("Save as PDF"). This replaces the old
// `@media print` CSS unhiding of in-page DOM tables: the app page is
// never printed. Hour columns compact to the first-to-last session
// hours of each day (PR #161); labels are local time. Backfill
// provenance is never shown in print/export.
import {
  DAY_GRID_LEGEND,
  INITIALS_ROW_LABEL,
  PROD_SUBCOLUMN_LABEL,
  UNIT_SUBCOLUMN_LABEL,
  dayGridCellMarker,
  dayGridHourLabel,
  formatDayGridCell,
  type DayGridCell,
  type DayGridDay,
} from './day-grid.js';

function escapeHtml(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

/** Print-visible slots for one day: first-to-last session hours inclusive (PR #161). */
export function printHourSlots(grid: DayGridDay): string[] {
  const first = grid.sessionHourSlots[0];
  const last = grid.sessionHourSlots[grid.sessionHourSlots.length - 1];
  if (!first || !last) return [];
  return grid.hourSlots.filter(slot => slot >= first && slot <= last);
}

const PRINT_CSS = `
@page { size: Letter landscape; margin: 8mm; }
* { box-sizing: border-box; }
body { margin: 0; color: #1d2939; font-family: system-ui, -apple-system, "Segoe UI", sans-serif; font-size: 8.5pt; }
.day { page-break-after: always; break-after: page; }
.day:last-child { page-break-after: auto; break-after: auto; }
h1 { margin: 0 0 1mm; font-size: 13pt; letter-spacing: -0.01em; }
.legend { margin: 0 0 3mm; color: #667085; font-size: 7.5pt; }
table { width: 100%; border-collapse: collapse; table-layout: fixed; font-size: 7.5pt; font-variant-numeric: tabular-nums; }
th, td { border: 1px solid #d0d7de; padding: 1px 2px; text-align: center; overflow: hidden; }
.housing-band th { background: #0f766e; color: #fff; text-align: left; font-weight: 700; padding: 2px 4px; }
.hour-head { background: #eef2f5; font-weight: 700; }
.sub-temp { background: #e6f4f1; color: #0f766e; font-weight: 700; }
.sub-product { background: #fdf3e3; color: #92400e; font-weight: 700; }
.door-label { background: #f8fafc; text-align: left; font-weight: 600; }
.section-end th, .section-end td { border-bottom: 2px solid #0f766e; }
.cell-temp { color: #0f766e; font-weight: 600; }
.cell-product { color: #92400e; font-weight: 600; }
.is-empty { font-weight: 700; }
.is-voided { color: #98a2b3 !important; text-decoration: line-through; font-weight: 400; }
.is-missing { color: #c3ccd4; }
.initials-row th { text-align: left; font-weight: 700; background: #f8fafc; }
.initials-row td { height: 5mm; }
`;

function cellHtml(cell: DayGridCell, fieldClass: 'cell-temp' | 'cell-product'): string {
  return `<td class="cell ${fieldClass} is-${dayGridCellMarker(cell)}">${escapeHtml(formatDayGridCell(cell))}</td>`;
}

function daySectionHtml(grid: DayGridDay): string {
  const slots = printHourSlots(grid);
  const columnCount = 2 + slots.length * 2;
  const headHours = slots
    .map(slot => `<th class="hour-head" colspan="2">${escapeHtml(dayGridHourLabel(slot))}</th>`)
    .join('');
  const headSubs = slots
    .map(() => `<th class="sub-temp">${escapeHtml(UNIT_SUBCOLUMN_LABEL)}</th><th class="sub-product">${escapeHtml(PROD_SUBCOLUMN_LABEL)}</th>`)
    .join('');
  const cols = `<colgroup><col style="width:1.2rem"><col style="width:6.5rem">${slots.map(() => '<col><col>').join('')}</colgroup>`;
  const bodyRows = grid.sections.flatMap(section => {
    const band = `<tr class="housing-band"><th colspan="${columnCount}">${escapeHtml(section.housingLabel ?? 'Unassigned')}</th></tr>`;
    const doorRows = section.doors.map((door, doorIndex) => {
      const hourBySlot = new Map(door.hours.map(hour => [hour.hourSlot, hour]));
      const cells = slots.map(slot => {
        const hour = hourBySlot.get(slot);
        return hour
          ? `${cellHtml(hour.temp, 'cell-temp')}${cellHtml(hour.product, 'cell-product')}`
          : '<td class="cell cell-temp is-missing">—</td><td class="cell cell-product is-missing">—</td>';
      }).join('');
      const endClass = doorIndex === section.doors.length - 1 ? ' class="section-end"' : '';
      return `<tr${endClass}><td></td><th class="door-label" scope="row">${escapeHtml(door.doorLabel)}</th>${cells}</tr>`;
    });
    return [band, ...doorRows];
  }).join('\n');
  const initials = slots.map(() => '<td colspan="2"></td>').join('');
  return `<section class="day">
<h1>TempLog readings — ${escapeHtml(grid.day)}</h1>
<p class="legend">${escapeHtml(DAY_GRID_LEGEND)}</p>
<table>
${cols}
<thead><tr><th rowspan="2">Housing</th><th rowspan="2">Door</th>${headHours}</tr>
<tr>${headSubs}</tr></thead>
<tbody>
${bodyRows}
<tr class="initials-row"><td></td><th scope="row">${escapeHtml(INITIALS_ROW_LABEL)}</th>${initials}</tr>
</tbody>
</table>
</section>`;
}

/**
 * Build one standalone HTML document with one landscape page per day.
 * Opening it in a browser shows the print preview and auto-opens the
 * print dialog (Save as PDF). No external assets; safe to save/share.
 */
export function buildPrintDocumentHtml(grids: readonly DayGridDay[]): string {
  const firstDay = grids[0]?.day ?? '';
  const lastDay = grids[grids.length - 1]?.day ?? firstDay;
  const title = firstDay && lastDay !== firstDay
    ? `TempLog readings — ${firstDay} to ${lastDay}`
    : `TempLog readings — ${firstDay}`;
  const sections = grids.map(daySectionHtml).join('\n');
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
