import React from 'react';
import {
  PROTOTYPE_HOUR_MS,
  PROTOTYPE_PRESET_DAYS,
  PROTOTYPE_RECOMMENDATION,
  PROTOTYPE_SEED,
  PROTOTYPE_VARIANTS,
  bucketSeries,
  downsamplePoints,
  getSyntheticDataset,
  heatmapBucketHours,
  isCountedValue,
  overviewBucketHours,
  rankDoors,
  overviewBuckets,
  seriesBounds,
  sliceDataset,
  splitCountedRuns,
  summarizeDoor,
  temperatureColor,
  type PrototypeDoorSlice,
  type PrototypeField,
  type PrototypePoint,
  type PrototypeRangeSlice,
  type PrototypeVariantId,
} from './synthetic-data';

// FAKE-DATA PROTOTYPE PAGE (issue #147). Everything on this page renders
// the deterministic synthetic dataset from synthetic-data.ts. It makes no
// network calls, decrypts nothing, and imports no production readings
// code; /prototypes is reachable only by typing the URL.

const TEMP_COLOR = '#0f766e';
const PRODUCT_COLOR = '#b45309';
const THRESHOLD_COLOR = '#b42318';
const DETAIL_WIDTH = 720;
const DETAIL_HEIGHT = 260;
const DETAIL_PAD = { left: 52, right: 16, top: 14, bottom: 34 };
const MINI_WIDTH = 220;
const MINI_HEIGHT = 92;
const MINI_PAD = { left: 30, right: 8, top: 8, bottom: 18 };
const OVERVIEW_WIDTH = 720;
const OVERVIEW_HEIGHT = 220;
const OVERVIEW_PAD = { left: 52, right: 16, top: 14, bottom: 34 };

function formatDay(ms: number): string {
  return new Date(ms).toISOString().slice(0, 10);
}

function formatPointTime(ms: number): string {
  return `${formatDay(ms)} ${new Date(ms).toISOString().slice(11, 16)} UTC`;
}

function doorColor(rowNumber: number): string {
  return `hsl(${(rowNumber * 137) % 360}, 62%, 42%)`;
}

function fieldLabel(field: PrototypeField): string {
  return field === 'temp' ? 'Unit temp' : 'Product temp';
}

function thresholdFor(doorSlice: PrototypeDoorSlice, field: PrototypeField): number {
  return field === 'temp' ? doorSlice.door.thresholdTemp : doorSlice.door.thresholdProduct;
}

type Scale = { min: number; max: number };

function paddedBounds(bounds: Scale | null, extraValues: number[] = []): Scale | null {
  if (!bounds) return null;
  let { min, max } = bounds;
  for (const value of extraValues) {
    if (value < min) min = value;
    if (value > max) max = value;
  }
  const pad = Math.max(1, (max - min) * 0.08);
  return { min: min - pad, max: max + pad };
}

function xFor(tMs: number, fromMs: number, toMs: number, width: number, pad: { left: number; right: number }): number {
  const span = Math.max(1, toMs - fromMs);
  return pad.left + ((tMs - fromMs) / span) * (width - pad.left - pad.right);
}

function yFor(value: number, bounds: Scale, height: number, pad: { top: number; bottom: number }): number {
  const plotHeight = height - pad.top - pad.bottom;
  const span = bounds.max - bounds.min;
  const t = span > 0 ? (value - bounds.min) / span : 0.5;
  return pad.top + (1 - t) * plotHeight;
}

function polylinePoints(runs: PrototypePoint[][], fromMs: number, toMs: number, bounds: Scale, width: number, pad: { left: number; right: number; top: number; bottom: number }, height: number): string[] {
  return runs.map(run => run.map(point => {
    const x = xFor(point.tMs, fromMs, toMs, width, pad);
    const y = yFor(point.value as number, bounds, height, pad);
    return `${x.toFixed(1)},${y.toFixed(1)}`;
  }).join(' '));
}

/** Paired unit/product detail chart for one door (shared by variants). */
function DetailChart({ doorSlice, slice }: { doorSlice: PrototypeDoorSlice; slice: PrototypeRangeSlice }) {
  const bounds = React.useMemo(() => paddedBounds(
    seriesBounds(doorSlice.temp, doorSlice.product),
    [doorSlice.door.thresholdTemp, doorSlice.door.thresholdProduct],
  ), [doorSlice]);
  const tempRuns = React.useMemo(
    () => splitCountedRuns(downsamplePoints(doorSlice.temp, 360)),
    [doorSlice],
  );
  const productRuns = React.useMemo(
    () => splitCountedRuns(downsamplePoints(doorSlice.product, 360)),
    [doorSlice],
  );
  const summary = React.useMemo(() => summarizeDoor(doorSlice), [doorSlice]);
  if (!bounds) return <p>No numeric readings for {doorSlice.door.label} in this range.</p>;

  const markers = (points: PrototypePoint[], color: string, label: string, keyPrefix: string) => points.flatMap((point, index) => {
    if (point.kind === 'voided' && point.value !== null) {
      return <circle key={`${keyPrefix}-void-${index}`} cx={xFor(point.tMs, slice.fromMs, slice.toMs, DETAIL_WIDTH, DETAIL_PAD)} cy={yFor(point.value, bounds, DETAIL_HEIGHT, DETAIL_PAD)} r={3} fill={color} opacity={0.35}><title>{`${label} voided reading excluded`}</title></circle>;
    }
    if (point.kind === 'empty') {
      return <circle key={`${keyPrefix}-empty-${index}`} cx={xFor(point.tMs, slice.fromMs, slice.toMs, DETAIL_WIDTH, DETAIL_PAD)} cy={DETAIL_HEIGHT - DETAIL_PAD.bottom + 6} r={3.5} fill="none" stroke={color} strokeWidth={1.5}><title>{`${label} empty (no product)`}</title></circle>;
    }
    return [];
  });

  const excursionDots = (points: PrototypePoint[], threshold: number, keyPrefix: string) => points.flatMap((point, index) => (
    isCountedValue(point) && (point.value as number) > threshold
      ? <circle key={`${keyPrefix}-exc-${index}`} cx={xFor(point.tMs, slice.fromMs, slice.toMs, DETAIL_WIDTH, DETAIL_PAD)} cy={yFor(point.value as number, bounds, DETAIL_HEIGHT, DETAIL_PAD)} r={4} fill="none" stroke={THRESHOLD_COLOR} strokeWidth={2}><title>{`Above placeholder threshold ${threshold} °C`}</title></circle>
      : []
  ));

  return (
    <div>
      <svg className="proto-chart" viewBox={`0 0 ${DETAIL_WIDTH} ${DETAIL_HEIGHT}`} role="img" aria-label={`Paired unit and product temperatures for ${doorSlice.door.label}, ${doorSlice.door.housingLabel}, ${formatDay(slice.fromMs)} to ${formatDay(slice.toMs - 1)}`}>
        <rect x={DETAIL_PAD.left} y={DETAIL_PAD.top} width={DETAIL_WIDTH - DETAIL_PAD.left - DETAIL_PAD.right} height={DETAIL_HEIGHT - DETAIL_PAD.top - DETAIL_PAD.bottom} fill="#f7f8fa" stroke="#dce2e8" />
        {[doorSlice.door.thresholdTemp, doorSlice.door.thresholdProduct].map((threshold, index) => (
          <g key={index}>
            <line x1={DETAIL_PAD.left} x2={DETAIL_WIDTH - DETAIL_PAD.right} y1={yFor(threshold, bounds, DETAIL_HEIGHT, DETAIL_PAD)} y2={yFor(threshold, bounds, DETAIL_HEIGHT, DETAIL_PAD)} stroke={THRESHOLD_COLOR} strokeWidth={1.5} strokeDasharray="6 4" />
            <text x={DETAIL_WIDTH - DETAIL_PAD.right - 2} y={yFor(threshold, bounds, DETAIL_HEIGHT, DETAIL_PAD) - 4} fontSize={10} fill={THRESHOLD_COLOR} textAnchor="end">{`placeholder limit ${threshold} °C`}</text>
          </g>
        ))}
        {tempRuns.map((run, index) => run.length === 1
          ? <circle key={`temp-single-${index}`} cx={xFor(run[0].tMs, slice.fromMs, slice.toMs, DETAIL_WIDTH, DETAIL_PAD)} cy={yFor(run[0].value as number, bounds, DETAIL_HEIGHT, DETAIL_PAD)} r={2.5} fill={TEMP_COLOR} />
          : <polyline key={`temp-run-${index}`} fill="none" stroke={TEMP_COLOR} strokeWidth={1.2} strokeLinejoin="round" points={polylinePoints([run], slice.fromMs, slice.toMs, bounds, DETAIL_WIDTH, DETAIL_PAD, DETAIL_HEIGHT)[0]} />)}
        {productRuns.map((run, index) => run.length === 1
          ? <circle key={`product-single-${index}`} cx={xFor(run[0].tMs, slice.fromMs, slice.toMs, DETAIL_WIDTH, DETAIL_PAD)} cy={yFor(run[0].value as number, bounds, DETAIL_HEIGHT, DETAIL_PAD)} r={2.5} fill={PRODUCT_COLOR} />
          : <polyline key={`product-run-${index}`} fill="none" stroke={PRODUCT_COLOR} strokeWidth={1.2} strokeDasharray="5 3" strokeLinejoin="round" points={polylinePoints([run], slice.fromMs, slice.toMs, bounds, DETAIL_WIDTH, DETAIL_PAD, DETAIL_HEIGHT)[0]} />)}
        {markers(doorSlice.temp, TEMP_COLOR, 'Unit temp', 'temp')}
        {markers(doorSlice.product, PRODUCT_COLOR, 'Product temp', 'product')}
        {excursionDots(doorSlice.temp, doorSlice.door.thresholdTemp, 'temp')}
        {excursionDots(doorSlice.product, doorSlice.door.thresholdProduct, 'product')}
        <text x={4} y={DETAIL_PAD.top + 4} fontSize={11} fill="#536178">{`${bounds.max.toFixed(1)} °C`}</text>
        <text x={4} y={DETAIL_HEIGHT - DETAIL_PAD.bottom + 4} fontSize={11} fill="#536178">{`${bounds.min.toFixed(1)} °C`}</text>
        <text x={DETAIL_PAD.left} y={DETAIL_HEIGHT - 8} fontSize={11} fill="#536178">{formatDay(slice.fromMs)}</text>
        <text x={DETAIL_WIDTH - DETAIL_PAD.right} y={DETAIL_HEIGHT - 8} fontSize={11} fill="#536178" textAnchor="end">{formatDay(slice.toMs - 1)}</text>
      </svg>
      <p className="proto-detail-summary">
        {`${doorSlice.door.label} · ${doorSlice.door.housingLabel} · ${doorSlice.door.unitTypeId === 'fake-freezer' ? 'Freezer' : 'Chiller'} · `}
        {`Unit: ${summary.temp.counted} counted, ${summary.temp.excursions} above ${doorSlice.door.thresholdTemp} °C, ${summary.temp.voided} voided, ${summary.temp.empty} empty, ${summary.temp.missing} missed · `}
        {`Product: ${summary.product.counted} counted, ${summary.product.excursions} above ${doorSlice.door.thresholdProduct} °C, ${summary.product.voided} voided, ${summary.product.empty} empty, ${summary.product.missing} missed`}
      </p>
      <p className="proto-legend">
        <span><span className="proto-swatch" style={{ background: TEMP_COLOR }} /> Unit temp</span>{' '}
        <span><span className="proto-swatch" style={{ background: PRODUCT_COLOR }} /> Product temp (dashed)</span>{' '}
        Red dashed = placeholder safe limit. Ringed points exceed it. Faded = voided (excluded). Hollow = empty. Breaks = missed hours.
      </p>
    </div>
  );
}

