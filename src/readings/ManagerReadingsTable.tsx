import React from 'react';
import {
  cellKey,
  isVoided,
  summarizeSession,
  type ReadingField,
  type SessionPayload,
  type VoidAnnotation,
  type VoidAuditEntry,
} from './voiding';
import { countOutOfRangeReadings, highlightForRow } from './unit-types';
import { resolveRowSection, type LayoutVersion } from './layouts';
import { clampSectionPopupPosition, sectionStartRows, selectionRectangle, shouldStartCellDrag, type CellCoordinate } from './manager-readings-table';
import { localDayKey } from './day-graph';

export type ManagerTableSession = {
  record: {
    id: string;
    accountId: string;
    deviceId: string;
    hourSlot: string;
    recordingStatus: 'draft' | 'finalized';
    syncStatus: 'pending' | 'complete';
    snapshotVersion: number;
    voids?: VoidAnnotation[];
  };
  payload: SessionPayload;
};

type Props = {
  sessions: ManagerTableSession[];
  day: string;
  onDayChange: (day: string) => void;
  voidsBySession: Record<string, VoidAnnotation[]>;
  auditByCell: Record<string, VoidAuditEntry[]>;
  busyCell: string;
  /** Decrypted layout versions (#168); limits resolve per session hour. */
  layouts?: readonly LayoutVersion[];
  onVoid: (sessionId: string, row: number, field: ReadingField, voided: boolean) => Promise<void>;
  onAudit: (sessionId: string, row: number, field: ReadingField) => Promise<void>;
};

type ManagerTableColumn = { key: string; hour: number; session: ManagerTableSession | null };

const cellId = (sessionId: string, row: number, field: ReadingField) => `${sessionId}:${row}:${field}`;

