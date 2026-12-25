import React from 'react';
import { voidKeySet, type ReadingField } from './voiding';
import {
  HISTORY_RETENTION_DAYS,
  buildRowSeries,
  clampHistoryRange,
  formatUtcDateInput,
  historyRetentionStartMs,
  rankRowSeries,
  seriesValueBounds,
  splitCountedRuns,
  type FieldSeries,
  type GraphMode,
  type GraphPoint,
  type GraphSession,
  type RowSeries,
} from './history-graph';
import { formatLocalDateTime, localDateRangeToMs, localDayKey } from './day-graph';
import { resolveRowSection } from './layouts';
import { unitTypeForRow } from './unit-types';
import { useSharedSessions, type SharedSessions } from './shared-sessions';

type RowThresholds = { tempMax: number | null; productMax: number | null };

const CHART_WIDTH = 720;
const CHART_HEIGHT = 280;
const PAD = { left: 48, right: 16, top: 16, bottom: 36 };
const MINI_WIDTH = 220;
const MINI_HEIGHT = 92;
const MINI_PAD = { left: 30, right: 8, top: 8, bottom: 18 };
const TEMP_COLOR = '#0f766e';
const PRODUCT_COLOR = '#b45309';
const THRESHOLD_COLOR = '#b42318';

function localDayLabel(ms: number): string {
  return localDayKey(new Date(ms).toISOString()) ?? formatUtcDateInput(ms);
}

