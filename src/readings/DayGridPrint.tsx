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
                <th rowSpan={2} className="print-housing-head">Housing</th>
                <th rowSpan={2} className="print-door-head">Door</th>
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
                <React.Fragment key={section.housingId ?? 'unassigned'}>
                  {section.doors.map((door, doorIndex) => (
                    <tr
                      key={door.doorId ?? `row-${door.row}`}
                      className={doorIndex === section.doors.length - 1 ? 'print-section-end' : undefined}
                    >
                      {doorIndex === 0 && (
                        <td
                          rowSpan={section.doors.length}
                          className="print-housing-label"
                        >
                          <span>{section.housingLabel ?? 'Unassigned'}</span>
                        </td>
                      )}
                      <th scope="row" className="print-door-label">{door.doorLabel}</th>
                      {door.hours.map(hour => (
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
