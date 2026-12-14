/** Ticks of a time axis, times in milliseconds since 1970. */
export interface TimeScale {
  readonly from: number;
  readonly to: number;
  readonly major: readonly { readonly time: number; readonly label: string }[];
  readonly minor: readonly number[];
}

type Unit = 'second' | 'minute' | 'hour' | 'day' | 'month' | 'year';

interface Step {
  readonly unit: Unit;
  readonly count: number;
}

const SECOND = 1000;
const MINUTE = 60 * SECOND;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

/** Approximate length of one unit, used to estimate tick counts. */
const UNIT_MS: Readonly<Record<Unit, number>> = {
  second: SECOND,
  minute: MINUTE,
  hour: HOUR,
  day: DAY,
  month: 30.44 * DAY,
  year: 365.25 * DAY,
};

/** Nice major steps, smallest first, each with the step of its minor ticks (if any). */
const STEPS: readonly (readonly [major: Step, minor: Step | undefined])[] = [
  [{ unit: 'second', count: 1 }, undefined],
  [
    { unit: 'second', count: 5 },
    { unit: 'second', count: 1 },
  ],
  [
    { unit: 'second', count: 15 },
    { unit: 'second', count: 5 },
  ],
  [
    { unit: 'second', count: 30 },
    { unit: 'second', count: 10 },
  ],
  [
    { unit: 'minute', count: 1 },
    { unit: 'second', count: 15 },
  ],
  [
    { unit: 'minute', count: 5 },
    { unit: 'minute', count: 1 },
  ],
  [
    { unit: 'minute', count: 15 },
    { unit: 'minute', count: 5 },
  ],
  [
    { unit: 'minute', count: 30 },
    { unit: 'minute', count: 10 },
  ],
  [
    { unit: 'hour', count: 1 },
    { unit: 'minute', count: 15 },
  ],
  [
    { unit: 'hour', count: 3 },
    { unit: 'hour', count: 1 },
  ],
  [
    { unit: 'hour', count: 6 },
    { unit: 'hour', count: 1 },
  ],
  [
    { unit: 'hour', count: 12 },
    { unit: 'hour', count: 3 },
  ],
  [
    { unit: 'day', count: 1 },
    { unit: 'hour', count: 6 },
  ],
  [
    { unit: 'day', count: 2 },
    { unit: 'day', count: 1 },
  ],
  [
    { unit: 'day', count: 7 },
    { unit: 'day', count: 1 },
  ],
  [{ unit: 'month', count: 1 }, undefined],
  [
    { unit: 'month', count: 3 },
    { unit: 'month', count: 1 },
  ],
  [
    { unit: 'month', count: 6 },
    { unit: 'month', count: 1 },
  ],
  [
    { unit: 'year', count: 1 },
    { unit: 'month', count: 3 },
  ],
  [
    { unit: 'year', count: 2 },
    { unit: 'year', count: 1 },
  ],
  [
    { unit: 'year', count: 5 },
    { unit: 'year', count: 1 },
  ],
  [
    { unit: 'year', count: 10 },
    { unit: 'year', count: 2 },
  ],
  [
    { unit: 'year', count: 25 },
    { unit: 'year', count: 5 },
  ],
  [
    { unit: 'year', count: 50 },
    { unit: 'year', count: 10 },
  ],
  [
    { unit: 'year', count: 100 },
    { unit: 'year', count: 20 },
  ],
];

const partsFormats = new Map<string, Intl.DateTimeFormat>();

/** Formatter that splits a time into the wall clock fields of `timeZone`. */
function partsFormat(timeZone: string): Intl.DateTimeFormat {
  let format = partsFormats.get(timeZone);
  if (!format) {
    format = new Intl.DateTimeFormat('en-US', {
      timeZone,
      hourCycle: 'h23',
      year: 'numeric',
      month: 'numeric',
      day: 'numeric',
      hour: 'numeric',
      minute: 'numeric',
      second: 'numeric',
    });
    partsFormats.set(timeZone, format);
  }
  return format;
}