function VariantNote({ variantId }: { variantId: PrototypeVariantId }) {
  const note = PROTOTYPE_VARIANTS.find(variant => variant.id === variantId);
  if (!note) return null;
  return (
    <div className="proto-note">
      <p><strong>Strengths:</strong> {note.strengths}</p>
      <p><strong>Weaknesses:</strong> {note.weaknesses}</p>
      <p><strong>Implementation cost (vs history-graph.ts exact/hourly logic):</strong> {note.implementationCost}</p>
    </div>
  );
}

function groupedByHousing(doors: PrototypeDoorSlice[], datasetHousings: Array<{ housingId: string; label: string }>) {
  return datasetHousings
    .map(housing => ({ housing, doors: doors.filter(doorSlice => doorSlice.door.housingId === housing.housingId) }))
    .filter(group => group.doors.length > 0);
}

function HeatmapView({
  slice,
  housings,
  field,
  onFieldChange,
  selectedRow,
  onSelectRow,
}: {
  slice: PrototypeRangeSlice;
  housings: Array<{ housingId: string; label: string }>;
  field: PrototypeField;
  onFieldChange: (field: PrototypeField) => void;
  selectedRow: number;
  onSelectRow: (rowNumber: number) => void;
}) {
  const bucketHours = heatmapBucketHours(slice.days);
  const bounds = React.useMemo(() => seriesBounds(...slice.doors.map(doorSlice => doorSlice[field])), [slice, field]);
  const bucketsByDoor = React.useMemo(() => new Map(
    slice.doors.map(doorSlice => [
      doorSlice.door.rowNumber,
      bucketSeries(doorSlice[field], thresholdFor(doorSlice, field), bucketHours),
    ]),
  ), [slice, field, bucketHours]);
  const columnCount = bucketsByDoor.get(slice.doors[0]?.door.rowNumber ?? 1)?.length ?? 0;
  const selected = slice.doors.find(doorSlice => doorSlice.door.rowNumber === selectedRow) ?? slice.doors[0];

  return (
    <div>
      <div className="proto-field-toggle" role="group" aria-label="Heatmap field">
        <span>Colour by:</span>
        {(['temp', 'product'] as PrototypeField[]).map(option => (
          <button key={option} type="button" aria-pressed={field === option} className={field === option ? 'proto-preset-active' : ''} onClick={() => onFieldChange(option)}>
            {fieldLabel(option)}
          </button>
        ))}
        <span className="proto-muted">{`Buckets of ${bucketHours}h · ${columnCount} columns · ${bounds ? `${bounds.min.toFixed(1)} °C (cold) to ${bounds.max.toFixed(1)} °C (hot)` : ''}`}</span>
      </div>
      <div className="proto-heatmap-scroll">
        <div className="proto-heatmap" style={{ '--proto-columns': columnCount } as React.CSSProperties} role="img" aria-label={`Heatmap of ${fieldLabel(field).toLowerCase()} for 50 doors over ${slice.days} days. Red-outlined cells exceed the placeholder threshold.`}>
          {groupedByHousing(slice.doors, housings).map(group => (
            <React.Fragment key={group.housing.housingId}>
              <div className="proto-heatmap-housing">{group.housing.label}</div>
              {group.doors.map(doorSlice => {
                const buckets = bucketsByDoor.get(doorSlice.door.rowNumber) ?? [];
                const threshold = thresholdFor(doorSlice, field);
                return (
                  <div key={doorSlice.door.rowNumber} className={`proto-heatmap-row${doorSlice.door.rowNumber === selectedRow ? ' proto-heatmap-row-selected' : ''}`}>
                    <button type="button" className="proto-heatmap-label" aria-pressed={doorSlice.door.rowNumber === selectedRow} onClick={() => onSelectRow(doorSlice.door.rowNumber)}>
                      {doorSlice.door.label}
                    </button>
                    <div className="proto-heatmap-cells">
                      {buckets.map((bucket, index) => {
                        const title = bucket.kind === 'excursion'
                          ? `${doorSlice.door.label} · ${formatPointTime(bucket.fromMs)} · ${fieldLabel(field)} above ${threshold} °C (${bucket.excursions} excursion${bucket.excursions === 1 ? '' : 's'} in bucket, mean ${bucket.value?.toFixed(1)} °C)`
                          : bucket.kind === 'value'
                            ? `${doorSlice.door.label} · ${formatPointTime(bucket.fromMs)} · mean ${bucket.value?.toFixed(1)} °C`
                            : bucket.kind === 'voided'
                              ? `${doorSlice.door.label} · ${formatPointTime(bucket.fromMs)} · voided (excluded)`
                              : bucket.kind === 'empty'
                                ? `${doorSlice.door.label} · ${formatPointTime(bucket.fromMs)} · empty`
                                : `${doorSlice.door.label} · ${formatPointTime(bucket.fromMs)} · missing`;
                        return (
                          <span
                            key={index}
                            className={`proto-cell proto-cell-${bucket.kind}`}
                            title={title}
                            style={bucket.value !== null && bounds ? { background: temperatureColor(bucket.value, bounds.min, bounds.max) } : undefined}
                          />
                        );
                      })}
                    </div>
                  </div>
                );
              })}
            </React.Fragment>
          ))}
        </div>
      </div>
      <p className="proto-legend">
        Blue (cold) to red (hot) = bucket mean {fieldLabel(field).toLowerCase()}. Red outline = above the placeholder threshold. Hatched pale = voided (excluded). White dashed = empty. Blank grey = missing. Select a door label to drill into its paired detail below.
      </p>
      {selected && <DetailChart doorSlice={selected} slice={slice} />}
    </div>
  );
}

