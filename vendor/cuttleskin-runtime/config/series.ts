import type { SeriesPoint, SeriesValue, XyPoint, XyValue } from './graphic-config';

/** Time as milliseconds since 1970: from a finite number or an ISO 8601 text; else `undefined`. */
export function parseTime(value: unknown): number | undefined {
  if (typeof value === 'number') return Number.isFinite(value) ? value : undefined;
  if (typeof value !== 'string' || !value.trim()) return undefined;
  const time = Date.parse(value);
  return Number.isNaN(time) ? undefined : time;
}

function isRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Normalizes external series data: either a list of points `{ t, v }` or an object
 * `{ from?, to?, points }`. Times are ISO 8601 texts or milliseconds since 1970; `v` is a number
 * or `null` (a gap).
 *
 * - Points are sorted by time; for duplicate times the last value wins.
 * - Points without a valid time or with a value that is neither a number nor `null` are skipped.
 * - `from`/`to` that are invalid, or do not form a range with `from` before `to`, are ignored.
 *
 * Returns `null` if the input is neither a list nor an object with a `points` list.
 */
export function normalizeSeries(input: unknown): SeriesValue | null {
  let entries: readonly unknown[];
  let range: Readonly<Record<string, unknown>> | undefined;
  if (Array.isArray(input)) {
    entries = input;
  } else if (isRecord(input) && Array.isArray(input.points)) {
    entries = input.points as readonly unknown[];
    range = input;
  } else {
    return null;
  }

  const byTime = new Map<number, number | null>();
  for (const entry of entries) {
    if (!isRecord(entry)) continue;
    const t = parseTime(entry.t);
    const v = entry.v;
    if (t === undefined) continue;
    if (v !== null && !(typeof v === 'number' && Number.isFinite(v))) continue;
    byTime.set(t, v);
  }
  const points: SeriesPoint[] = [...byTime].map(([t, v]) => ({ t, v })).sort((a, b) => a.t - b.t);

  const from = parseTime(range?.from);
  const to = parseTime(range?.to);
  if (from !== undefined && to !== undefined && from >= to) return { points };
  return {
    ...(from === undefined ? {} : { from }),
    ...(to === undefined ? {} : { to }),
    points,
  };
}

/** Finite number, also from a numeric text; else `undefined`. */
function parseX(value: unknown): number | undefined {
  if (typeof value === 'number') return Number.isFinite(value) ? value : undefined;
  if (typeof value !== 'string' || !value.trim()) return undefined;
  const number = Number(value);
  return Number.isFinite(number) ? number : undefined;
}

/**
 * Normalizes external x/y data: either a list of points `{ x, v }` or an object `{ points }`.
 * `x` is a number (also as text), `v` a number or `null` (a gap).
 *
 * - Points are sorted by x; for duplicate x the last value wins.
 * - Points without a valid x or with a value that is neither a number nor `null` are skipped.
 *
 * Returns `null` if the input is neither a list nor an object with a `points` list.
 */
export function normalizeXy(input: unknown): XyValue | null {
  let entries: readonly unknown[];
  if (Array.isArray(input)) entries = input;
  else if (isRecord(input) && Array.isArray(input.points)) {
    entries = input.points as readonly unknown[];
  } else return null;

  const byX = new Map<number, number | null>();
  for (const entry of entries) {
    if (!isRecord(entry)) continue;
    const x = parseX(entry.x);
    const v = entry.v;
    if (x === undefined) continue;
    if (v !== null && !(typeof v === 'number' && Number.isFinite(v))) continue;
    byX.set(x, v);
  }
  const points: XyPoint[] = [...byX].map(([x, v]) => ({ x, v })).sort((a, b) => a.x - b.x);
  return { points };
}