/** Wall clock time in `timeZone`, written as if it were UTC (milliseconds since 1970). */
export function toWallClock(time: number, timeZone: string): number {
  const fields: Partial<Record<Intl.DateTimeFormatPartTypes, number>> = {};
  for (const part of partsFormat(timeZone).formatToParts(time)) {
    if (part.type !== 'literal') fields[part.type] = Number(part.value);
  }
  const wholeSeconds = Date.UTC(
    fields.year ?? 1970,
    (fields.month ?? 1) - 1,
    fields.day ?? 1,
    (fields.hour ?? 0) % 24,
    fields.minute ?? 0,
    fields.second ?? 0,
  );
  return wholeSeconds + (((time % SECOND) + SECOND) % SECOND);
}

/** Inverse of `toWallClock`; for wall clock times that occur twice the earlier offset wins. */
export function fromWallClock(wall: number, timeZone: string): number {
  let time = wall - (toWallClock(wall, timeZone) - wall);
  // A second pass corrects guesses that crossed a change of the offset (daylight saving time)
  time = wall - (toWallClock(time, timeZone) - time);
  return time;
}

/** Start of the step containing the wall clock time `wall`. */
function floorWall(wall: number, { unit, count }: Step): number {
  const date = new Date(wall);
  switch (unit) {
    case 'second':
    case 'minute':
    case 'hour': {
      const size = UNIT_MS[unit] * count;
      const day = Math.floor(wall / DAY) * DAY;
      return day + Math.floor((wall - day) / size) * size;
    }
    case 'day': {
      const days = Math.floor(wall / DAY);
      // Weeks start on Monday; 1970-01-01 was a Thursday
      const offset = count === 7 ? 3 : 0;
      return (Math.floor((days + offset) / count) * count - offset) * DAY;
    }
    case 'month': {
      const months = date.getUTCFullYear() * 12 + date.getUTCMonth();
      const start = Math.floor(months / count) * count;
      return Date.UTC(Math.floor(start / 12), start % 12, 1);
    }
    case 'year':
      return Date.UTC(Math.floor(date.getUTCFullYear() / count) * count, 0, 1);
  }
}

/** Wall clock time `wall` moved forward by one step. */
function addWall(wall: number, { unit, count }: Step): number {
  if (unit === 'month' || unit === 'year') {
    const date = new Date(wall);
    const months = unit === 'month' ? count : count * 12;
    return Date.UTC(date.getUTCFullYear(), date.getUTCMonth() + months, 1);
  }
  return wall + UNIT_MS[unit] * count;
}

/** Times of the steps within [from, to]; `undefined` if there would be more than `limit`. */
function stepTimes(
  from: number,
  to: number,
  step: Step,
  timeZone: string,
  limit: number,
): number[] | undefined {
  const result: number[] = [];
  let wall = floorWall(toWallClock(from, timeZone), step);
  for (;;) {
    const time = fromWallClock(wall, timeZone);
    if (time > to) return result;
    if (time >= from) {
      if (result.length === limit) return undefined;
      result.push(time);
    }
    wall = addWall(wall, step);
  }
}

const LABEL_OPTIONS: Readonly<Record<Unit, Intl.DateTimeFormatOptions>> = {
  second: { hour: '2-digit', minute: '2-digit', second: '2-digit' },
  minute: { hour: '2-digit', minute: '2-digit' },
  hour: { hour: '2-digit', minute: '2-digit' },
  day: { day: 'numeric', month: 'short' },
  month: { month: 'short', year: 'numeric' },
  year: { year: 'numeric' },
};

/**
 * Nice time axis between `from` and `to`: the smallest step of the list above with at most
 * `maxTicks` major ticks, aligned to the wall clock of `timeZone` (full hours, midnight, Mondays,
 * first of the month). Labels follow the language of the page.
 */
export function timeScale(from: number, to: number, maxTicks: number, timeZone: string): TimeScale {
  const limit = Math.max(2, maxTicks);
  const span = to - from;
  for (const [major, minor] of STEPS) {
    // Skip steps that clearly give too many ticks before generating them
    if (span / (UNIT_MS[major.unit] * major.count) > limit + 1) continue;
    const times = stepTimes(from, to, major, timeZone, limit);
    if (!times) continue;
    const format = new Intl.DateTimeFormat(undefined, { ...LABEL_OPTIONS[major.unit], timeZone });
    const majorSet = new Set(times);
    const minorTimes = minor
      ? (stepTimes(from, to, minor, timeZone, 10_000) ?? []).filter((time) => !majorSet.has(time))
      : [];
    return {
      from,
      to,
      major: times.map((time) => ({ time, label: format.format(time) })),
      minor: minorTimes,
    };
  }
  return { from, to, major: [], minor: [] };
}
