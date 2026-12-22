import React from 'react';
import {
  DAY_GRID_LEGEND,
  INITIALS_ROW_LABEL,
  PROD_SUBCOLUMN_LABEL,
  UNIT_SUBCOLUMN_LABEL,
  dayGridCellMarker,
  formatDayGridCell,
  type DayGridDay,
} from './day-grid';

/**
 * Print-only day grids: one compact landscape page per day. The hour
 * columns are bounded by the first and last actual session, while the
 * shared day-grid model remains full-width for Excel compatibility.
 */
export function PrintDayGrids({ grids }: { grids: readonly DayGridDay[] }) {
  return (
    <div className="print-day-grids">
      {grids.map(grid => {
        const firstHour = grid.sessionHourSlots[0];
        const lastHour = grid.sessionHourSlots[grid.sessionHourSlots.length - 1];
        const visibleHourSlots = firstHour && lastHour
          ? grid.hourSlots.filter(slot => slot >= firstHour && slot <= lastHour)
          : [];
        const visibleSlotSet = new Set(visibleHourSlots);
        const columnCount = 2 + visibleHourSlots.length * 2;

        return (
          <section
            className="print-day"
            key={grid.day}
            data-day={grid.day}
            data-hour-count={visibleHourSlots.length}
            data-first-hour={firstHour?.slice(11, 16) ?? ''}
            data-last-hour={lastHour?.slice(11, 16) ?? ''}
          >
            <header className="print-day-header">
              <h3>TempLog readings — {grid.day}</h3>
              <p className="print-legend">{DAY_GRID_LEGEND}</p>
            </header>
            <table className="print-day-grid">
              <colgroup>
                <col className="print-housing-col" />
                <col className="print-door-col" />
                {visibleHourSlots.map(slot => (
                  <React.Fragment key={slot}>
                    <col className="print-reading-col" />
                    <col className="print-reading-col" />
                  </React.Fragment>
                ))}
              </colgroup>
              <thead>
                <tr>
                  <th rowSpan={2} className="print-housing-head">Housing</th>
                  <th rowSpan={2} className="print-door-head">Door</th>
                  {visibleHourSlots.map(slot => (
                    <th key={slot} colSpan={2} className="print-hour-head">
                      {slot.slice(11, 13)}:00
                    </th>
                  ))}
                </tr>
                <tr>
                  {visibleHourSlots.map(slot => (
                    <React.Fragment key={slot}>
                      <th className="print-sub-head">{UNIT_SUBCOLUMN_LABEL}</th>
                      <th className="print-sub-head">{PROD_SUBCOLUMN_LABEL}</th>
                    </React.Fragment>
                  ))}
                </tr>
              </thead>
              <tbody>
                {grid.sections.map(section => (
                  <React.Fragment key={section.housingId ?? 'unassigned'}>
                    <tr className="print-housing-row">
                      <th colSpan={columnCount}>
                        {section.housingLabel ?? 'Unassigned'}
                      </th>
                    </tr>
                    {section.doors.map((door, doorIndex) => (
                      <tr
                        key={door.doorId ?? `row-${door.row}`}
                        className={doorIndex === section.doors.length - 1 ? 'print-section-end' : undefined}
                      >
                        <td className="print-housing-spacer" aria-hidden="true" />
                        <th scope="row" className="print-door-label">{door.doorLabel}</th>
                        {door.hours.filter(hour => visibleSlotSet.has(hour.hourSlot)).map(hour => (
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
                  {visibleHourSlots.map(slot => (
                    <td key={slot} colSpan={2} className="print-initials-cell" />
                  ))}
                </tr>
              </tbody>
            </table>
          </section>
        );
      })}
    </div>
  );
}
