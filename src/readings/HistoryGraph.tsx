import React from 'react';
import { getApiToken } from '../auth';
import { decryptSession, type EncryptedSession } from './session-crypto';
import { voidKeySet, type VoidAnnotation } from './voiding';
import {
  DECRYPT_CHUNK_SIZE,
  HISTORY_RETENTION_DAYS,
  buildRowSeries,
  clampHistoryRange,
  dateRangeToMs,
  decryptInChunks,
  formatUtcDateInput,
  graphSessionCacheKey,
  historySessionsPath,
  isSessionPayload,
  seriesValueBounds,
  splitCountedRuns,
  type FieldSeries,
  type GraphMode,
  type GraphPoint,
  type GraphSession,
  type RowSeries,
} from './history-graph';

type SessionRecord = {
  id: string;
  hourSlot: string;
  snapshotVersion: number;
  envelope: EncryptedSession;
  voids?: VoidAnnotation[];
};

const CHART_WIDTH = 720;
const CHART_HEIGHT = 280;
const PAD = { left: 48, right: 16, top: 16, bottom: 36 };
const TEMP_COLOR = '#0f766e';
const PRODUCT_COLOR = '#b45309';
const DAY_MS = 24 * 60 * 60 * 1000;

function utcTodayMs(): number {
  const now = new Date();
  return Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
}

/** Preset ending today (UTC) spanning the given number of days. */
function presetDates(days: number): { from: string; to: string } {
  const toMs = utcTodayMs();
  return {
    from: formatUtcDateInput(toMs - (days - 1) * DAY_MS),
    to: formatUtcDateInput(toMs),
  };
}

function toChartXY(point: GraphPoint, range: { fromMs: number; toMs: number }, bounds: { min: number; max: number }): { x: number; y: number } {
  const plotWidth = CHART_WIDTH - PAD.left - PAD.right;
  const plotHeight = CHART_HEIGHT - PAD.top - PAD.bottom;
  const spanMs = Math.max(1, range.toMs - range.fromMs);
  const x = PAD.left + ((point.tMs - range.fromMs) / spanMs) * plotWidth;
  if (point.value === null) return { x, y: PAD.top + plotHeight };
  const y = PAD.top + (1 - (point.value - bounds.min) / (bounds.max - bounds.min)) * plotHeight;
  return { x, y };
}

function pointsAttribute(run: readonly GraphPoint[], range: { fromMs: number; toMs: number }, bounds: { min: number; max: number }): string {
  return run.map(point => {
    const { x, y } = toChartXY(point, range, bounds);
    return `${x.toFixed(1)},${y.toFixed(1)}`;
  }).join(' ');
}

function fieldSummary(label: string, series: FieldSeries, mode: GraphMode): string {
  const parts = [`${label}: ${series.counted} counted`];
  if (series.voided > 0) parts.push(`${series.voided} voided excluded`);
  if (series.empty > 0) parts.push(`${series.empty} empty`);
  if (mode === 'hourly') parts.push(`${series.missing} missed`);
  return parts.join(', ');
}