export function ManagerReadingsTable(props: Props) {
  const [selected, setSelected] = React.useState<Set<string>>(new Set());
  const [popup, setPopup] = React.useState<{ key: string; left: number; top: number } | null>(null);
  // Section-name popup (#190): row header shows the number only; the
  // full name appears here on hover/tap/focus of a section header.
  const [sectionPopup, setSectionPopup] = React.useState<{ row: number; name: string; left: number; top: number } | null>(null);
  const cellElements = React.useRef(new Map<string, HTMLButtonElement>());
  const gesture = React.useRef<{ pointerId: number; start: CellCoordinate; x: number; y: number; dragging: boolean; additive: boolean } | null>(null);
  const scrollRef = React.useRef<HTMLDivElement>(null);
  // Last pointer type on a section header, so a touch tap (which also
  // focuses the header) toggles instead of double-showing/hiding.
  const sectionPointer = React.useRef<{ type: string; at: number } | null>(null);

  const sessions = React.useMemo(() => props.sessions.filter(session => localDayKey(session.record.hourSlot) === props.day).sort((a, b) =>
    a.record.hourSlot.localeCompare(b.record.hourSlot) || a.record.id.localeCompare(b.record.id),
  ), [props.sessions, props.day]);

  // Keep the manager's working-day columns visible even when no recorder
  // uploaded in that hour. Multiple uploads in one hour remain separate columns.
  const columns = React.useMemo<ManagerTableColumn[]>(() => {
    const byHour = new Map<number, ManagerTableSession[]>();
    for (const session of sessions) {
      const hour = new Date(session.record.hourSlot).getHours();
      byHour.set(hour, [...(byHour.get(hour) ?? []), session]);
    }
    const hours = [...new Set([...Array.from({ length: 9 }, (_, index) => index + 9), ...byHour.keys()])].sort((a, b) => a - b);
    return hours.flatMap<ManagerTableColumn>(hour => {
      const uploads = byHour.get(hour) ?? [];
      return uploads.length
        ? uploads.map(session => ({ key: session.record.id, hour, session }))
        : [{ key: `empty-hour-${hour}`, hour, session: null }];
    });
  }, [sessions]);

  const sessionById = React.useMemo(() => new Map(sessions.map(session => [session.record.id, { session }])), [sessions]);
  const selectedItems = [...selected].map(key => {
    const [sessionId, rowText, field] = key.split(':');
    const found = sessionById.get(sessionId);
    return found && (field === 'temp' || field === 'product')
      ? { key, session: found.session, row: Number(rowText), field: field as ReadingField }
      : null;
  }).filter((item): item is NonNullable<typeof item> => item !== null);
  const voidSet = (sessionId: string) => {
    const recordVoids = sessions.find(session => session.record.id === sessionId)?.record;
    return new Set((props.voidsBySession[sessionId] ?? recordVoids?.voids ?? [])
      .filter(item => item.voided !== false).map(item => cellKey(item.row, item.field)));
  };
  const daySummary = sessions.reduce((summary, { record, payload }) => {
    const voids = voidSet(record.id);
    const both = summarizeSession(payload, voids);
    return {
      tempTotal: summary.tempTotal + (both.temp.average ?? 0) * both.temp.counted,
      tempCounted: summary.tempCounted + both.temp.counted,
      productTotal: summary.productTotal + (both.product.average ?? 0) * both.product.counted,
      productCounted: summary.productCounted + both.product.counted,
      voided: summary.voided + both.temp.voidedValues + both.product.voidedValues,
      empty: summary.empty + both.temp.empty + both.product.empty,
      outOfRange: summary.outOfRange + (props.layouts?.length
        ? countOutOfRangeReadings(payload, props.layouts, voids)
        : 0),
    };
  }, { tempTotal: 0, tempCounted: 0, productTotal: 0, productCounted: 0, voided: 0, empty: 0, outOfRange: 0 });
  const selectedFinalizedCells = selectedItems.filter(item =>
    item.session.record.recordingStatus === 'finalized',
  );
  const toVoid = selectedFinalizedCells.filter(item => !isVoided(voidSet(item.session.record.id), item.row, item.field));
  const toRestore = selectedFinalizedCells.filter(item => isVoided(voidSet(item.session.record.id), item.row, item.field));

  function coordinateAt(clientX: number, clientY: number): CellCoordinate | null {
    const target = document.elementFromPoint(clientX, clientY)?.closest<HTMLElement>('[data-table-row][data-table-column]');
    if (!target) return null;
    const row = Number(target.dataset.tableRow);
    const column = Number(target.dataset.tableColumn);
    return Number.isInteger(row) && Number.isInteger(column) ? { row, column } : null;
  }

  function selectRectangle(start: CellCoordinate, end: CellCoordinate) {
    const next = new Set<string>();
    for (const { row, column } of selectionRectangle(start, end)) {
      const session = columns[column]?.session;
      if (session) {
        next.add(cellId(session.record.id, row, 'temp'));
        next.add(cellId(session.record.id, row, 'product'));
      }
    }
    setSelected(next);
    setPopup(null);
  }

  function fieldAt(clientX: number, clientY: number): ReadingField | null {
    const field = document.elementFromPoint(clientX, clientY)?.closest<HTMLElement>('[data-field]')?.dataset.field;
    return field === 'temp' || field === 'product' ? field : null;
  }

  function showCellPopup(key: string) {
    const element = cellElements.current.get(key);
    if (!element) { setPopup({ key, left: window.innerWidth / 2, top: window.innerHeight / 2 }); return; }
    const rect = element.getBoundingClientRect();
    const popupWidth = Math.min(400, window.innerWidth - 32);
    const popupHeight = Math.min(window.innerHeight * 0.72, 544);
    const horizontalInset = Math.min(window.innerWidth / 2, popupWidth / 2 + 16);
    const verticalInset = Math.min(window.innerHeight / 2, popupHeight / 2 + 16);
    const left = Math.max(horizontalInset, Math.min(window.innerWidth - horizontalInset, rect.left + rect.width / 2));
    const top = Math.max(verticalInset, Math.min(window.innerHeight - verticalInset, rect.top + rect.height / 2));
    setPopup({ key, left, top });
  }

  function showSectionPopup(rowNumber: number, sectionName: string, anchor: HTMLElement) {
    const rect = anchor.getBoundingClientRect();
    const popupWidth = Math.min(400, Math.max(0, window.innerWidth - 32));
    const popupHeight = 96;
    const { left, top } = clampSectionPopupPosition(rect, window.innerWidth, window.innerHeight, popupWidth, popupHeight);
    setSectionPopup({ row: rowNumber, name: sectionName, left, top });
  }

  function hideSectionPopup(rowNumber?: number) {
    setSectionPopup(current => (current && (rowNumber === undefined || current.row === rowNumber) ? null : current));
  }

  function onPointerDown(event: React.PointerEvent<HTMLDivElement>) {
    const target = (event.target as HTMLElement).closest<HTMLElement>('[data-table-row][data-table-column]');
    if (!target) return;
    const row = Number(target.dataset.tableRow);
    const column = Number(target.dataset.tableColumn);
    if (!Number.isInteger(row) || !Number.isInteger(column)) return;
    gesture.current = {
      pointerId: event.pointerId,
      start: { row, column },
      x: event.clientX,
      y: event.clientY,
      dragging: false,
      additive: event.ctrlKey || event.metaKey,
    };
    if (event.pointerType === 'mouse') {
      event.currentTarget.setPointerCapture(event.pointerId);
      event.currentTarget.focus({ preventScroll: true });
      event.preventDefault();
    }
  }

  function onPointerMove(event: React.PointerEvent<HTMLDivElement>) {
    const current = gesture.current;
    if (!current || current.pointerId !== event.pointerId || event.pointerType !== 'mouse') return;
    if (!current.dragging && !shouldStartCellDrag(current.x, current.y, event.clientX, event.clientY)) return;
    current.dragging = true;
    const end = coordinateAt(event.clientX, event.clientY);
    if (end) selectRectangle(current.start, end);
  }

  function onPointerUp(event: React.PointerEvent<HTMLDivElement>) {
    const current = gesture.current;
    if (!current || current.pointerId !== event.pointerId) return;
    const end = coordinateAt(event.clientX, event.clientY);
    if (!current.dragging && end) {
      const session = columns[end.column]?.session;
      if (session) {
        const hitField = fieldAt(event.clientX, event.clientY);
        const keys = hitField
          ? [cellId(session.record.id, end.row, hitField)]
          : [cellId(session.record.id, end.row, 'temp'), cellId(session.record.id, end.row, 'product')];
        const next = current.additive ? new Set(selected) : new Set<string>();
        for (const key of keys) {
          if (current.additive && next.has(key)) next.delete(key);
          else next.add(key);
        }
        setSelected(next);
        if (keys.length === 1 && next.size === 1 && next.has(keys[0])) showCellPopup(keys[0]);
        else setPopup(null);
      }
    } else if (end) {
      selectRectangle(current.start, end);
    }
    gesture.current = null;
    if (event.currentTarget.hasPointerCapture(event.pointerId)) event.currentTarget.releasePointerCapture(event.pointerId);
  }

  function onPointerCancel(event: React.PointerEvent<HTMLDivElement>) {
    if (gesture.current?.pointerId === event.pointerId) gesture.current = null;
  }

  async function runVoid(items: typeof toVoid, voided: boolean) {
    try {
      for (const item of items) await props.onVoid(item.session.record.id, item.row, item.field, voided);
    } catch {
      // The parent surfaces the API error in the manager status region.
    }
  }

  const sectionNameForRow = (rowNumber: number, hourSlot: string): string | null =>
    props.layouts?.length ? resolveRowSection(props.layouts, hourSlot, rowNumber)?.sectionName ?? null : null;
  const headerHourSlot = sessions[sessions.length - 1]?.record.hourSlot;
  // Section per row for the row headers/dividers (#190), resolved at
  // the header hour like the inline name used to be. Index 0 = row 1.
  const rowSections = React.useMemo(
    () => Array.from({ length: 50 }, (_, index) => (headerHourSlot ? sectionNameForRow(index + 1, headerHourSlot) : null)),
    [headerHourSlot, props.layouts],
  );
  const sectionStarts = React.useMemo(() => sectionStartRows(rowSections), [rowSections]);
  const popupSession = popup ? selectedItems.find(item => item.key === popup.key)?.session : undefined;
  const popupItem = popup ? selectedItems.find(item => item.key === popup.key) : undefined;
  const popupRow = popupItem?.session.payload.rows.find(row => row.number === popupItem.row);
  const popupCell = popupItem ? popupRow?.[popupItem.field] : undefined;
  const popupVoided = popupItem ? isVoided(voidSet(popupItem.session.record.id), popupItem.row, popupItem.field) : false;
  const popupAuditKey = popupItem ? `${popupItem.session.record.id}:${cellKey(popupItem.row, popupItem.field)}` : '';
  const popupAudit = popupItem ? props.auditByCell[popupAuditKey] : undefined;
  const popupSectionName = popupItem && popupSession ? sectionNameForRow(popupItem.row, popupSession.record.hourSlot) : null;

  React.useEffect(() => {
    setSelected(new Set());
    setPopup(null);
    setSectionPopup(null);
  }, [props.day, props.sessions]);

  // Tap/press elsewhere dismisses the section popup (#190). Header
  // presses are handled by the header itself (hover/tap/focus), so
  // they are ignored here; Escape is covered too when focus has
  // already left the grid section.
  React.useEffect(() => {
    if (!sectionPopup) return;
    const onPointerDown = (event: PointerEvent) => {
      if (!(event.target instanceof Element) || !event.target.closest('[data-section-header]')) {
        setSectionPopup(null);
      }
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setSectionPopup(null);
    };
    document.addEventListener('pointerdown', onPointerDown);
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('pointerdown', onPointerDown);
      document.removeEventListener('keydown', onKeyDown);
    };
  }, [sectionPopup]);

  React.useEffect(() => {
    if (popupItem) void props.onAudit(popupItem.session.record.id, popupItem.row, popupItem.field);
  }, [popup?.key]);

  return (
    <section className="manager-readings-grid" aria-label="Readings table" onKeyDown={event => { if (event.key === 'Escape') { gesture.current = null; setSelected(new Set()); setPopup(null); setSectionPopup(null); } }}>
      <div className="manager-grid-controls">
        <label>
          Day
          <input type="date" value={props.day} onChange={event => { setSelected(new Set()); setPopup(null); setSectionPopup(null); props.onDayChange(event.target.value); }} />
        </label>
        <span className="manager-grid-hint">Teal = unit · Amber = product · Click a value to select it · Ctrl/Cmd-click to add · Drag to select a rectangle (both values)</span>
      </div>
      <p className="manager-grid-summary">
        {`Unit average: ${daySummary.tempCounted ? (daySummary.tempTotal / daySummary.tempCounted).toFixed(1) + ' °C' : 'no counted readings'}`}
        {' · '}
        {`Product average: ${daySummary.productCounted ? (daySummary.productTotal / daySummary.productCounted).toFixed(1) + ' °C' : 'no counted readings'}`}
        {' · '}{daySummary.tempCounted + daySummary.productCounted} counted · {daySummary.voided} voided excluded · {daySummary.empty} empty
        {props.layouts?.length ? ` · ${daySummary.outOfRange} out of range` : ''}
      </p>
      <div className="manager-grid-toolbar" role="toolbar" aria-label="Selected cell actions">
        <span aria-live="polite">{selectedItems.length ? `${selectedItems.length} selected` : 'No cells selected'}</span>
        <button type="button" disabled={!toVoid.length || !!props.busyCell} onClick={() => void runVoid(toVoid, true)}>Void selected</button>
        <button type="button" disabled={!toRestore.length || !!props.busyCell} onClick={() => void runVoid(toRestore, false)}>Restore selected</button>
        <button type="button" disabled={!selected.size} onClick={() => { setSelected(new Set()); setPopup(null); setSectionPopup(null); }}>Clear</button>
      </div>
      <div
        className="manager-grid-scroll"
        ref={scrollRef}
        tabIndex={0}
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={onPointerUp}
        onPointerCancel={onPointerCancel}
      >
        <table className="manager-grid-table">
          <thead>
            <tr>
              <th scope="col" className="manager-grid-corner">Row</th>
              {columns.map(({ key, hour, session }) => (
                <th scope="col" key={key} data-hour={hour} title={session ? `${session.record.hourSlot} · recorder ${session.record.accountId} · device ${session.record.deviceId}` : 'No upload recorded for this hour'}>
                  <span>{session
                    ? new Date(session.record.hourSlot).toLocaleString([], { month: 'short', day: 'numeric', hour: 'numeric' })
                    : new Date(`${props.day}T${String(hour).padStart(2, '0')}:00:00`).toLocaleTimeString([], { hour: 'numeric' })}</span>
                  <small>{session ? `${session.record.accountId} · ${session.record.recordingStatus} · sync ${session.record.syncStatus}` : 'No upload'}</small>
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {Array.from({ length: 50 }, (_, index) => index + 1).map(rowNumber => {
              const sectionName = rowSections[rowNumber - 1] ?? null;
              return (
              <tr key={rowNumber} className={sectionStarts.has(rowNumber) ? 'manager-grid-section-start' : undefined}>
                <th
                  scope="row"
                  aria-label={sectionName ? `Row ${rowNumber} · ${sectionName}` : `Row ${rowNumber}`}
                  title={sectionName ?? undefined}
                  tabIndex={sectionName ? 0 : undefined}
                  data-section-header={sectionName ? rowNumber : undefined}
                  onPointerDown={sectionName ? event => { sectionPointer.current = { type: event.pointerType, at: Date.now() }; } : undefined}
                  onMouseEnter={sectionName ? event => showSectionPopup(rowNumber, sectionName, event.currentTarget) : undefined}
                  onMouseLeave={sectionName ? () => hideSectionPopup(rowNumber) : undefined}
                  onFocus={sectionName ? event => {
                    const last = sectionPointer.current;
                    if (last && last.type !== 'mouse' && Date.now() - last.at < 1000) return;
                    showSectionPopup(rowNumber, sectionName, event.currentTarget);
                  } : undefined}
                  onBlur={sectionName ? () => hideSectionPopup(rowNumber) : undefined}
                  onClick={sectionName ? event => {
                    const last = sectionPointer.current;
                    if (event.detail > 0 && last?.type === 'mouse') {
                      showSectionPopup(rowNumber, sectionName, event.currentTarget);
                      return;
                    }
                    if (sectionPopup?.row === rowNumber) hideSectionPopup(rowNumber);
                    else showSectionPopup(rowNumber, sectionName, event.currentTarget);
                  } : undefined}
                >{rowNumber}</th>
                {columns.map(({ key: columnKey, session }, column) => {
                  if (!session) {
                    return <td key={columnKey} className="manager-grid-empty-hour" data-table-row={rowNumber} data-table-column={column} aria-label={`Row ${rowNumber}, ${columnKey}, no upload`}><span>—</span></td>;
                  }
                  const { record, payload } = session;
                  const row = payload.rows.find(item => item.number === rowNumber);
                  return (
                    <td key={record.id} data-table-row={rowNumber} data-table-column={column}>
                      <div className="manager-grid-cell-stack">
                        {(['temp', 'product'] as const).map(field => {
                          const cell = row?.[field];
                          const voided = isVoided(voidSet(record.id), rowNumber, field);
                          const key = cellId(record.id, rowNumber, field);
                          const isSelected = selected.has(key);
                          const value = cell?.state === 'value' ? `${cell.value?.toFixed(1)}°` : cell?.state === 'empty' ? 'Empty' : '—';
                          const outOfRange = props.layouts?.length && cell
                            ? highlightForRow(props.layouts, rowNumber, payload.hourSlot, field, cell, voided) === 'out-of-range'
                            : false;
                          const sectionName = sectionNameForRow(rowNumber, payload.hourSlot);
                          const cellTitle = [sectionName, voided ? 'Voided · excluded from calculations' : cell?.state === 'empty' ? 'Explicitly marked empty' : null].filter(Boolean).join(' · ') || undefined;
                          return (
                            <button
                              key={field}
                              ref={element => { if (element) cellElements.current.set(key, element); else cellElements.current.delete(key); }}
                              type="button"
                              className={['manager-grid-cell', field === 'temp' ? 'manager-grid-cell-temp' : 'manager-grid-cell-product', voided ? 'is-voided' : '', isSelected ? 'is-selected' : '', outOfRange ? 'is-out-of-range' : ''].filter(Boolean).join(' ')}
                              data-table-row={rowNumber}
                              data-table-column={column}
                              data-field={field}
                              aria-label={`Row ${rowNumber}${sectionName ? ` · ${sectionName}` : ''}, ${new Date(record.hourSlot).toLocaleString()}, ${field}, ${cell?.state === 'value' || cell?.state === 'empty' ? value : 'not recorded'}${voided ? ', voided' : ''}`}
                              aria-pressed={isSelected}
                              title={cellTitle}
                              onClick={event => {
                                if (event.detail !== 0) return;
                                const next = event.ctrlKey || event.metaKey ? new Set(selected) : new Set<string>();
                                if (next.has(key)) next.delete(key);
                                else next.add(key);
                                setSelected(next);
                                if (next.size === 1 && next.has(key)) showCellPopup(key);
                                else setPopup(null);
                              }}
                            >
                              {value}
                            </button>
                          );
                        })}
                      </div>
                    </td>
                  );
                })}
              </tr>
              );
            })}
          </tbody>
        </table>
      </div>
      {sessions.length === 0 && <p>No sessions for this day. Choose another date or load sessions.</p>}
      {popup && popupItem && popupSession && popupCell && (
        <div className="manager-grid-popup" role="dialog" aria-label="Reading details" style={{ left: popup.left, top: popup.top }}>
          <div className="manager-grid-popup-header">
            <strong>Row {popupItem.row}{popupSectionName ? ` · ${popupSectionName}` : ''} · {new Date(popupSession.record.hourSlot).toLocaleString()}</strong>
            <button type="button" onClick={() => setPopup(null)} aria-label="Close details">×</button>
          </div>
          <div className="manager-grid-popup-value">{popupCell.state === 'value' ? `${popupCell.value?.toFixed(1)} °C` : popupCell.state === 'empty' ? 'Empty' : 'Not recorded'}</div>
          {popupRow && (
            <div className="manager-grid-popup-pair">
              <span className="is-temp">{`Unit: ${popupRow.temp.state === 'value' ? `${popupRow.temp.value?.toFixed(1)} °C` : popupRow.temp.state === 'empty' ? 'Empty' : 'Not recorded'}`}</span>
              <span className="is-product">{`Product: ${popupRow.product.state === 'value' ? `${popupRow.product.value?.toFixed(1)} °C` : popupRow.product.state === 'empty' ? 'Empty' : 'Not recorded'}`}</span>
            </div>
          )}
          <dl>
            <div><dt>Measurement</dt><dd>{popupItem.field === 'temp' ? 'Unit temperature' : 'Product temperature'}</dd></div>
            {popupSectionName && <div><dt>Section</dt><dd>{popupSectionName}</dd></div>}
            <div><dt>Recorded at</dt><dd>{popupCell.history.at(-1)?.recordedAt ? new Date(popupCell.history.at(-1)!.recordedAt).toLocaleString() : 'No reading recorded'}</dd></div>
            <div><dt>Recorder</dt><dd>{popupSession.record.accountId}</dd></div>
            <div><dt>Device</dt><dd>{popupSession.record.deviceId}</dd></div>
            <div><dt>Status</dt><dd>{popupVoided ? 'Voided · excluded from calculations' : popupCell.state === 'value' ? 'Active · counted' : popupCell.state === 'empty' ? 'Explicitly empty' : 'Not recorded'}</dd></div>
          </dl>
          <div className="manager-grid-history">
            <strong>Reading history</strong>
            {popupCell.history.length ? [...popupCell.history].reverse().map((change, index) => (
              <p key={index}>{new Date(change.recordedAt).toLocaleString()} · {change.state === 'value' ? `${change.value} °C` : 'Marked empty'}</p>
            )) : <p>No recorded changes.</p>}
          </div>
          <div className="manager-grid-audit">
            <div className="manager-grid-audit-heading">
              <strong>Void audit history</strong>
            </div>
            {props.busyCell === popupAuditKey && !popupAudit ? <p>Loading audit history…</p> : popupAudit ? popupAudit.length ? popupAudit.map(entry => (
              <p key={entry.id}>{entry.changedAt ? new Date(entry.changedAt).toLocaleString() : 'Unknown time'} · {entry.managerEmail ?? entry.managerUid} · {entry.previousVoided ? 'Void' : 'Active'} → {entry.newVoided ? 'Void' : 'Active'}</p>
            )) : <p>No void changes recorded.</p> : <p>Audit history is unavailable. Check the manager status message.</p>}
          </div>
        </div>
      )}
      {sectionPopup && (
        <div className="manager-grid-section-popup" aria-hidden="true" style={{ left: sectionPopup.left, top: sectionPopup.top }}>{sectionPopup.name}</div>
      )}
    </section>
  );
}
