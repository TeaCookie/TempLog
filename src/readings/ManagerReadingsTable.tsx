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
import { countOutOfRangeReadings, highlightForRow, type DoorIdResolver, type UnitTypesConfig } from './unit-types';
import { selectionRectangle, shouldStartCellDrag, type CellCoordinate } from './manager-readings-table';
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
  field: ReadingField;
  day: string;
  onDayChange: (day: string) => void;
  onFieldChange: (field: ReadingField) => void;
  voidsBySession: Record<string, VoidAnnotation[]>;
  auditByCell: Record<string, VoidAuditEntry[]>;
  busyCell: string;
  unitTypesConfig?: UnitTypesConfig | null;
  resolveDoorId?: DoorIdResolver;
  onVoid: (sessionId: string, row: number, field: ReadingField, voided: boolean) => Promise<void>;
  onAudit: (sessionId: string, row: number, field: ReadingField) => Promise<void>;
};

type ManagerTableColumn = { key: string; hour: number; session: ManagerTableSession | null };

const cellId = (sessionId: string, row: number, field: ReadingField) => `${sessionId}:${row}:${field}`;

export function ManagerReadingsTable(props: Props) {
  const [selected, setSelected] = React.useState<Set<string>>(new Set());
  const [popup, setPopup] = React.useState<{ key: string; left: number; top: number } | null>(null);
  const cellElements = React.useRef(new Map<string, HTMLButtonElement>());
  const gesture = React.useRef<{ pointerId: number; start: CellCoordinate; x: number; y: number; dragging: boolean; additive: boolean } | null>(null);
  const scrollRef = React.useRef<HTMLDivElement>(null);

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
    const fieldSummary = summarizeSession(payload, voids)[props.field];
    return {
      total: summary.total + (fieldSummary.average ?? 0) * fieldSummary.counted,
      counted: summary.counted + fieldSummary.counted,
      voided: summary.voided + fieldSummary.voidedValues,
      empty: summary.empty + fieldSummary.empty,
      outOfRange: summary.outOfRange + (props.unitTypesConfig
        ? countOutOfRangeReadings(payload, props.unitTypesConfig, props.resolveDoorId ?? (() => undefined), voids)
        : 0),
    };
  }, { total: 0, counted: 0, voided: 0, empty: 0, outOfRange: 0 });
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
      if (session) next.add(cellId(session.record.id, row, props.field));
    }
    setSelected(next);
    setPopup(null);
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
        const key = cellId(session.record.id, end.row, props.field);
        const next = current.additive ? new Set(selected) : new Set<string>();
        if (current.additive && next.has(key)) next.delete(key);
        else next.add(key);
        setSelected(next);
        if (next.size === 1 && next.has(key)) showCellPopup(key);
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

  const popupSession = popup ? selectedItems.find(item => item.key === popup.key)?.session : undefined;
  const popupItem = popup ? selectedItems.find(item => item.key === popup.key) : undefined;
  const popupRow = popupItem?.session.payload.rows.find(row => row.number === popupItem.row);
  const popupCell = popupRow?.[props.field];
  const popupVoided = popupItem ? isVoided(voidSet(popupItem.session.record.id), popupItem.row, popupItem.field) : false;
  const popupAuditKey = popupItem ? `${popupItem.session.record.id}:${cellKey(popupItem.row, popupItem.field)}` : '';
  const popupAudit = popupItem ? props.auditByCell[popupAuditKey] : undefined;

  React.useEffect(() => {
    setSelected(new Set());
    setPopup(null);
  }, [props.day, props.field, props.sessions]);

  React.useEffect(() => {
    if (popupItem) void props.onAudit(popupItem.session.record.id, popupItem.row, popupItem.field);
  }, [popup?.key]);

  return (
    <section className="manager-readings-grid" aria-label="Readings table" onKeyDown={event => { if (event.key === 'Escape') { gesture.current = null; setSelected(new Set()); setPopup(null); } }}>
      <div className="manager-grid-controls">
        <label>
          Day
          <input type="date" value={props.day} onChange={event => { setSelected(new Set()); setPopup(null); props.onDayChange(event.target.value); }} />
        </label>
        <label>
          Measurement
          <select value={props.field} onChange={event => { setSelected(new Set()); setPopup(null); props.onFieldChange(event.target.value as ReadingField); }}>
            <option value="temp">Unit temperature</option>
            <option value="product">Product temperature</option>
          </select>
        </label>
        <span className="manager-grid-hint">Click to select · Ctrl/Cmd-click to add · Drag to select a rectangle</span>
      </div>
      <p className="manager-grid-summary">
        {props.field === 'temp' ? 'Unit temperature' : 'Product temperature'} · Average: {daySummary.counted ? (daySummary.total / daySummary.counted).toFixed(1) + ' °C' : 'no counted readings'}
        {' · '}{daySummary.counted} counted · {daySummary.voided} voided excluded · {daySummary.empty} empty
        {props.unitTypesConfig ? ` · ${daySummary.outOfRange} out of range` : ''}
      </p>
      <div className="manager-grid-toolbar" role="toolbar" aria-label="Selected cell actions">
        <span aria-live="polite">{selectedItems.length ? `${selectedItems.length} selected` : 'No cells selected'}</span>
        <button type="button" disabled={!toVoid.length || !!props.busyCell} onClick={() => void runVoid(toVoid, true)}>Void selected</button>
        <button type="button" disabled={!toRestore.length || !!props.busyCell} onClick={() => void runVoid(toRestore, false)}>Restore selected</button>
        <button type="button" disabled={!selected.size} onClick={() => { setSelected(new Set()); setPopup(null); }}>Clear</button>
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
            {Array.from({ length: 50 }, (_, index) => index + 1).map(rowNumber => (
              <tr key={rowNumber}>
                <th scope="row">{rowNumber}</th>
                {columns.map(({ key: columnKey, session }, column) => {
                  if (!session) {
                    return <td key={columnKey} className="manager-grid-empty-hour" data-table-row={rowNumber} data-table-column={column} aria-label={`Row ${rowNumber}, ${columnKey}, no upload`}><span>—</span></td>;
                  }
                  const { record, payload } = session;
                  const row = payload.rows.find(item => item.number === rowNumber);
                  const cell = row?.[props.field];
                  const voided = isVoided(voidSet(record.id), rowNumber, props.field);
                  const key = cellId(record.id, rowNumber, props.field);
                  const isSelected = selected.has(key);
                  const value = cell?.state === 'value' ? `${cell.value?.toFixed(1)}°` : cell?.state === 'empty' ? 'Empty' : '';
                  const outOfRange = props.unitTypesConfig && cell
                    ? highlightForRow(props.unitTypesConfig, props.resolveDoorId ?? (() => undefined), rowNumber, payload.hourSlot, props.field, cell, voided) === 'out-of-range'
                    : false;
                  return (
                    <td key={record.id} data-table-row={rowNumber} data-table-column={column}>
                      <button
                        ref={element => { if (element) cellElements.current.set(key, element); else cellElements.current.delete(key); }}
                        type="button"
                        className={['manager-grid-cell', voided ? 'is-voided' : '', isSelected ? 'is-selected' : '', outOfRange ? 'is-out-of-range' : ''].filter(Boolean).join(' ')}
                        data-table-row={rowNumber}
                        data-table-column={column}
                        aria-label={`Row ${rowNumber}, ${new Date(record.hourSlot).toLocaleString()}, ${props.field}, ${value || 'not recorded'}${voided ? ', voided' : ''}`}
                        aria-pressed={isSelected}
                        title={voided ? 'Voided · excluded from calculations' : cell?.state === 'empty' ? 'Explicitly marked empty' : undefined}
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
                    </td>
                  );
                })}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {sessions.length === 0 && <p>No sessions for this day. Choose another date or load sessions.</p>}
      {popup && popupItem && popupSession && popupCell && (
        <div className="manager-grid-popup" role="dialog" aria-label="Reading details" style={{ left: popup.left, top: popup.top }}>
          <div className="manager-grid-popup-header">
            <strong>Row {popupItem.row} · {new Date(popupSession.record.hourSlot).toLocaleString()}</strong>
            <button type="button" onClick={() => setPopup(null)} aria-label="Close details">×</button>
          </div>
          <div className="manager-grid-popup-value">{popupCell.state === 'value' ? `${popupCell.value?.toFixed(1)} °C` : popupCell.state === 'empty' ? 'Empty' : 'Not recorded'}</div>
          <dl>
            <div><dt>Measurement</dt><dd>{props.field === 'temp' ? 'Unit temperature' : 'Product temperature'}</dd></div>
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
    </section>
  );
}