/** Preset ending today (local) spanning the given number of days. */
function presetDates(days: number): { from: string; to: string } {
  const today = new Date();
  const from = new Date(today.getFullYear(), today.getMonth(), today.getDate() - (days - 1));
  return {
    from: localDayKey(from.toISOString()) ?? formatUtcDateInput(from.getTime()),
    to: localDayKey(today.toISOString()) ?? formatUtcDateInput(today.getTime()),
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

function describePoint(point: GraphPoint | undefined): string {
  if (!point) return 'no record';
  if (point.kind === 'value' && point.value !== null) return `${point.value.toFixed(1)} °C`;
  if (point.kind === 'voided') return `${point.value?.toFixed(1)} °C (voided)`;
  if (point.kind === 'empty') return 'empty';
  return 'missed';
}

function marginLabel(rank: { worstMargin: number | null; span: number | null }): string {
  if (rank.worstMargin !== null) {
    return rank.worstMargin > 0 ? `worst +${rank.worstMargin.toFixed(1)}° over` : `closest ${rank.worstMargin.toFixed(1)}° under`;
  }
  return rank.span !== null ? `swing ${rank.span.toFixed(1)}°` : 'no readings';
}

/** Stride-downsample drawable runs for mini charts (keeps run endpoints). */
function strideRuns(runs: GraphPoint[][], maxPoints = 140): GraphPoint[][] {
  const total = runs.reduce((sum, run) => sum + run.length, 0);
  if (total <= maxPoints) return runs;
  const stride = Math.ceil(total / maxPoints);
  return runs.map(run => {
    const sampled = run.filter((_, index) => index % stride === 0);
    if (sampled[sampled.length - 1] !== run[run.length - 1]) sampled.push(run[run.length - 1]);
    return sampled;
  }).filter(run => run.length > 0);
}

function expandedBounds(series: RowSeries, thresholds: RowThresholds): { min: number; max: number } | null {
  const bounds = seriesValueBounds(series.temp, series.product);
  if (!bounds) return null;
  const values = [bounds.min, bounds.max, thresholds.tempMax, thresholds.productMax]
    .filter((value): value is number => value !== null);
  return { min: Math.min(...values) - 1, max: Math.max(...values) + 1 };
}

/** Chart-space polygons for the portions of a series above its upper limit (red shading). */
function aboveThresholdAreas(
  points: readonly GraphPoint[],
  threshold: number,
  range: { fromMs: number; toMs: number },
  bounds: { min: number; max: number },
): string[] {
  const polygons: string[] = [];
  let current: Array<{ tMs: number; value: number }> = [];
  const flush = () => {
    if (current.length === 0) return;
    const closing = [...current].reverse().map(point => ({ tMs: point.tMs, value: threshold }));
    polygons.push([...current, ...closing]
      .map(point => {
        const { x, y } = toChartXY({ tMs: point.tMs, hourSlotMs: point.tMs, value: point.value, kind: 'value' }, range, bounds);
        return `${x.toFixed(1)},${y.toFixed(1)}`;
      })
      .join(' '));
    current = [];
  };
  let previous: { tMs: number; value: number } | null = null;
  for (const point of points) {
    const value = point.value as number;
    const crossing = previous !== null && ((previous.value - threshold) * (value - threshold) < 0)
      ? { tMs: previous.tMs + ((threshold - previous.value) * (point.tMs - previous.tMs)) / (value - previous.value), value: threshold }
      : null;
    if (value >= threshold) {
      if (previous !== null && previous.value < threshold && !crossing) current = [];
      if (crossing) current.push(crossing);
      current.push({ tMs: point.tMs, value });
    } else {
      if (crossing) { current.push(crossing); flush(); }
      else if (previous !== null && previous.value >= threshold) flush();
    }
    previous = { tMs: point.tMs, value };
  }
  flush();
  return polygons;
}

function HistoryMiniChart({ series, thresholds, range }: {
  series: RowSeries;
  thresholds: RowThresholds;
  range: { fromMs: number; toMs: number };
}) {
  const bounds = expandedBounds(series, thresholds);
  const tempRuns = React.useMemo(() => strideRuns(splitCountedRuns(series.temp.points)), [series]);
  const productRuns = React.useMemo(() => strideRuns(splitCountedRuns(series.product.points)), [series]);
  if (!bounds) return <p className="history-muted">No readings</p>;
  const x = (tMs: number) => MINI_PAD.left + ((tMs - range.fromMs) / Math.max(1, range.toMs - range.fromMs)) * (MINI_WIDTH - MINI_PAD.left - MINI_PAD.right);
  const y = (value: number) => MINI_PAD.top + (1 - (value - bounds.min) / (bounds.max - bounds.min)) * (MINI_HEIGHT - MINI_PAD.top - MINI_PAD.bottom);
  const clampedY = (value: number) => Math.min(Math.max(y(value), MINI_PAD.top), MINI_HEIGHT - MINI_PAD.bottom);
  const line = (run: GraphPoint[], color: string, key: string) => run.length === 1
    ? <circle key={key} cx={x(run[0].tMs)} cy={y(run[0].value as number)} r={1.8} fill={color} />
    : <polyline key={key} fill="none" stroke={color} strokeWidth={1} strokeLinejoin="round" points={run.map(point => `${x(point.tMs).toFixed(1)},${y(point.value as number).toFixed(1)}`).join(' ')} />;
  const excursionDots = (points: readonly GraphPoint[], threshold: number | null, keyPrefix: string) => threshold === null ? [] : points.flatMap((point, index) => (
    point.kind === 'value' && point.value !== null && point.value > threshold
      ? <circle key={`${keyPrefix}-exc-${index}`} cx={x(point.tMs)} cy={y(point.value)} r={2} fill={THRESHOLD_COLOR} />
      : []
  ));
  const voidedDots = (points: readonly GraphPoint[], color: string, keyPrefix: string) => points.flatMap((point, index) => (
    point.kind === 'voided' && point.value !== null
      ? <circle key={`${keyPrefix}-void-${index}`} cx={x(point.tMs)} cy={clampedY(point.value)} r={1.8} fill={color} opacity={0.3} />
      : []
  ));
  return (
    <svg className="history-mini-chart" viewBox={`0 0 ${MINI_WIDTH} ${MINI_HEIGHT}`} role="img" aria-label={`Row ${series.rowNumber} mini chart`}>
      <rect x={MINI_PAD.left} y={MINI_PAD.top} width={MINI_WIDTH - MINI_PAD.left - MINI_PAD.right} height={MINI_HEIGHT - MINI_PAD.top - MINI_PAD.bottom} fill="#f7f8fa" stroke="#dce2e8" />
      {thresholds.tempMax !== null && <line x1={MINI_PAD.left} x2={MINI_WIDTH - MINI_PAD.right} y1={y(thresholds.tempMax)} y2={y(thresholds.tempMax)} stroke={TEMP_COLOR} strokeWidth={1.2} strokeDasharray="2 3" strokeLinecap="round" opacity={0.75} />}
      {thresholds.productMax !== null && <line x1={MINI_PAD.left} x2={MINI_WIDTH - MINI_PAD.right} y1={y(thresholds.productMax)} y2={y(thresholds.productMax)} stroke={PRODUCT_COLOR} strokeWidth={1.2} strokeDasharray="2 3" strokeLinecap="round" opacity={0.75} />}
      {tempRuns.map((run, index) => line(run, TEMP_COLOR, `mini-temp-${index}`))}
      {productRuns.map((run, index) => line(run, PRODUCT_COLOR, `mini-product-${index}`))}
      {excursionDots(series.temp.points, thresholds.tempMax, 'temp')}
      {excursionDots(series.product.points, thresholds.productMax, 'product')}
      {voidedDots(series.temp.points, TEMP_COLOR, 'temp')}
      {voidedDots(series.product.points, PRODUCT_COLOR, 'product')}
      <text x={2} y={MINI_PAD.top + 3} fontSize={9} fill="#536178">{bounds.max.toFixed(0)}°</text>
      <text x={2} y={MINI_HEIGHT - MINI_PAD.bottom + 3} fontSize={9} fill="#536178">{bounds.min.toFixed(0)}°</text>
    </svg>
  );
}

/**
 * Ranked detail chart for one row: both series solid and thin, upper
 * limits dotted in their field colour with red shading above, solid
 * baseline dots for empty, faded dots for voided, dotted links across
 * missed gaps, and a click/drag cursor snapped to the nearest record.
 */
function HistoryDetailChart({ series, thresholds, range }: {
  series: RowSeries;
  thresholds: RowThresholds;
  range: { fromMs: number; toMs: number };
}) {
  const bounds = expandedBounds(series, thresholds);
  const tempRuns = React.useMemo(() => splitCountedRuns(series.temp.points), [series]);
  const productRuns = React.useMemo(() => splitCountedRuns(series.product.points), [series]);
  const [cursorMs, setCursorMs] = React.useState<number | null>(null);
  const tempByTime = React.useMemo(() => new Map(series.temp.points.map(point => [point.tMs, point])), [series]);
  const productByTime = React.useMemo(() => new Map(series.product.points.map(point => [point.tMs, point])), [series]);
  const recordTimes = React.useMemo(() => {
    const times = new Set<number>();
    for (const point of series.temp.points) times.add(point.tMs);
    for (const point of series.product.points) times.add(point.tMs);
    return [...times].sort((a, b) => a - b);
  }, [series]);
  if (!bounds) return <p>No readings for row {series.rowNumber} in this range.</p>;
  const x = (tMs: number) => toChartXY({ tMs, hourSlotMs: tMs, value: 0, kind: 'value' }, range, bounds).x;
  const y = (value: number) => toChartXY({ tMs: range.fromMs, hourSlotMs: range.fromMs, value, kind: 'value' }, range, bounds).y;
  const clampedY = (value: number) => Math.min(Math.max(y(value), PAD.top), CHART_HEIGHT - PAD.bottom);
  const baselineY = CHART_HEIGHT - PAD.bottom - 7;
  const cursorTemp = cursorMs !== null ? tempByTime.get(cursorMs) : undefined;
  const cursorProduct = cursorMs !== null ? productByTime.get(cursorMs) : undefined;
  const cursorLabel = cursorMs !== null ? formatLocalDateTime(cursorMs) : '';
  const cursorLabelX = cursorMs !== null
    ? Math.min(Math.max(x(cursorMs), PAD.left + 46), CHART_WIDTH - PAD.right - 46)
    : 0;

  const onChartPointer = (event: React.PointerEvent<SVGSVGElement>) => {
    if (event.type === 'pointermove' && event.buttons !== 1) return;
    const rect = event.currentTarget.getBoundingClientRect();
    if (!rect.width || recordTimes.length === 0) return;
    const svgX = (event.clientX - rect.left) * (CHART_WIDTH / rect.width);
    const plotWidth = CHART_WIDTH - PAD.left - PAD.right;
    const clampedX = Math.min(Math.max(svgX, PAD.left), PAD.left + plotWidth);
    const targetMs = range.fromMs + ((clampedX - PAD.left) / plotWidth) * (range.toMs - range.fromMs);
    let low = 0;
    let high = recordTimes.length - 1;
    while (low < high) {
      const mid = Math.floor((low + high) / 2);
      if (recordTimes[mid] < targetMs) low = mid + 1; else high = mid;
    }
    const after = recordTimes[low];
    const before = recordTimes[Math.max(0, low - 1)];
    setCursorMs(Math.abs(after - targetMs) < Math.abs(targetMs - before) ? after : before);
  };

  const renderField = (fieldSeries: FieldSeries, runs: GraphPoint[][], threshold: number | null, color: string, keyPrefix: string, label: string) => (
    <g key={keyPrefix}>
      {threshold !== null && runs.flatMap(run => aboveThresholdAreas(run, threshold, range, bounds)).map((points, index) => (
        <polygon key={`${keyPrefix}-above-${index}`} points={points} fill={THRESHOLD_COLOR} opacity={0.28} stroke="none" />
      ))}
      {runs.map((run, index) => run.length === 1
        ? <circle key={`${keyPrefix}-single-${index}`} cx={x(run[0].tMs)} cy={y(run[0].value as number)} r={3.5} fill={color}><title>{`${label} single reading surrounded by empty/missed`}</title></circle>
        : <polyline key={`${keyPrefix}-run-${index}`} fill="none" stroke={color} strokeWidth={1.3} strokeLinejoin="round" points={pointsAttribute(run, range, bounds)} />)}
      {runs.slice(1).map((run, index) => {
        const previous = runs[index][runs[index].length - 1];
        const next = run[0];
        const hasMissingBetween = fieldSeries.points.some(point => point.tMs > previous.tMs && point.tMs < next.tMs && point.kind === 'missing');
        if (!hasMissingBetween) return null;
        return (
          <g key={`${keyPrefix}-missed-${index}`}>
            <title>{`${label} missed — no recording between ${formatLocalDateTime(previous.tMs)} and ${formatLocalDateTime(next.tMs)}`}</title>
            <line x1={x(previous.tMs)} y1={y(previous.value as number)} x2={x(next.tMs)} y2={y(next.value as number)} stroke="#98a2b3" strokeWidth={1.4} strokeDasharray="2 4" strokeLinecap="round" />
            <line x1={x(previous.tMs)} y1={y(previous.value as number)} x2={x(next.tMs)} y2={y(next.value as number)} stroke="transparent" strokeWidth={12} />
          </g>
        );
      })}
    </g>
  );

  const markers = (fieldSeries: FieldSeries, color: string, label: string, keyPrefix: string) => fieldSeries.points.flatMap((point, index) => {
    if (point.kind === 'voided' && point.value !== null) {
      const cy = clampedY(point.value);
      const offScale = cy !== y(point.value);
      return <circle key={`${keyPrefix}-void-${index}`} cx={x(point.tMs)} cy={cy} r={3.5} fill={color} opacity={0.3}><title>{`${label} voided reading ${point.value.toFixed(1)} °C excluded${offScale ? ' (off scale)' : ''}`}</title></circle>;
    }
    if (point.kind === 'empty') {
      return <circle key={`${keyPrefix}-empty-${index}`} cx={x(point.tMs)} cy={baselineY} r={3.5} fill={color}><title>{`${label} empty`}</title></circle>;
    }
    return [];
  });

  return (
    <div>
      <svg
        className="history-chart"
        viewBox={`0 0 ${CHART_WIDTH} ${CHART_HEIGHT}`}
        role="img"
        aria-label={`History graph for row ${series.rowNumber} from ${localDayLabel(range.fromMs)} to ${localDayLabel(range.toMs)}. Click or drag to snap a cursor to the nearest record.`}
        style={{ cursor: 'crosshair', touchAction: 'none', userSelect: 'none', WebkitUserSelect: 'none' }}
        onPointerDown={onChartPointer}
        onPointerMove={onChartPointer}
      >
        <rect x={PAD.left} y={PAD.top} width={CHART_WIDTH - PAD.left - PAD.right} height={CHART_HEIGHT - PAD.top - PAD.bottom} fill="#f7f8fa" stroke="#dce2e8" />
        {renderField(series.temp, tempRuns, thresholds.tempMax, TEMP_COLOR, 'temp', 'Unit temp')}
        {renderField(series.product, productRuns, thresholds.productMax, PRODUCT_COLOR, 'product', 'Product temp')}
        {([
          { threshold: thresholds.tempMax, color: TEMP_COLOR, label: 'unit limit' },
          { threshold: thresholds.productMax, color: PRODUCT_COLOR, label: 'product limit' },
        ]).filter((line): line is { threshold: number; color: string; label: string } => line.threshold !== null).map(line => (
          <g key={line.label}>
            <line x1={PAD.left} x2={CHART_WIDTH - PAD.right} y1={y(line.threshold)} y2={y(line.threshold)} stroke={line.color} strokeWidth={1.4} strokeDasharray="2 4" strokeLinecap="round" />
            <text x={CHART_WIDTH - PAD.right - 2} y={y(line.threshold) - 4} fontSize={10} fill={line.color} textAnchor="end">{`${line.label} ${line.threshold} °C`}</text>
          </g>
        ))}
        {markers(series.temp, TEMP_COLOR, 'Unit temp', 'temp')}
        {markers(series.product, PRODUCT_COLOR, 'Product temp', 'product')}
        {cursorMs !== null && (
          <g pointerEvents="none">
            <line x1={x(cursorMs)} x2={x(cursorMs)} y1={PAD.top} y2={CHART_HEIGHT - PAD.bottom} stroke="#344054" strokeWidth={1.2} strokeDasharray="5 3" />
            <text x={cursorLabelX} y={PAD.top - 4} fontSize={11} fontWeight={600} fill="#1d2939" textAnchor="middle">{cursorLabel}</text>
            {([{ point: cursorTemp, color: TEMP_COLOR, name: 'Unit' }, { point: cursorProduct, color: PRODUCT_COLOR, name: 'Product' }]).map(({ point, color, name }, index) => {
              if (!point || (point.value === null && point.kind !== 'empty')) return null;
              const cy = point.kind === 'empty' ? baselineY : clampedY(point.value as number);
              const cx = x(cursorMs);
              const labelOnRight = cx < PAD.left + 140;
              return (
                <g key={index}>
                  <circle cx={cx} cy={cy} r={4.5} fill={color} stroke="#fff" strokeWidth={1.5} opacity={point.kind === 'voided' ? 0.35 : 1} />
                  <text
                    x={labelOnRight ? cx + 9 : cx - 9}
                    y={cy}
                    fontSize={11}
                    fontWeight={600}
                    fill={color}
                    textAnchor={labelOnRight ? 'start' : 'end'}
                    dominantBaseline="middle"
                    stroke="#fff"
                    strokeWidth={3}
                    paintOrder="stroke"
                  >{`${name}: ${describePoint(point)}`}</text>
                </g>
              );
            })}
          </g>
        )}
        <text x={4} y={PAD.top + 4} fontSize={11} fill="#536178">{bounds.max.toFixed(1)} °C</text>
        <text x={4} y={CHART_HEIGHT - PAD.bottom + 4} fontSize={11} fill="#536178">{bounds.min.toFixed(1)} °C</text>
        <text x={PAD.left} y={CHART_HEIGHT - 8} fontSize={11} fill="#536178">{localDayLabel(range.fromMs)}</text>
        <text x={CHART_WIDTH - PAD.right} y={CHART_HEIGHT - 8} fontSize={11} fill="#536178" textAnchor="end">{localDayLabel(range.toMs - 1)}</text>
      </svg>
      {cursorMs !== null && (
        <p className="history-cursor-readout" role="status">
          {`${cursorLabel} · Unit: ${describePoint(cursorTemp)} · Product: ${describePoint(cursorProduct)}`}
        </p>
      )}
    </div>
  );
}

export function HistoryGraph({ privateKeyPem, managerIdentityId, sharedSessions }: {
  privateKeyPem: string;
  managerIdentityId?: string;
  /** Dashboard-owned shared dataset (incl. layouts); falls back to a private store when rendered standalone. */
  sharedSessions?: SharedSessions;
}) {
  const ownShared = useSharedSessions(privateKeyPem, managerIdentityId);
  const shared = sharedSessions ?? ownShared;
  const [mode, setMode] = React.useState<GraphMode>('hourly');
  const [fromDate, setFromDate] = React.useState(() => presetDates(7).from);
  const [toDate, setToDate] = React.useState(() => presetDates(7).to);
  const [rangeError, setRangeError] = React.useState('');
  const [activePreset, setActivePreset] = React.useState<number | null>(7);
  const [appliedRange, setAppliedRange] = React.useState(() => {
    const preset = presetDates(7);
    const requested = localDateRangeToMs(preset.from, preset.to);
    return requested
      ? clampHistoryRange(requested.fromMs, requested.toMs, Date.now())
      : { fromMs: historyRetentionStartMs(Date.now()), toMs: Date.now(), clamped: false };
  });
  const [pickedRow, setPickedRow] = React.useState<number | null>(null);

  // Upper limits resolve through the layout version effective at each
  // point's hour (#168 sections in the shared store), so historical
  // limits apply to historical readings. Points before the first
  // layout version fall back to the earliest version's type (matching
  // the print-grid fallback in #177) so they still score excursions
  // against the drawn limit lines instead of always reading zero.
  const thresholdMaxFor = React.useCallback((rowNumber: number, field: ReadingField, hourSlotMs: number): number | null => {
    const type = unitTypeForRow(shared.layouts, rowNumber, new Date(hourSlotMs).toISOString(), { fallbackToEarliest: true });
    return type?.limits[field].max ?? null;
  }, [shared.layouts]);

  // Local range filtering over the shared full-window dataset: presets
  // and date changes never re-fetch or re-decrypt.
  const rangedSessions = React.useMemo<GraphSession[]>(() => (
    (shared.loaded ?? [])
      .filter(item => {
        const ms = Date.parse(item.record.hourSlot);
        return ms >= appliedRange.fromMs && ms < appliedRange.toMs;
      })
      .map(item => ({
        hourSlot: item.record.hourSlot,
        payload: item.payload,
        voids: voidKeySet(item.record.voids ?? []),
      }))
  ), [shared.loaded, appliedRange]);

  const allSeries = React.useMemo<RowSeries[]>(() => (
    rangedSessions.length > 0
      ? Array.from({ length: 50 }, (_, index) => buildRowSeries(rangedSessions, index + 1, mode, appliedRange))
      : []
  ), [rangedSessions, mode, appliedRange]);

  const ranked = React.useMemo(() => rankRowSeries(allSeries, thresholdMaxFor), [allSeries, thresholdMaxFor]);
  const topSix = ranked.slice(0, 6);
  const rowLabel = React.useCallback((rowNumber: number): string => {
    const sectionName = appliedRange
      ? resolveRowSection(shared.layouts, new Date(appliedRange.toMs - 1).toISOString(), rowNumber)?.sectionName ?? null
      : null;
    return sectionName ? `Row ${rowNumber} · ${sectionName}` : `Row ${rowNumber}`;
  }, [appliedRange, shared.layouts]);
  const thresholdsForRow = React.useCallback((rowNumber: number): RowThresholds => {
    const atMs = appliedRange ? appliedRange.toMs - 1 : Date.now();
    return {
      tempMax: thresholdMaxFor(rowNumber, 'temp', atMs),
      productMax: thresholdMaxFor(rowNumber, 'product', atMs),
    };
  }, [appliedRange, thresholdMaxFor]);
  const selectedRow = pickedRow ?? topSix[0]?.rowNumber ?? 1;
  const selectedSeries = allSeries.find(series => series.rowNumber === selectedRow) ?? null;
  const crossedCount = ranked.filter(rank => rank.crossed).length;
  const hasSwingRanked = ranked.some(rank => rank.worstMargin === null && rank.span !== null);

  function applyRange(from: string, to: string): boolean {
    const requested = localDateRangeToMs(from, to);
    if (!requested) {
      setRangeError('Choose a valid date range with the from date on or before the to date.');
      return false;
    }
    const range = clampHistoryRange(requested.fromMs, requested.toMs, Date.now());
    setRangeError('');
    setAppliedRange(range);
    return range.fromMs < range.toMs;
  }

  function applyPreset(days: number) {
    const preset = presetDates(days);
    setFromDate(preset.from);
    setToDate(preset.to);
    setActivePreset(days);
    if (applyRange(preset.from, preset.to) && !shared.loaded) void shared.ensureLoaded();
  }

  async function loadGraph(override?: { from: string; to: string }) {
    if (!applyRange(override?.from ?? fromDate, override?.to ?? toDate)) return;
    await shared.refresh();
  }

  return (
    <section className="history-graph" aria-labelledby="history-graph-title">
      <h3 id="history-graph-title">History graph</h3>
      <p>Rows are ranked by attention needed across the chosen range: any row that crossed an upper limit outranks every row that never crossed, and rows without a configured limit rank by their biggest min-to-max swing. The full retained history is loaded encrypted once and decrypted in this browser, shared with the Sessions tab; presets and dates filter it locally.</p>
      <div className="history-controls">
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
          <input id="history-from" type="date" value={fromDate} max={toDate} onChange={(event) => { setFromDate(event.target.value); setActivePreset(null); }} />
        </label>
        <label htmlFor="history-to">
          To
          <input id="history-to" type="date" value={toDate} min={fromDate} onChange={(event) => { setToDate(event.target.value); setActivePreset(null); }} />
        </label>
      </div>
      <div className="history-presets" aria-label="Date range presets">
        {([[1, '1 day'], [7, '7 days'], [14, '14 days'], [30, '30 days'], [90, '90 days']] as Array<[number, string]>).map(([days, label]) => (
          <button
            key={days}
            type="button"
            disabled={shared.loading}
            aria-pressed={activePreset === days}
            className={activePreset === days ? 'history-preset-active' : ''}
            onClick={() => applyPreset(days)}
          >
            {label}
          </button>
        ))}
      </div>
      <div className="history-load-row">
        <button type="button" disabled={shared.loading} onClick={() => void loadGraph()}>
          {shared.loading ? 'Loading…' : shared.loaded ? 'Refresh' : 'Load graph'}
        </button>
        {shared.progress && <span role="status">Decrypting sessions… {shared.progress.done} of {shared.progress.total}</span>}
      </div>
      {rangeError && <p role="status">{rangeError}</p>}
      {shared.status && <p role="status">{shared.status}</p>}
      {appliedRange.clamped && <p>{`Range limited to the retained ${HISTORY_RETENTION_DAYS} days.`}</p>}
      {shared.loaded && rangedSessions.length === 0 && <p>No sessions in this range.</p>}
      {rangedSessions.length > 0 && selectedSeries && (
        <>
          <p>
            {`${crossedCount} of 50 rows crossed an upper limit in this range (${mode} view, ${localDayLabel(appliedRange.fromMs)} to ${localDayLabel(appliedRange.toMs - 1)}).`}
            {' '}
            {fieldSummary('Unit', selectedSeries.temp, mode)}
            {' · '}
            {fieldSummary('Product', selectedSeries.product, mode)}
          </p>
          {hasSwingRanked && (
            <p>Rows without a configured upper limit are ranked by their biggest min-to-max swing in this range.</p>
          )}
          <div className="history-ranked-top" role="group" aria-label="Top ranked rows">
            {topSix.map((rank, index) => {
              const series = allSeries.find(item => item.rowNumber === rank.rowNumber);
              if (!series) return null;
              const isSelected = rank.rowNumber === selectedRow;
              return (
                <button
                  key={rank.rowNumber}
                  type="button"
                  className={`history-mini-card${isSelected ? ' history-mini-card-selected' : ''}`}
                  aria-pressed={isSelected}
                  aria-label={`Rank ${index + 1}: ${rowLabel(rank.rowNumber)}, ${rank.excursions} points above limit, ${marginLabel(rank)}. Show detail.`}
                  onClick={() => setPickedRow(rank.rowNumber)}
                >
                  <span className="history-mini-title">
                    {`#${index + 1} ${rowLabel(rank.rowNumber)}`}
                    <span className="history-ranked-meta">{` · ${rank.excursions} over · ${marginLabel(rank)}`}</span>
                  </span>
                  <HistoryMiniChart series={series} thresholds={thresholdsForRow(rank.rowNumber)} range={appliedRange} />
                </button>
              );
            })}
          </div>
          <HistoryDetailChart
            key={`${selectedRow}-${mode}`}
            series={selectedSeries}
            thresholds={thresholdsForRow(selectedRow)}
            range={appliedRange}
          />
          <h4>Full ranking</h4>
          <ol className="history-ranked-list">
            {ranked.map((rank, index) => (
              <li key={rank.rowNumber} className={rank.rowNumber === selectedRow ? 'history-ranked-row-selected' : ''}>
                <button
                  type="button"
                  className="history-ranked-row"
                  aria-pressed={rank.rowNumber === selectedRow}
                  onClick={() => setPickedRow(rank.rowNumber)}
                >
                  <span>{`#${index + 1}`}</span>
                  <span>{rowLabel(rank.rowNumber)}</span>
                  <span>{rank.crossed ? `${rank.excursions} over` : 'never crossed'}</span>
                  <span>{marginLabel(rank)}</span>
                </button>
              </li>
            ))}
          </ol>
          <p className="history-legend">
            <span><span className="history-swatch" style={{ background: TEMP_COLOR }} /> Unit temp</span>{' '}
            <span><span className="history-swatch" style={{ background: PRODUCT_COLOR }} /> Product temp</span>{' '}
            Dotted lines in matching colours are upper limits; red shading is above the limit. Solid dots on the baseline are empty. Faded dots are voided and excluded. Dotted grey links across gaps are missed (hover). Click or drag the chart to snap a cursor to the nearest record.
          </p>
        </>
      )}
    </section>
  );
}