function MiniChart({ doorSlice, slice }: { doorSlice: PrototypeDoorSlice; slice: PrototypeRangeSlice }) {
  const bounds = React.useMemo(() => paddedBounds(
    seriesBounds(doorSlice.temp, doorSlice.product),
    [doorSlice.door.thresholdTemp, doorSlice.door.thresholdProduct],
  ), [doorSlice]);
  const tempRuns = React.useMemo(() => splitCountedRuns(downsamplePoints(doorSlice.temp, 140)), [doorSlice]);
  const productRuns = React.useMemo(() => splitCountedRuns(downsamplePoints(doorSlice.product, 140)), [doorSlice]);
  const summary = React.useMemo(() => summarizeDoor(doorSlice), [doorSlice]);
  if (!bounds) return <p className="proto-muted">No readings</p>;
  const totalExcursions = summary.temp.excursions + summary.product.excursions;
  return (
    <svg className="proto-mini-chart" viewBox={`0 0 ${MINI_WIDTH} ${MINI_HEIGHT}`} role="img" aria-label={`${doorSlice.door.label} paired unit and product chart, ${summary.temp.counted + summary.product.counted} counted readings, ${totalExcursions} above placeholder thresholds`}>
      <rect x={MINI_PAD.left} y={MINI_PAD.top} width={MINI_WIDTH - MINI_PAD.left - MINI_PAD.right} height={MINI_HEIGHT - MINI_PAD.top - MINI_PAD.bottom} fill="#f7f8fa" stroke="#dce2e8" />
      <line x1={MINI_PAD.left} x2={MINI_WIDTH - MINI_PAD.right} y1={yFor(doorSlice.door.thresholdProduct, bounds, MINI_HEIGHT, MINI_PAD)} y2={yFor(doorSlice.door.thresholdProduct, bounds, MINI_HEIGHT, MINI_PAD)} stroke={THRESHOLD_COLOR} strokeWidth={1} strokeDasharray="4 3" />
      <line x1={MINI_PAD.left} x2={MINI_WIDTH - MINI_PAD.right} y1={yFor(doorSlice.door.thresholdTemp, bounds, MINI_HEIGHT, MINI_PAD)} y2={yFor(doorSlice.door.thresholdTemp, bounds, MINI_HEIGHT, MINI_PAD)} stroke={THRESHOLD_COLOR} strokeWidth={1} strokeDasharray="4 3" opacity={0.6} />
      {tempRuns.map((run, index) => run.length === 1
        ? <circle key={`mini-temp-${index}`} cx={xFor(run[0].tMs, slice.fromMs, slice.toMs, MINI_WIDTH, MINI_PAD)} cy={yFor(run[0].value as number, bounds, MINI_HEIGHT, MINI_PAD)} r={1.8} fill={TEMP_COLOR} />
        : <polyline key={`mini-temp-run-${index}`} fill="none" stroke={TEMP_COLOR} strokeWidth={1} strokeLinejoin="round" points={polylinePoints([run], slice.fromMs, slice.toMs, bounds, MINI_WIDTH, MINI_PAD, MINI_HEIGHT)[0]} />)}
      {productRuns.map((run, index) => run.length === 1
        ? <circle key={`mini-product-${index}`} cx={xFor(run[0].tMs, slice.fromMs, slice.toMs, MINI_WIDTH, MINI_PAD)} cy={yFor(run[0].value as number, bounds, MINI_HEIGHT, MINI_PAD)} r={1.8} fill={PRODUCT_COLOR} />
        : <polyline key={`mini-product-run-${index}`} fill="none" stroke={PRODUCT_COLOR} strokeWidth={1} strokeDasharray="4 3" strokeLinejoin="round" points={polylinePoints([run], slice.fromMs, slice.toMs, bounds, MINI_WIDTH, MINI_PAD, MINI_HEIGHT)[0]} />)}
      <text x={2} y={MINI_PAD.top + 3} fontSize={9} fill="#536178">{bounds.max.toFixed(0)}°</text>
      <text x={2} y={MINI_HEIGHT - MINI_PAD.bottom + 3} fontSize={9} fill="#536178">{bounds.min.toFixed(0)}°</text>
    </svg>
  );
}

function SmallMultiplesView({
  slice,
  housings,
  selectedRow,
  onSelectRow,
}: {
  slice: PrototypeRangeSlice;
  housings: Array<{ housingId: string; label: string }>;
  selectedRow: number;
  onSelectRow: (rowNumber: number) => void;
}) {
  const selected = slice.doors.find(doorSlice => doorSlice.door.rowNumber === selectedRow) ?? slice.doors[0];
  return (
    <div>
      <p className="proto-muted">Shared time axis ({formatDay(slice.fromMs)} to {formatDay(slice.toMs - 1)}); each chart keeps its own temperature scale with placeholder threshold lines. Solid teal = unit temp, dashed amber = product temp. Select a chart for full detail.</p>
      {groupedByHousing(slice.doors, housings).map(group => (
        <div key={group.housing.housingId}>
          <h4 className="proto-housing-title">{group.housing.label}</h4>
          <div className="proto-mini-grid">
            {group.doors.map(doorSlice => {
              const summary = summarizeDoor(doorSlice);
              const excursions = summary.temp.excursions + summary.product.excursions;
              return (
                <button
                  key={doorSlice.door.rowNumber}
                  type="button"
                  className={`proto-mini-card${doorSlice.door.rowNumber === selectedRow ? ' proto-mini-card-selected' : ''}`}
                  aria-pressed={doorSlice.door.rowNumber === selectedRow}
                  aria-label={`${doorSlice.door.label}, ${doorSlice.door.housingLabel}, ${excursions} excursions. Show detail.`}
                  onClick={() => onSelectRow(doorSlice.door.rowNumber)}
                >
                  <span className="proto-mini-title">
                    {`${doorSlice.door.label}${excursions > 0 ? ` · ${excursions} above limit` : ''}`}
                  </span>
                  <MiniChart doorSlice={doorSlice} slice={slice} />
                </button>
              );
            })}
          </div>
        </div>
      ))}
      {selected && <DetailChart doorSlice={selected} slice={slice} />}
    </div>
  );
}

