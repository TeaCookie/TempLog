import React from 'react';
import {
  DAY_GRID_LEGEND,
  INITIALS_ROW_LABEL,
  PROD_SUBCOLUMN_LABEL,
  UNIT_SUBCOLUMN_LABEL,
  dayGridCellMarker,
  dayGridHourLabel,
  formatDayGridCell,
  type DayGridDay,
} from './day-grid';

/**
 * On-screen preview of the day grids from the shared model. The actual
 * PDF/print output is a generated standalone document
 * (print-document.ts) — this preview is never printed. Backfill
 * provenance is never shown — backfilled sessions appear as ordinary
 * readings.
 */
export function PrintDayGrids({ grids }: { grids: readonly DayGridDay[] }) {
  return (
    <div className="print-day-grids">
      {grids.map(grid => (
        <section className="print-day" key={grid.day} data-day={grid.day}>
          <h3>TempLog readings — {grid.day}</h3>
          <p className="print-legend">{DAY_GRID_LEGEND}</p>
          <table className="print-day-grid">
            <thead>
              <tr>
                <th rowSpan={2} className="print-section-head">Section</th>
                <th rowSpan={2} className="print-row-head">Row</th>
                {grid.hourSlots.map(slot => (
                  <th key={slot} colSpan={2} className="print-hour-head">{dayGridHourLabel(slot)}</th>
                ))}
              </tr>
              <tr>
                {grid.hourSlots.map(slot => (
                  <React.Fragment key={slot}>
                    <th className="print-sub-head print-sub-head-temp">{UNIT_SUBCOLUMN_LABEL}</th>
                    <th className="print-sub-head print-sub-head-product">{PROD_SUBCOLUMN_LABEL}</th>
                  </React.Fragment>
                ))}
              </tr>
            </thead>
            <tbody>
              {grid.sections.map(section => (
                <React.Fragment key={section.sectionName ?? 'unassigned'}>
                  {section.rows.map((row, rowIndex) => (
                    <tr
                      key={row.row}
                      className={rowIndex === section.rows.length - 1 ? 'print-section-end' : undefined}
                    >
                      {rowIndex === 0 && (
                        <td
                          rowSpan={section.rows.length}
                          className="print-section-label"
                        >
                          <span>{section.sectionName ?? 'Unassigned'}</span>
                        </td>
                      )}
                      <th scope="row" className="print-row-label">{row.rowLabel}</th>
                      {row.hours.map(hour => (
                        <React.Fragment key={hour.hourSlot}>
                          <td
                            className={`print-cell print-cell-temp is-${dayGridCellMarker(hour.temp)}`}
                            data-kind={hour.temp.kind}
                            data-voided={hour.temp.voided ? 'true' : 'false'}
                          >{formatDayGridCell(hour.temp)}</td>
                          <td
                            className={`print-cell print-cell-product is-${dayGridCellMarker(hour.product)}`}
                            data-kind={hour.product.kind}
                            data-voided={hour.product.voided ? 'true' : 'false'}
                          >{formatDayGridCell(hour.product)}</td>
                        </React.Fragment>
                      ))}
                    </tr>
                  ))}
                </React.Fragment>
              ))}
              <tr className="print-initials-row">
                <td />
                <th scope="row">{INITIALS_ROW_LABEL}</th>
                {grid.hourSlots.map(slot => (
                  <td key={slot} colSpan={2} className="print-initials-cell" />
                ))}
              </tr>
            </tbody>
          </table>
        </section>
      ))}
    </div>
  );
}