export function HistoryGraph({ privateKeyPem, managerIdentityId }: { privateKeyPem: string; managerIdentityId?: string }) {
  const [rowNumber, setRowNumber] = React.useState(1);
  const [mode, setMode] = React.useState<GraphMode>('hourly');
  const [fromDate, setFromDate] = React.useState(() => presetDates(7).from);
  const [toDate, setToDate] = React.useState(() => presetDates(7).to);
  const [loading, setLoading] = React.useState(false);
  const [progress, setProgress] = React.useState<{ done: number; total: number } | null>(null);
  const [status, setStatus] = React.useState('');
  const [rangeNote, setRangeNote] = React.useState('');
  const [sessions, setSessions] = React.useState<GraphSession[]>([]);
  const [appliedRange, setAppliedRange] = React.useState<{ fromMs: number; toMs: number } | null>(null);
  const cacheRef = React.useRef(new Map<string, GraphSession>());

  const series = React.useMemo<RowSeries | null>(() => (
    appliedRange ? buildRowSeries(sessions, rowNumber, mode, appliedRange) : null
  ), [sessions, rowNumber, mode, appliedRange]);

  async function loadGraph() {
    const requested = dateRangeToMs(fromDate, toDate);
    if (!requested) {
      setStatus('Choose a valid date range with the from date on or before the to date.');
      return;
    }
    const range = clampHistoryRange(requested.fromMs, requested.toMs, Date.now());
    setRangeNote(range.clamped
      ? `Range limited to the retained ${HISTORY_RETENTION_DAYS} days.`
      : '');
    if (range.fromMs >= range.toMs) {
      setSessions([]);
      setAppliedRange(range);
      setStatus('That range is outside the retained history, so there is nothing to show.');
      return;
    }
    setLoading(true);
    setStatus('');
    setProgress(null);
    setAppliedRange(range);
    try {
      const token = await getApiToken();
      if (!token) throw new Error('Your sign-in has expired.');
      const response = await fetch(historySessionsPath(range, managerIdentityId), {
        headers: { Authorization: 'Bearer ' + token },
        cache: 'no-store',
      });
      const result = await response.json() as { sessions?: SessionRecord[]; error?: string };
      if (!response.ok || !Array.isArray(result.sessions)) throw new Error(result.error ?? 'Could not load encrypted sessions.');
      const records = result.sessions;
      const cache = cacheRef.current;
      const missing = records.filter(record => !cache.has(graphSessionCacheKey(record.id, record.snapshotVersion)));
      // Decrypt in chunks with yields between them: a 90-day range is up to
      // ~2,160 sessions, and decrypting them in one await would freeze the
      // page. Already-decrypted payloads come from the cache.
      const decrypted = await decryptInChunks(missing, async record => {
        const payload = await decryptSession(
          record.envelope,
          privateKeyPem,
          managerIdentityId ? { managerIdentityId } : undefined,
        );
        return isSessionPayload(payload) && payload.hourSlot === record.hourSlot
          ? { hourSlot: record.hourSlot, payload, voids: voidKeySet(record.voids) }
          : null;
      }, {
        chunkSize: DECRYPT_CHUNK_SIZE,
        onProgress: (done, total) => setProgress({ done, total }),
      });
      decrypted.forEach((graphSession, index) => {
        if (graphSession) cache.set(graphSessionCacheKey(missing[index].id, missing[index].snapshotVersion), graphSession);
      });
      const ordered = records
        .map(record => cache.get(graphSessionCacheKey(record.id, record.snapshotVersion)))
        .filter((graphSession): graphSession is GraphSession => graphSession !== undefined);
      setSessions(ordered);
      const failed = records.length - ordered.length;
      setStatus(records.length === 0
        ? 'No sessions in this range.'
        : failed === 0
          ? `${ordered.length} encrypted session${ordered.length === 1 ? '' : 's'} decrypted.`
          : `${ordered.length} of ${records.length} sessions decrypted. ${failed} could not be decrypted; encrypted sessions remain stored.`);
    } catch (error) {
      setStatus(error instanceof Error ? error.message : 'Could not load the history graph.');
    } finally {
      setLoading(false);
      setProgress(null);
    }
  }

  const bounds = series ? seriesValueBounds(series.temp, series.product) : null;
  const paddedBounds = bounds
    ? { min: bounds.min - 1, max: bounds.max + 1 }
    : null;
  const tempRuns = series && paddedBounds ? splitCountedRuns(series.temp.points) : [];
  const productRuns = series && paddedBounds ? splitCountedRuns(series.product.points) : [];

  function renderFieldMarkers(fieldSeries: FieldSeries, color: string, label: string, range: { fromMs: number; toMs: number }, scaleBounds: { min: number; max: number }) {
    return fieldSeries.points.map((point, index) => {
      if (point.kind === 'voided' && point.value !== null) {
        const { x, y } = toChartXY(point, range, scaleBounds);
        return <circle key={`${label}-void-${index}`} cx={x} cy={y} r={3} fill={color} opacity={0.35}><title>{`${label} voided reading excluded`}</title></circle>;
      }
      if (point.kind === 'empty') {
        const { x, y } = toChartXY(point, range, scaleBounds);
        return <circle key={`${label}-empty-${index}`} cx={x} cy={y} r={3.5} fill="none" stroke={color} strokeWidth={1.5}><title>{`${label} empty (no product)`}</title></circle>;
      }
      return null;
    });
  }

  function renderRuns(runs: GraphPoint[][], color: string, label: string, range: { fromMs: number; toMs: number }, scaleBounds: { min: number; max: number }) {
    return runs.flatMap((run, runIndex) => {
      if (run.length === 1) {
        const { x, y } = toChartXY(run[0], range, scaleBounds);
        return <circle key={`${label}-single-${runIndex}`} cx={x} cy={y} r={2.5} fill={color} />;
      }
      return <polyline key={`${label}-run-${runIndex}`} fill="none" stroke={color} strokeWidth={2} strokeLinejoin="round" points={pointsAttribute(run, range, scaleBounds)} />;
    });
  }

  return (
    <section className="history-graph" aria-labelledby="history-graph-title">
      <h3 id="history-graph-title">History graph</h3>
      <p>Choose a row and a date range up to the retained {HISTORY_RETENTION_DAYS} days. Sessions are fetched encrypted for this range only and decrypted in this browser.</p>
      <div className="history-controls">
        <label htmlFor="history-row">
          Row
          <select
            id="history-row"
            value={rowNumber}
            onChange={(event) => setRowNumber(Number(event.target.value))}
          >
            {Array.from({ length: 50 }, (_, index) => (
              <option key={index + 1} value={index + 1}>{index + 1}</option>
            ))}
          </select>
        </label>
        <fieldset className="history-mode">
          <legend>View</legend>
          <label>
            <input type="radio" name="history-mode" value="exact" checked={mode === 'exact'} onChange={() => setMode('exact')} />
            Exact
          </label>
          <label>
            <input type="radio" name="history-mode" value="hourly" checked={mode === 'hourly'} onChange={() => setMode('hourly')} />
            Hourly
          </label>
        </fieldset>
        <label htmlFor="history-from">
          From
          <input id="history-from" type="date" value={fromDate} max={toDate} onChange={(event) => setFromDate(event.target.value)} />
        </label>
        <label htmlFor="history-to">
          To
          <input id="history-to" type="date" value={toDate} min={fromDate} onChange={(event) => setToDate(event.target.value)} />
        </label>
      </div>
      <div className="history-presets" aria-label="Date range presets">
        {([[1, '1 day'], [7, '7 days'], [30, '30 days'], [90, '90 days']] as Array<[number, string]>).map(([days, label]) => (
          <button
            key={days}
            type="button"
            onClick={() => {
              const preset = presetDates(days);
              setFromDate(preset.from);
              setToDate(preset.to);
            }}
          >
            {label}
          </button>
        ))}
      </div>
      <button type="button" disabled={loading} onClick={() => void loadGraph()}>
        {loading ? 'Loading…' : 'Load graph'}
      </button>
      {progress && <p role="status">Decrypting sessions… {progress.done} of {progress.total}</p>}
      {status && <p role="status">{status}</p>}
      {rangeNote && <p>{rangeNote}</p>}
      {series && appliedRange && (
        <>
          <p>
            {fieldSummary('Temp', series.temp, mode)}
            {' · '}
            {fieldSummary('Product', series.product, mode)}
          </p>
          {paddedBounds ? (
            <svg
              className="history-chart"
              viewBox={`0 0 ${CHART_WIDTH} ${CHART_HEIGHT}`}
              role="img"
              aria-label={`History graph for row ${rowNumber} from ${formatUtcDateInput(appliedRange.fromMs)} to ${formatUtcDateInput(appliedRange.toMs)}`}
            >
              <rect x={PAD.left} y={PAD.top} width={CHART_WIDTH - PAD.left - PAD.right} height={CHART_HEIGHT - PAD.top - PAD.bottom} fill="#f7f8fa" stroke="#dce2e8" />
              {renderRuns(tempRuns, TEMP_COLOR, 'temp', appliedRange, paddedBounds)}
              {renderRuns(productRuns, PRODUCT_COLOR, 'product', appliedRange, paddedBounds)}
              {renderFieldMarkers(series.temp, TEMP_COLOR, 'Temp', appliedRange, paddedBounds)}
              {renderFieldMarkers(series.product, PRODUCT_COLOR, 'Product', appliedRange, paddedBounds)}
              <text x={4} y={PAD.top + 4} fontSize={11} fill="#536178">{paddedBounds.max.toFixed(1)} °C</text>
              <text x={4} y={CHART_HEIGHT - PAD.bottom + 4} fontSize={11} fill="#536178">{paddedBounds.min.toFixed(1)} °C</text>
              <text x={PAD.left} y={CHART_HEIGHT - 8} fontSize={11} fill="#536178">{formatUtcDateInput(appliedRange.fromMs)}</text>
              <text x={CHART_WIDTH - PAD.right} y={CHART_HEIGHT - 8} fontSize={11} fill="#536178" textAnchor="end">{formatUtcDateInput(appliedRange.toMs - 1)}</text>
            </svg>
          ) : (
            <p>No readings for row {rowNumber} in this range.</p>
          )}
          <p className="history-legend">
            <span><span className="history-swatch" style={{ background: TEMP_COLOR }} /> Temp</span>{' '}
            <span><span className="history-swatch" style={{ background: PRODUCT_COLOR }} /> Product</span>{' '}
            Faded points are voided and excluded. Hollow points are empty. Breaks are missed readings.
          </p>
        </>
      )}
    </section>
  );
}