function OverviewDetailView({
  slice,
  housings,
  selectedRow,
  onSelectRow,
}: {
  slice: PrototypeRangeSlice;
  housings: Array<{ housingId: string; label: string }>;
  selectedRow: number;
  onSelectRow: (rowNumber: number) => void;
}) {
  const bucketHours = overviewBucketHours(slice.days);
  const buckets = React.useMemo(
    () => overviewBuckets(slice.doors, 'temp', bucketHours),
    [slice, bucketHours],
  );
  const bounds = React.useMemo(() => {
    const present = buckets.flatMap(bucket => [bucket.min, bucket.max].filter((value): value is number => value !== null));
    if (present.length === 0) return null;
    return paddedBounds({ min: Math.min(...present), max: Math.max(...present) }, [-14, 7]);
  }, [buckets]);
  const excursionTotal = React.useMemo(
    () => slice.doors.reduce((sum, doorSlice) => {
      const summary = summarizeDoor(doorSlice);
      return sum + summary.temp.excursions + summary.product.excursions;
    }, 0),
    [slice],
  );
  const selected = slice.doors.find(doorSlice => doorSlice.door.rowNumber === selectedRow) ?? slice.doors[0];

  const bandPoints = bounds && buckets.length > 0 ? [
    ...buckets.map(bucket => bucket.max !== null
      ? `${xFor(bucket.fromMs, slice.fromMs, slice.toMs, OVERVIEW_WIDTH, OVERVIEW_PAD).toFixed(1)},${yFor(bucket.max, bounds, OVERVIEW_HEIGHT, OVERVIEW_PAD).toFixed(1)}`
      : null).filter(Boolean),
    ...[...buckets].reverse().map(bucket => bucket.min !== null
      ? `${xFor(bucket.fromMs, slice.fromMs, slice.toMs, OVERVIEW_WIDTH, OVERVIEW_PAD).toFixed(1)},${yFor(bucket.min, bounds, OVERVIEW_HEIGHT, OVERVIEW_PAD).toFixed(1)}`
      : null).filter(Boolean),
  ].join(' ') : '';
  const meanPoints = bounds ? buckets.flatMap(bucket => bucket.mean !== null
    ? `${xFor(bucket.fromMs, slice.fromMs, slice.toMs, OVERVIEW_WIDTH, OVERVIEW_PAD).toFixed(1)},${yFor(bucket.mean, bounds, OVERVIEW_HEIGHT, OVERVIEW_PAD).toFixed(1)}`
    : []).join(' ') : '';

  return (
    <div>
      <p className="proto-muted">
        {`Fleet overview of unit temp across all 50 doors (${bucketHours}h buckets, ${buckets.length} buckets): shaded band = min to max, line = mean, red ticks = buckets containing an excursion in either field (${excursionTotal} excursions in range). Dashed lines are the two placeholder unit-type limits (−14 °C freezer, 7 °C chiller); mixing types widens the band, which the detail panel below resolves door by door.`}
      </p>
      {bounds ? (
        <svg className="proto-chart" viewBox={`0 0 ${OVERVIEW_WIDTH} ${OVERVIEW_HEIGHT}`} role="img" aria-label={`Fleet overview band for unit temperature over ${slice.days} days with excursion markers`}>
          <rect x={OVERVIEW_PAD.left} y={OVERVIEW_PAD.top} width={OVERVIEW_WIDTH - OVERVIEW_PAD.left - OVERVIEW_PAD.right} height={OVERVIEW_HEIGHT - OVERVIEW_PAD.top - OVERVIEW_PAD.bottom} fill="#f7f8fa" stroke="#dce2e8" />
          <polygon points={bandPoints} fill="#16758a" opacity={0.22} />
          {meanPoints && <polyline fill="none" stroke="#16758a" strokeWidth={1.2} strokeLinejoin="round" points={meanPoints} />}
          {[-14, 7].map(threshold => (
            <line key={threshold} x1={OVERVIEW_PAD.left} x2={OVERVIEW_WIDTH - OVERVIEW_PAD.right} y1={yFor(threshold, bounds, OVERVIEW_HEIGHT, OVERVIEW_PAD)} y2={yFor(threshold, bounds, OVERVIEW_HEIGHT, OVERVIEW_PAD)} stroke={THRESHOLD_COLOR} strokeWidth={1.2} strokeDasharray="6 4" />
          ))}
          {buckets.map((bucket, index) => bucket.excursions > 0 ? (
            <g key={index}>
              <circle cx={xFor(bucket.fromMs, slice.fromMs, slice.toMs, OVERVIEW_WIDTH, OVERVIEW_PAD)} cy={OVERVIEW_PAD.top + 8} r={4} fill={THRESHOLD_COLOR}><title>{`${formatPointTime(bucket.fromMs)} · ${bucket.excursions} unit-temp excursion${bucket.excursions === 1 ? '' : 's'}`}</title></circle>
              <rect x={xFor(bucket.fromMs, slice.fromMs, slice.toMs, OVERVIEW_WIDTH, OVERVIEW_PAD) - 1} y={OVERVIEW_PAD.top} width={2} height={12} fill={THRESHOLD_COLOR} />
            </g>
          ) : null)}
          <text x={4} y={OVERVIEW_PAD.top + 4} fontSize={11} fill="#536178">{`${bounds.max.toFixed(1)} °C`}</text>
          <text x={4} y={OVERVIEW_HEIGHT - OVERVIEW_PAD.bottom + 4} fontSize={11} fill="#536178">{`${bounds.min.toFixed(1)} °C`}</text>
          <text x={OVERVIEW_PAD.left} y={OVERVIEW_HEIGHT - 8} fontSize={11} fill="#536178">{formatDay(slice.fromMs)}</text>
          <text x={OVERVIEW_WIDTH - OVERVIEW_PAD.right} y={OVERVIEW_HEIGHT - 8} fontSize={11} fill="#536178" textAnchor="end">{formatDay(slice.toMs - 1)}</text>
        </svg>
      ) : <p>No counted unit temperatures in this range.</p>}
      <div className="proto-door-picker">
        <label htmlFor="proto-overview-door">
          Detail door
          <select id="proto-overview-door" value={selected?.door.rowNumber ?? 1} onChange={event => onSelectRow(Number(event.target.value))}>
            {groupedByHousing(slice.doors, housings).map(group => (
              <optgroup key={group.housing.housingId} label={group.housing.label}>
                {group.doors.map(doorSlice => (
                  <option key={doorSlice.door.rowNumber} value={doorSlice.door.rowNumber}>{doorSlice.door.label}</option>
                ))}
              </optgroup>
            ))}
          </select>
        </label>
      </div>
      {selected && <DetailChart doorSlice={selected} slice={slice} />}
    </div>
  );
}

