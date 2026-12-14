/** Ticks and range of a value axis. */
export interface ValueScale {
  readonly min: number;
  readonly max: number;
  /** Values of the major ticks, ascending. */
  readonly major: readonly number[];
  /** Values of the minor ticks between the major ticks, ascending. */
  readonly minor: readonly number[];
  /** Decimal places of the labels. */
  readonly decimals: number;
}

/** Ends that are not fixed come from the data; both are `undefined` without data. */
export interface ValueScaleInput {
  readonly dataMin: number | undefined;
  readonly dataMax: number | undefined;
  readonly minimum?: number | undefined;
  readonly maximum?: number | undefined;
  readonly maxTicks: number;
}

const MANTISSAS = [1, 2, 5] as const;
/** Minor ticks per major interval for each mantissa of the major step. */
const MINOR_DIVISIONS: Readonly<Record<(typeof MANTISSAS)[number], number>> = { 1: 5, 2: 4, 5: 5 };

function roundTo(value: number, decimals: number): number {
  return Number(value.toFixed(Math.min(Math.max(decimals, 0), 20)));
}

/** Decimal places needed to write multiples of `step` exactly. */
function decimalsOf(step: number): number {
  return Math.max(0, -Math.floor(Math.log10(step) + 1e-9));
}

/** Multiples of `step` within [min, max], rounded to the step's precision. */
function multiples(min: number, max: number, step: number, decimals: number): number[] {
  const result: number[] = [];
  const epsilon = step * 1e-6;
  for (let k = Math.ceil((min - epsilon) / step); k * step <= max + epsilon; k++) {
    result.push(roundTo(k * step, decimals + 1));
  }
  return result;
}

/** Range to show: fixed ends win, the others come from the data or a sensible fallback. */
function initialRange(input: ValueScaleInput): [number, number] {
  let lo = input.minimum ?? input.dataMin;
  let hi = input.maximum ?? input.dataMax;
  if (lo === undefined && hi === undefined) return [0, 1];
  lo ??= Math.min(0, hi ?? 0);
  hi ??= lo + 1;
  if (hi > lo) return [lo, hi];
  // Constant data: widen the free ends around the value
  const span = Math.abs(lo) > 0 ? Math.abs(lo) * 0.1 : 1;
  return [input.minimum ?? lo - span, input.maximum ?? hi + span];
}

/**
 * Nice value axis: the smallest step of 1, 2 or 5 × 10ⁿ with at most `maxTicks` major ticks.
 * Free ends are rounded outwards to the step, fixed ends stay as configured.
 */
export function valueScale(input: ValueScaleInput): ValueScale {
  const [lo, hi] = initialRange(input);
  const maxTicks = Math.max(2, input.maxTicks);
  let exponent = Math.floor(Math.log10((hi - lo) / maxTicks));

  for (;;) {
    for (const mantissa of MANTISSAS) {
      const step = mantissa * 10 ** exponent;
      const decimals = decimalsOf(step);
      const min = input.minimum ?? roundTo(Math.floor(lo / step + 1e-9) * step, decimals + 1);
      const max = input.maximum ?? roundTo(Math.ceil(hi / step - 1e-9) * step, decimals + 1);
      const major = multiples(min, max, step, decimals);
      if (major.length > maxTicks) continue;
      const minorStep = step / MINOR_DIVISIONS[mantissa];
      const minor = multiples(min, max, minorStep, decimalsOf(minorStep)).filter(
        (value) => !major.some((tick) => Math.abs(tick - value) < minorStep / 2),
      );
      return { min, max, major, minor, decimals };
    }
    exponent++;
  }
}

/** Position of `value` between the ends of the scale, 0 at `min` and 1 at `max`, clamped. */
export function valueFraction(scale: Pick<ValueScale, 'min' | 'max'>, value: number): number {
  const fraction = (value - scale.min) / (scale.max - scale.min);
  return Math.min(Math.max(fraction, 0), 1);
}

/** Label of a major tick in the language of the page. */
export function formatTickValue(value: number, decimals: number): string {
  return new Intl.NumberFormat(undefined, {
    minimumFractionDigits: decimals,
    maximumFractionDigits: decimals,
  }).format(value);
}