function MultiRowLineView({
  slice,
  housings,
  selectedRows,
  onToggleRow,
  onClearRows,
}: {
  slice: PrototypeRangeSlice;
  housings: Array<{ housingId: string; label: string }>;
  selectedRows: ReadonlySet<number>;
  onToggleRow: (rowNumber: number) => void;
  onClearRows: () => void;
}) {
  const selectedDoors = slice.doors.filter(doorSlice => selectedRows.has(doorSlice.door.rowNumber));
  const bounds = React.useMemo(() => {
    if (selectedDoors.length === 0) return null;
    const thresholds = selectedDoors.flatMap(doorSlice => [doorSlice.door.thresholdTemp, doorSlice.door.thresholdProduct]);
    return paddedBounds(seriesBounds(...selectedDoors.flatMap(doorSlice => [doorSlice.temp, doorSlice.product])), thresholds);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [slice, selectedRows]);
  const thresholdLines = React.useMemo(() => {
    const byType = new Map<string, { temp: number; product: number; label: string }>();
    for (const doorSlice of selectedDoors) {
      byType.set(doorSlice.door.unitTypeId, {
        temp: doorSlice.door.thresholdTemp,
        product: doorSlice.door.thresholdProduct,
        label: doorSlice.door.unitTypeId === 'fake-freezer' ? 'Freezer' : 'Chiller',
      });
    }
    return [...byType.values()];
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [slice, selectedRows]);

  return (
    <div>
      <p className="proto-muted">Baseline: today’s single-row line chart extended to multiple rows. Solid = unit temp, dashed (same colour) = product temp for that door. Toggle doors below — notice how readability collapses beyond a few rows, especially across unit types.</p>
      <div className="proto-multi-controls">
        <button type="button" onClick={onClearRows} disabled={selectedDoors.length === 0}>Clear selection</button>
        <span className="proto-muted" role="status">{`${selectedDoors.length} door${selectedDoors.length === 1 ? '' : 's'} selected`}</span>
        {selectedDoors.length > 6 && <span className="proto-warning" role="alert">More than 6 doors: lines overlap heavily — this is the baseline weakness the other variants address.</span>}
      </div>
      {groupedByHousing(slice.doors, housings).map(group => (
        <div key={group.housing.housingId} className="proto-multi-group">
          <span className="proto-multi-group-label">{group.housing.label}:</span>
          {group.doors.map(doorSlice => (
            <button
              key={doorSlice.door.rowNumber}
              type="button"
              className="proto-door-chip"
              aria-pressed={selectedRows.has(doorSlice.door.rowNumber)}
              onClick={() => onToggleRow(doorSlice.door.rowNumber)}
            >
              {doorSlice.door.label}
            </button>
          ))}
        </div>
      ))}
      {selectedDoors.length === 0 ? (
        <p>Select at least one door to draw lines.</p>
      ) : bounds ? (
        <>
          <svg className="proto-chart" viewBox={`0 0 ${DETAIL_WIDTH} ${DETAIL_HEIGHT}`} role="img" aria-label={`Multi-row line chart for ${selectedDoors.map(doorSlice => doorSlice.door.label).join(', ')}`}>
            <rect x={DETAIL_PAD.left} y={DETAIL_PAD.top} width={DETAIL_WIDTH - DETAIL_PAD.left - DETAIL_PAD.right} height={DETAIL_HEIGHT - DETAIL_PAD.top - DETAIL_PAD.bottom} fill="#f7f8fa" stroke="#dce2e8" />
            {thresholdLines.map(line => (
              <g key={line.label}>
                <line x1={DETAIL_PAD.left} x2={DETAIL_WIDTH - DETAIL_PAD.right} y1={yFor(line.temp, bounds, DETAIL_HEIGHT, DETAIL_PAD)} y2={yFor(line.temp, bounds, DETAIL_HEIGHT, DETAIL_PAD)} stroke={THRESHOLD_COLOR} strokeWidth={1.2} strokeDasharray="6 4" opacity={0.8} />
                <text x={DETAIL_WIDTH - DETAIL_PAD.right - 2} y={yFor(line.temp, bounds, DETAIL_HEIGHT, DETAIL_PAD) - 4} fontSize={10} fill={THRESHOLD_COLOR} textAnchor="end">{`${line.label} unit limit ${line.temp} °C`}</text>
              </g>
            ))}
            {selectedDoors.map(doorSlice => {
              const color = doorColor(doorSlice.door.rowNumber);
              const tempRuns = splitCountedRuns(downsamplePoints(doorSlice.temp, 360));
              const productRuns = splitCountedRuns(downsamplePoints(doorSlice.product, 360));
              return (
                <g key={doorSlice.door.rowNumber}>
                  {tempRuns.map((run, index) => run.length === 1
                    ? <circle key={`multi-temp-single-${index}`} cx={xFor(run[0].tMs, slice.fromMs, slice.toMs, DETAIL_WIDTH, DETAIL_PAD)} cy={yFor(run[0].value as number, bounds, DETAIL_HEIGHT, DETAIL_PAD)} r={2.5} fill={color} />
                    : <polyline key={`multi-temp-run-${index}`} fill="none" stroke={color} strokeWidth={1.2} strokeLinejoin="round" points={polylinePoints([run], slice.fromMs, slice.toMs, bounds, DETAIL_WIDTH, DETAIL_PAD, DETAIL_HEIGHT)[0]} />)}
                  {productRuns.map((run, index) => run.length === 1
                    ? <circle key={`multi-product-single-${index}`} cx={xFor(run[0].tMs, slice.fromMs, slice.toMs, DETAIL_WIDTH, DETAIL_PAD)} cy={yFor(run[0].value as number, bounds, DETAIL_HEIGHT, DETAIL_PAD)} r={2.5} fill={color} />
                    : <polyline key={`multi-product-run-${index}`} fill="none" stroke={color} strokeWidth={1} strokeDasharray="5 3" strokeLinejoin="round" points={polylinePoints([run], slice.fromMs, slice.toMs, bounds, DETAIL_WIDTH, DETAIL_PAD, DETAIL_HEIGHT)[0]} />)}
                </g>
              );
            })}
            <text x={4} y={DETAIL_PAD.top + 4} fontSize={11} fill="#536178">{`${bounds.max.toFixed(1)} °C`}</text>
            <text x={4} y={DETAIL_HEIGHT - DETAIL_PAD.bottom + 4} fontSize={11} fill="#536178">{`${bounds.min.toFixed(1)} °C`}</text>
            <text x={DETAIL_PAD.left} y={DETAIL_HEIGHT - 8} fontSize={11} fill="#536178">{formatDay(slice.fromMs)}</text>
            <text x={DETAIL_WIDTH - DETAIL_PAD.right} y={DETAIL_HEIGHT - 8} fontSize={11} fill="#536178" textAnchor="end">{formatDay(slice.toMs - 1)}</text>
          </svg>
          <ul className="proto-multi-legend">
            {selectedDoors.map(doorSlice => {
              const summary = summarizeDoor(doorSlice);
              return (
                <li key={doorSlice.door.rowNumber}>
                  <span className="proto-swatch" style={{ background: doorColor(doorSlice.door.rowNumber) }} />
                  {`${doorSlice.door.label} (${doorSlice.door.housingLabel}) — unit solid, product dashed · unit ${summary.temp.counted} counted / ${summary.temp.excursions} above limit · product ${summary.product.counted} counted / ${summary.product.excursions} above limit`}
                </li>
              );
            })}
          </ul>
        </>
      ) : <p>No numeric readings for the selected doors in this range.</p>}
    </div>
  );
}

/** Compact paired chart for a ranked top-six selector card: solid lines, field-coloured dotted limits, red excursion dots. */
function RankedMiniChart({ doorSlice, slice }: { doorSlice: PrototypeDoorSlice; slice: PrototypeRangeSlice }) {
  const bounds = React.useMemo(() => paddedBounds(
    seriesBounds(doorSlice.temp, doorSlice.product),
    [doorSlice.door.thresholdTemp, doorSlice.door.thresholdProduct],
  ), [doorSlice]);
  const tempRuns = React.useMemo(() => splitCountedRuns(downsamplePoints(doorSlice.temp, 140)), [doorSlice]);
  const productRuns = React.useMemo(() => splitCountedRuns(downsamplePoints(doorSlice.product, 140)), [doorSlice]);
  if (!bounds) return <p className="proto-muted">No readings</p>;
  const x = (tMs: number) => xFor(tMs, slice.fromMs, slice.toMs, MINI_WIDTH, MINI_PAD);
  const y = (value: number) => yFor(value, bounds, MINI_HEIGHT, MINI_PAD);
  const excursionDots = (points: PrototypePoint[], threshold: number, keyPrefix: string) => points.flatMap((point, index) => (
    isCountedValue(point) && (point.value as number) > threshold
      ? <circle key={`${keyPrefix}-exc-${index}`} cx={x(point.tMs)} cy={y(point.value as number)} r={2.2} fill={THRESHOLD_COLOR} />
      : []
  ));
  return (
    <svg className="proto-mini-chart" viewBox={`0 0 ${MINI_WIDTH} ${MINI_HEIGHT}`} role="img" aria-label={`${doorSlice.door.label} ranked mini chart`}>
      <rect x={MINI_PAD.left} y={MINI_PAD.top} width={MINI_WIDTH - MINI_PAD.left - MINI_PAD.right} height={MINI_HEIGHT - MINI_PAD.top - MINI_PAD.bottom} fill="#f7f8fa" stroke="#dce2e8" />
      <line x1={MINI_PAD.left} x2={MINI_WIDTH - MINI_PAD.right} y1={y(doorSlice.door.thresholdTemp)} y2={y(doorSlice.door.thresholdTemp)} stroke={TEMP_COLOR} strokeWidth={1.4} strokeDasharray="2 3" strokeLinecap="round" opacity={0.75} />
      <line x1={MINI_PAD.left} x2={MINI_WIDTH - MINI_PAD.right} y1={y(doorSlice.door.thresholdProduct)} y2={y(doorSlice.door.thresholdProduct)} stroke={PRODUCT_COLOR} strokeWidth={1.4} strokeDasharray="2 3" strokeLinecap="round" opacity={0.75} />
      {tempRuns.map((run, index) => run.length === 1
        ? <circle key={`rmini-temp-${index}`} cx={x(run[0].tMs)} cy={y(run[0].value as number)} r={2.2} fill={TEMP_COLOR} />
        : <polyline key={`rmini-temp-run-${index}`} fill="none" stroke={TEMP_COLOR} strokeWidth={1} strokeLinejoin="round" points={polylinePoints([run], slice.fromMs, slice.toMs, bounds, MINI_WIDTH, MINI_PAD, MINI_HEIGHT)[0]} />)}
      {productRuns.map((run, index) => run.length === 1
        ? <circle key={`rmini-product-${index}`} cx={x(run[0].tMs)} cy={y(run[0].value as number)} r={2.2} fill={PRODUCT_COLOR} />
        : <polyline key={`rmini-product-run-${index}`} fill="none" stroke={PRODUCT_COLOR} strokeWidth={1} strokeLinejoin="round" points={polylinePoints([run], slice.fromMs, slice.toMs, bounds, MINI_WIDTH, MINI_PAD, MINI_HEIGHT)[0]} />)}
      {excursionDots(doorSlice.temp, doorSlice.door.thresholdTemp, 'temp')}
      {excursionDots(doorSlice.product, doorSlice.door.thresholdProduct, 'product')}
      <text x={2} y={MINI_PAD.top + 3} fontSize={9} fill="#536178">{bounds.max.toFixed(0)}°</text>
      <text x={2} y={MINI_HEIGHT - MINI_PAD.bottom + 3} fontSize={9} fill="#536178">{bounds.min.toFixed(0)}°</text>
    </svg>
  );
}

function describeCursorPoint(point: PrototypePoint | undefined): string {
  if (!point) return 'no record';
  if (point.kind === 'value' && point.value !== null) return `${point.value.toFixed(1)} °C`;
  if (point.kind === 'voided') return `${point.value?.toFixed(1)} °C (voided)`;
  if (point.kind === 'empty') return 'empty';
  return 'missed';
}

function marginLabel(worstMargin: number | null): string {
  if (worstMargin === null) return 'no counted readings';
  return worstMargin > 0 ? `worst +${worstMargin.toFixed(1)}° over` : `closest ${worstMargin.toFixed(1)}° under`;
}

/**
 * Ranked overview: doors sorted by attention needed (crossing tier
 * first, then closest approach), top six across the top as clickable
 * mini-chart selectors, restyled detail below, full ranked list for
 * long-horizon investigation. Re-ranks with the preset range.
 */
function RankedOverviewView({
  slice,
  selectedRow,
  onSelectRow,
}: {
  slice: PrototypeRangeSlice;
  selectedRow: number;
  onSelectRow: (rowNumber: number) => void;
}) {
  const ranked = React.useMemo(() => rankDoors(slice.doors), [slice]);
  const topSix = ranked.slice(0, 6);
  // Default to rank #1 until the user picks a door here (shared selectedRow
  // may point at a door chosen in another variant).
  const [pickedRow, setPickedRow] = React.useState<number | null>(null);
  const pickRow = (rowNumber: number) => { setPickedRow(rowNumber); onSelectRow(rowNumber); };
  const effectiveRow = pickedRow ?? (topSix.some(rank => rank.doorSlice.door.rowNumber === selectedRow) ? selectedRow : topSix[0]?.doorSlice.door.rowNumber);
  const selected = ranked.find(rank => rank.doorSlice.door.rowNumber === effectiveRow)?.doorSlice
    ?? topSix[0]?.doorSlice
    ?? slice.doors[0];
  const crossedCount = ranked.filter(rank => rank.crossed).length;
  return (
    <div>
      <p className="proto-muted">
        {`Doors ranked by attention needed over ${slice.days} day${slice.days === 1 ? '' : 's'} (${formatDay(slice.fromMs)} to ${formatDay(slice.toMs - 1)}): any door that crossed a threshold outranks every door that never crossed, however close it ran; within a tier, excursions then worst margin decide. ${crossedCount} of 50 doors crossed in this range. Change the range preset to re-rank for long-horizon investigation. Solid teal = unit, solid amber = product; dotted lines in matching colours = limits.`}
      </p>
      <div className="proto-ranked-top" role="group" aria-label="Top ranked doors">
        {topSix.map((rank, index) => {
          const doorSlice = rank.doorSlice;
          const isSelected = doorSlice.door.rowNumber === selected?.door.rowNumber;
          return (
            <button
              key={doorSlice.door.rowNumber}
              type="button"
              className={`proto-mini-card${isSelected ? ' proto-mini-card-selected' : ''}`}
              aria-pressed={isSelected}
              aria-label={`Rank ${index + 1}: ${doorSlice.door.label}, ${rank.excursions} points above limit, ${marginLabel(rank.worstMargin)}. Show detail.`}
              onClick={() => pickRow(doorSlice.door.rowNumber)}
            >
              <span className="proto-mini-title">
                {`#${index + 1} ${doorSlice.door.label}`}
                <span className="proto-ranked-meta">{` · ${rank.excursions} over · ${marginLabel(rank.worstMargin)}`}</span>
              </span>
              <RankedMiniChart doorSlice={doorSlice} slice={slice} />
              <span className="proto-muted">{`${doorSlice.door.housingLabel} · ${doorSlice.door.unitTypeId === 'fake-freezer' ? 'Freezer' : 'Chiller'}`}</span>
            </button>
          );
        })}
      </div>
      {selected && <RankedDetailChart doorSlice={selected} slice={slice} />}
      <h3>Full ranking ({slice.days} days)</h3>
      <ol className="proto-ranked-list">
        {ranked.map((rank, index) => (
          <li key={rank.doorSlice.door.rowNumber} className={rank.doorSlice.door.rowNumber === selected?.door.rowNumber ? 'proto-ranked-row-selected' : ''}>
            <button
              type="button"
              className="proto-ranked-row"
              aria-pressed={rank.doorSlice.door.rowNumber === selected?.door.rowNumber}
              onClick={() => pickRow(rank.doorSlice.door.rowNumber)}
            >
              <span>{`#${index + 1}`}</span>
              <span>{rank.doorSlice.door.label}</span>
              <span className="proto-muted">{rank.doorSlice.door.housingLabel}</span>
              <span>{rank.crossed ? `${rank.excursions} over` : 'never crossed'}</span>
              <span>{marginLabel(rank.worstMargin)}</span>
            </button>
          </li>
        ))}
      </ol>
    </div>
  );
}

/** Chart-space polygons for the portions of a series above its threshold (red shading). */
function aboveThresholdAreas(
  points: PrototypePoint[],
  threshold: number,
  slice: PrototypeRangeSlice,
  bounds: { min: number; max: number },
): string[] {
  const polygons: string[] = [];
  let current: Array<{ tMs: number; value: number }> = [];
  const flush = () => {
    if (current.length === 0) return;
    const closing = [...current].reverse().map(point => ({ tMs: point.tMs, value: threshold }));
    polygons.push([...current, ...closing]
      .map(point => `${xFor(point.tMs, slice.fromMs, slice.toMs, DETAIL_WIDTH, DETAIL_PAD).toFixed(1)},${yFor(point.value, bounds, DETAIL_HEIGHT, DETAIL_PAD).toFixed(1)}`)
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

/**
 * Ranked-variant detail chart: both series solid, thresholds dotted in
 * their field colour, red shading above the threshold, solid bottom
 * dots for empty, faded dots for voided, dotted links across missed gaps.
 */
function RankedDetailChart({ doorSlice, slice }: { doorSlice: PrototypeDoorSlice; slice: PrototypeRangeSlice }) {
  const bounds = React.useMemo(() => paddedBounds(
    seriesBounds(doorSlice.temp, doorSlice.product),
    [doorSlice.door.thresholdTemp, doorSlice.door.thresholdProduct],
  ), [doorSlice]);
  const tempRuns = React.useMemo(() => splitCountedRuns(downsamplePoints(doorSlice.temp, 360)), [doorSlice]);
  const productRuns = React.useMemo(() => splitCountedRuns(downsamplePoints(doorSlice.product, 360)), [doorSlice]);
  const summary = React.useMemo(() => summarizeDoor(doorSlice), [doorSlice]);
  const [cursorMs, setCursorMs] = React.useState<number | null>(null);
  const tempByTime = React.useMemo(() => new Map(doorSlice.temp.map(point => [point.tMs, point])), [doorSlice]);
  const productByTime = React.useMemo(() => new Map(doorSlice.product.map(point => [point.tMs, point])), [doorSlice]);
  const recordTimes = React.useMemo(() => {
    const times = new Set<number>();
    for (const point of doorSlice.temp) times.add(point.tMs);
    for (const point of doorSlice.product) times.add(point.tMs);
    return [...times].sort((a, b) => a - b);
  }, [doorSlice]);
  if (!bounds) return <p>No numeric readings for {doorSlice.door.label} in this range.</p>;
  const x = (tMs: number) => xFor(tMs, slice.fromMs, slice.toMs, DETAIL_WIDTH, DETAIL_PAD);
  const y = (value: number) => yFor(value, bounds, DETAIL_HEIGHT, DETAIL_PAD);
  const baselineY = DETAIL_HEIGHT - DETAIL_PAD.bottom - 7;
  const cursorTemp = cursorMs !== null ? tempByTime.get(cursorMs) : undefined;
  const cursorProduct = cursorMs !== null ? productByTime.get(cursorMs) : undefined;
  const cursorLabel = cursorMs !== null ? `${formatDay(cursorMs)} ${new Date(cursorMs).toISOString().slice(11, 16)}` : '';
  const cursorLabelX = cursorMs !== null
    ? Math.min(Math.max(x(cursorMs), DETAIL_PAD.left + 46), DETAIL_WIDTH - DETAIL_PAD.right - 46)
    : 0;

  const onChartPointer = (event: React.PointerEvent<SVGSVGElement>) => {
    if (event.type === 'pointermove' && event.buttons !== 1) return;
    const rect = event.currentTarget.getBoundingClientRect();
    if (!rect.width || recordTimes.length === 0) return;
    const svgX = (event.clientX - rect.left) * (DETAIL_WIDTH / rect.width);
    const plotWidth = DETAIL_WIDTH - DETAIL_PAD.left - DETAIL_PAD.right;
    const clampedX = Math.min(Math.max(svgX, DETAIL_PAD.left), DETAIL_PAD.left + plotWidth);
    const targetMs = slice.fromMs + ((clampedX - DETAIL_PAD.left) / plotWidth) * (slice.toMs - slice.fromMs);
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

  const renderField = (runs: PrototypePoint[][], threshold: number, color: string, fieldKey: string, label: string) => (
    <g key={fieldKey}>
      {runs.flatMap(run => aboveThresholdAreas(run, threshold, slice, bounds)).map((points, index) => (
        <polygon key={`${fieldKey}-above-${index}`} points={points} fill={THRESHOLD_COLOR} opacity={0.28} stroke="none" />
      ))}
      {runs.map((run, index) => run.length === 1
        ? <circle key={`${fieldKey}-single-${index}`} cx={x(run[0].tMs)} cy={y(run[0].value as number)} r={3.5} fill={color}><title>{`${label} single reading surrounded by empty/missed`}</title></circle>
        : <polyline key={`${fieldKey}-run-${index}`} fill="none" stroke={color} strokeWidth={1.3} strokeLinejoin="round" points={polylinePoints([run], slice.fromMs, slice.toMs, bounds, DETAIL_WIDTH, DETAIL_PAD, DETAIL_HEIGHT)[0]} />)}
      {runs.slice(1).map((run, index) => {
        const previous = runs[index][runs[index].length - 1];
        const next = run[0];
        if (next.tMs - previous.tMs <= 1.5 * PROTOTYPE_HOUR_MS) return null;
        return (
          <g key={`${fieldKey}-missed-${index}`}>
            <title>{`${label} missed — no recording between ${formatPointTime(previous.tMs)} and ${formatPointTime(next.tMs)}`}</title>
            <line x1={x(previous.tMs)} y1={y(previous.value as number)} x2={x(next.tMs)} y2={y(next.value as number)} stroke="#98a2b3" strokeWidth={1.6} strokeDasharray="2 4" strokeLinecap="round" />
            <line x1={x(previous.tMs)} y1={y(previous.value as number)} x2={x(next.tMs)} y2={y(next.value as number)} stroke="transparent" strokeWidth={12} />
          </g>
        );
      })}
    </g>
  );

  const markers = (points: PrototypePoint[], color: string, label: string, keyPrefix: string) => points.flatMap((point, index) => {
    if (point.kind === 'voided' && point.value !== null) {
      return <circle key={`${keyPrefix}-void-${index}`} cx={x(point.tMs)} cy={y(point.value)} r={3.5} fill={color} opacity={0.3}><title>{`${label} voided reading excluded`}</title></circle>;
    }
    if (point.kind === 'empty') {
      return <circle key={`${keyPrefix}-empty-${index}`} cx={x(point.tMs)} cy={baselineY} r={3.5} fill={color}><title>{`${label} empty`}</title></circle>;
    }
    return [];
  });

  return (
    <div>
      <svg className="proto-chart" viewBox={`0 0 ${DETAIL_WIDTH} ${DETAIL_HEIGHT}`} role="img" aria-label={`Ranked detail for ${doorSlice.door.label}: solid unit and product lines, red shading above thresholds, over ${slice.days} days. Click or drag to snap a cursor to the nearest record.`} style={{ cursor: 'crosshair', touchAction: 'none', userSelect: 'none', WebkitUserSelect: 'none' }} onPointerDown={onChartPointer} onPointerMove={onChartPointer}>
        <rect x={DETAIL_PAD.left} y={DETAIL_PAD.top} width={DETAIL_WIDTH - DETAIL_PAD.left - DETAIL_PAD.right} height={DETAIL_HEIGHT - DETAIL_PAD.top - DETAIL_PAD.bottom} fill="#f7f8fa" stroke="#dce2e8" />
        {renderField(tempRuns, doorSlice.door.thresholdTemp, TEMP_COLOR, 'temp', 'Unit temp')}
        {renderField(productRuns, doorSlice.door.thresholdProduct, PRODUCT_COLOR, 'product', 'Product temp')}
        {[
          { threshold: doorSlice.door.thresholdTemp, color: TEMP_COLOR, label: 'unit limit' },
          { threshold: doorSlice.door.thresholdProduct, color: PRODUCT_COLOR, label: 'product limit' },
        ].map(line => (
          <g key={line.label}>
            <line x1={DETAIL_PAD.left} x2={DETAIL_WIDTH - DETAIL_PAD.right} y1={y(line.threshold)} y2={y(line.threshold)} stroke={line.color} strokeWidth={1.8} strokeDasharray="2 4" strokeLinecap="round" />
            <text x={DETAIL_WIDTH - DETAIL_PAD.right - 2} y={y(line.threshold) - 4} fontSize={10} fill={line.color} textAnchor="end">{`${line.label} ${line.threshold} °C`}</text>
          </g>
        ))}
        {markers(doorSlice.temp, TEMP_COLOR, 'Unit temp', 'temp')}
        {markers(doorSlice.product, PRODUCT_COLOR, 'Product temp', 'product')}
        {cursorMs !== null && (
          <g pointerEvents="none">
            <line x1={x(cursorMs)} x2={x(cursorMs)} y1={DETAIL_PAD.top} y2={DETAIL_HEIGHT - DETAIL_PAD.bottom} stroke="#344054" strokeWidth={1.2} strokeDasharray="5 3" />
            <text x={cursorLabelX} y={DETAIL_PAD.top - 4} fontSize={11} fontWeight={600} fill="#1d2939" textAnchor="middle">{cursorLabel}</text>
            {([{ point: cursorTemp, color: TEMP_COLOR, name: 'Unit' }, { point: cursorProduct, color: PRODUCT_COLOR, name: 'Product' }]).map(({ point, color, name }, index) => {
              if (!point || (point.value === null && point.kind !== 'empty')) return null;
              const cy = point.kind === 'empty' ? baselineY : y(point.value as number);
              const cx = x(cursorMs);
              const labelOnRight = cx < DETAIL_PAD.left + 140;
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
                  >{`${name}: ${describeCursorPoint(point)}`}</text>
                </g>
              );
            })}
          </g>
        )}
        <text x={4} y={DETAIL_PAD.top + 4} fontSize={11} fill="#536178">{`${bounds.max.toFixed(1)} °C`}</text>
        <text x={4} y={DETAIL_HEIGHT - DETAIL_PAD.bottom + 4} fontSize={11} fill="#536178">{`${bounds.min.toFixed(1)} °C`}</text>
        <text x={DETAIL_PAD.left} y={DETAIL_HEIGHT - 8} fontSize={11} fill="#536178">{formatDay(slice.fromMs)}</text>
        <text x={DETAIL_WIDTH - DETAIL_PAD.right} y={DETAIL_HEIGHT - 8} fontSize={11} fill="#536178" textAnchor="end">{formatDay(slice.toMs - 1)}</text>
      </svg>
      {cursorMs !== null && (
        <p className="proto-cursor-readout" role="status">
          {`${cursorLabel} UTC · Unit: ${describeCursorPoint(cursorTemp)} · Product: ${describeCursorPoint(cursorProduct)}`}
        </p>
      )}
      <p className="proto-detail-summary">
        {`${doorSlice.door.label} · ${doorSlice.door.housingLabel} · ${doorSlice.door.unitTypeId === 'fake-freezer' ? 'Freezer' : 'Chiller'} · `}
        {`Unit: ${summary.temp.counted} counted, ${summary.temp.excursions} above ${doorSlice.door.thresholdTemp} °C, ${summary.temp.voided} voided, ${summary.temp.empty} empty, ${summary.temp.missing} missed · `}
        {`Product: ${summary.product.counted} counted, ${summary.product.excursions} above ${doorSlice.door.thresholdProduct} °C, ${summary.product.voided} voided, ${summary.product.empty} empty, ${summary.product.missing} missed`}
      </p>
      <p className="proto-legend">
        <span><span className="proto-swatch" style={{ background: TEMP_COLOR }} /> Unit temp (solid)</span>{' '}
        <span><span className="proto-swatch" style={{ background: PRODUCT_COLOR }} /> Product temp (solid)</span>{' '}
        Dotted lines in matching colours = limits; red shading = above the limit. Solid dots on the baseline = empty. Faded dots = voided (excluded). Dotted grey links across gaps = missed (hover). Click or drag the chart to snap a cursor to the nearest record.
      </p>
    </div>
  );
}

export function GraphPrototypes() {
  const dataset = React.useMemo(() => getSyntheticDataset(), []);
  const [variant, setVariant] = React.useState<PrototypeVariantId>('overview-detail');
  const [days, setDays] = React.useState<number>(7);
  const [heatField, setHeatField] = React.useState<PrototypeField>('product');
  const [selectedRow, setSelectedRow] = React.useState(1);
  const [multiRows, setMultiRows] = React.useState<ReadonlySet<number>>(() => new Set([1, 2, 3]));

  const slice = React.useMemo(() => sliceDataset(dataset, days), [dataset, days]);
  const datasetFacts = React.useMemo(() => {
    let counted = 0;
    let voided = 0;
    let empty = 0;
    let missing = 0;
    let excursions = 0;
    for (const doorSlice of dataset.doors) {
      const summary = summarizeDoor(doorSlice);
      counted += summary.temp.counted + summary.product.counted;
      voided += summary.temp.voided + summary.product.voided;
      empty += summary.temp.empty + summary.product.empty;
      missing += summary.temp.missing + summary.product.missing;
      excursions += summary.temp.excursions + summary.product.excursions;
    }
    return { counted, voided, empty, missing, excursions };
  }, [dataset]);

  function toggleMultiRow(rowNumber: number) {
    setMultiRows(previous => {
      const next = new Set(previous);
      if (next.has(rowNumber)) next.delete(rowNumber);
      else next.add(rowNumber);
      return next;
    });
  }

  const activeNote = PROTOTYPE_VARIANTS.find(note => note.id === variant);

  return (
    <div className="proto-page">
      <header className="proto-banner" role="alert">
        <p className="proto-banner-title">FAKE DATA — GRAPH PROTOTYPES (issue #147)</p>
        <p>Deterministic synthetic readings only (seed {PROTOTYPE_SEED}). Not connected to real sessions, not linked from production navigation, and nothing here changes the production HistoryGraph or day graph. Pick a direction for the follow-up implementation issue.</p>
      </header>

      <main className={variant === 'ranked-overview' ? 'proto-main proto-main-wide' : 'proto-main'}>
        <h1>Graph direction prototypes</h1>
        <p className="proto-intro">
          {`One fake dataset drives all five variants: 50 doors across ${dataset.housings.length} housings, 90 days of hourly unit + product pairs (${formatDay(dataset.startMs)} to ${formatDay(dataset.endMs - 1)}), product hotter than unit, daily drift, ${datasetFacts.excursions} counted excursions above placeholder thresholds, plus ${datasetFacts.missing} missed, ${datasetFacts.empty} empty, and ${datasetFacts.voided} voided points (${datasetFacts.counted} counted). Switch variants and 1/7/14/30/90-day presets to compare.`}
        </p>

        <div className="proto-controls">
          <div className="proto-variant-tabs" role="tablist" aria-label="Prototype variant">
            {PROTOTYPE_VARIANTS.map(note => (
              <button
                key={note.id}
                type="button"
                role="tab"
                aria-selected={variant === note.id}
                className={variant === note.id ? 'proto-preset-active' : ''}
                onClick={() => setVariant(note.id)}
              >
                {note.title}
              </button>
            ))}
          </div>
          <div className="proto-presets" role="group" aria-label="Range preset">
            <span>Range:</span>
            {PROTOTYPE_PRESET_DAYS.map(preset => (
              <button
                key={preset}
                type="button"
                aria-pressed={days === preset}
                className={days === preset ? 'proto-preset-active' : ''}
                onClick={() => setDays(preset)}
              >
                {`${preset} day${preset === 1 ? '' : 's'}`}
              </button>
            ))}
          </div>
        </div>

        <section className="proto-panel" aria-label={activeNote?.title ?? 'Prototype'}>
          <h2>{activeNote?.title}</h2>
          {variant === 'heatmap' && (
            <HeatmapView slice={slice} housings={dataset.housings} field={heatField} onFieldChange={setHeatField} selectedRow={selectedRow} onSelectRow={setSelectedRow} />
          )}
          {variant === 'small-multiples' && (
            <SmallMultiplesView slice={slice} housings={dataset.housings} selectedRow={selectedRow} onSelectRow={setSelectedRow} />
          )}
          {variant === 'overview-detail' && (
            <OverviewDetailView slice={slice} housings={dataset.housings} selectedRow={selectedRow} onSelectRow={setSelectedRow} />
          )}
          {variant === 'ranked-overview' && (
            <RankedOverviewView slice={slice} selectedRow={selectedRow} onSelectRow={setSelectedRow} />
          )}
          {variant === 'multi-row-line' && (
            <MultiRowLineView slice={slice} housings={dataset.housings} selectedRows={multiRows} onToggleRow={toggleMultiRow} onClearRows={() => setMultiRows(new Set())} />
          )}
          <VariantNote variantId={variant} />
        </section>

        <section className="proto-panel" aria-label="All variant notes">
          <h2>All five directions compared</h2>
          {PROTOTYPE_VARIANTS.map(note => (
            <div key={note.id} className="proto-note">
              <h3>{note.title}{note.id === PROTOTYPE_RECOMMENDATION.direction ? ' — recommended' : ''}</h3>
              <p><strong>Strengths:</strong> {note.strengths}</p>
              <p><strong>Weaknesses:</strong> {note.weaknesses}</p>
              <p><strong>Implementation cost:</strong> {note.implementationCost}</p>
            </div>
          ))}
        </section>

        <section className="proto-panel proto-recommendation" aria-label="Recommendation">
          <h2>Recommendation (for owner confirmation)</h2>
          <p>{PROTOTYPE_RECOMMENDATION.summary}</p>
          <ul>
            {PROTOTYPE_RECOMMENDATION.rationale.map((item, index) => <li key={index}>{item}</li>)}
          </ul>
          <p className="proto-muted">Recorded on issue #147. Once the owner confirms, the chosen direction is spun out into a separate implementation issue; production graphs stay unchanged until then.</p>
        </section>

        <footer className="proto-footer">
          <p>Prototype boundary: synthetic-data.ts only — no real decrypted sessions, no production graph changes, no navigation link. Thresholds shown are placeholders near the top of each unit type’s range; threshold editing is out of scope.</p>
        </footer>
      </main>
    </div>
  );
}
