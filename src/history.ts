import type { HomeAssistant } from './hass';

/**
 * Time series from Home Assistant's recorder for a `series` variable of the graphic.
 *
 * - Raw history (`states`): `history/stream` while the window ends now (history first, then every
 *   new state), `history/history_during_period` once for a window in the past.
 * - Statistics (`statistics`): `recorder/statistics_during_period`; there is no stream, so a
 *   window ending now is fetched again every few minutes.
 * - `auto` takes the raw history up to one day and statistics above, falling back to the raw
 *   history for entities without statistics (no `state_class`).
 */

export const HISTORY_SOURCES = ['auto', 'states', 'statistics'] as const;
export type HistorySource = (typeof HISTORY_SOURCES)[number];

export const STATISTIC_TYPES = ['mean', 'min', 'max', 'sum', 'change'] as const;
export type StatisticType = (typeof STATISTIC_TYPES)[number];

export const STATISTIC_PERIODS = ['5minute', 'hour', 'day', 'week', 'month'] as const;
export type StatisticPeriod = (typeof STATISTIC_PERIODS)[number];

/** `history` of a variable source, as written in the YAML. */
export interface HistoryConfig {
  /** Length of the time range, e.g. `24h`; it ends now (or `offset` before now). */
  readonly window: string;
  /** Moves the range into the past, e.g. `1d` for yesterday; then nothing is updated. */
  readonly offset?: string;
  readonly source?: HistorySource;
  /** Value of the statistics; default `mean`. */
  readonly statistic?: StatisticType;
  /** Interval of the statistics; default `hour` up to 7 days, `day` above. */
  readonly period?: StatisticPeriod;
}

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const UNITS: Readonly<Record<string, number>> = { s: 1000, m: MINUTE, h: HOUR, d: DAY, w: 7 * DAY };

/** Up to this window `auto` takes the raw history. */
const AUTO_STATES_LIMIT = DAY;
/** Up to this window statistics default to hourly values. */
const HOURLY_LIMIT = 7 * DAY;
/** A window of statistics ending now is fetched again after this time. */
const STATISTICS_REFRESH = 5 * MINUTE;

/** Duration such as `30m`, `24h`, `7d` or `2w` in milliseconds; `undefined` if not valid. */
export function parseDuration(text: string): number | undefined {
  const match = /^(\d+(?:\.\d+)?)\s*([smhdw])$/.exec(text.trim());
  if (!match) return undefined;
  const ms = Number(match[1]) * (UNITS[match[2] as string] ?? 0);
  return ms > 0 ? ms : undefined;
}

/** Source and interval actually used for a history configuration. */
export function historyPlan(history: HistoryConfig): {
  readonly window: number;
  readonly offset: number;
  readonly source: 'states' | 'statistics';
  readonly period: StatisticPeriod;
  readonly statistic: StatisticType;
} {
  const window = parseDuration(history.window) ?? DAY;
  const offset = history.offset === undefined ? 0 : (parseDuration(history.offset) ?? 0);
  const source =
    history.source === 'states' || history.source === 'statistics'
      ? history.source
      : window <= AUTO_STATES_LIMIT
        ? 'states'
        : 'statistics';
  return {
    window,
    offset,
    source,
    period: history.period ?? (window <= HOURLY_LIMIT ? 'hour' : 'day'),
    statistic: history.statistic ?? 'mean',
  };
}

/** Value of a series variable: time range and points (`t` in ms since 1970). */
export interface HistorySeries {
  readonly from: number;
  readonly to: number;
  readonly points: readonly { readonly t: number; readonly v: number | null }[];
}

/** One recorded state in the compressed format of the history API. */
interface CompressedState {
  /** State */
  readonly s?: unknown;
  /** Attributes; only without `no_attributes`. */
  readonly a?: Readonly<Record<string, unknown>>;
  /** Last updated, seconds since 1970 */
  readonly lu?: number;
  /** Last changed, only if different from `lu` */
  readonly lc?: number;
}

type HistoryResult = Readonly<Record<string, readonly CompressedState[] | undefined>>;
type StatisticsResult = Readonly<
  Record<string, readonly Readonly<Record<string, unknown>>[] | undefined>
>;

export interface HistoryFeedOptions {
  readonly entity: string;
  readonly history: HistoryConfig;
  /** Read this attribute instead of the state. */
  readonly attribute?: string;
  /** Number of a recorded state or attribute value; `null` is a gap in the line. */
  readonly value: (raw: unknown) => number | null;
  /** Number of a statistics value (only `formula` applies). */
  readonly statisticValue: (value: number) => number | null;
  readonly onSeries: (series: HistorySeries) => void;
  readonly onError: (error: unknown) => void;
  /** Current time; replaceable in tests. */
  readonly now?: () => number;
}

/** Loads and follows the history of one entity for one variable. */
export class HistoryFeed {
  readonly #options: HistoryFeedOptions;
  readonly #now: () => number;
  #points: { t: number; v: number | null }[] = [];
  #stopped = false;
  #unsubscribe: (() => Promise<void>) | undefined;
  #timer: ReturnType<typeof setInterval> | undefined;
  #refreshTimer: ReturnType<typeof setInterval> | undefined;

  constructor(options: HistoryFeedOptions) {
    this.#options = options;
    this.#now = options.now ?? Date.now;
  }

  /** Starts loading; errors are reported through `onError`. */
  start(hass: HomeAssistant): void {
    void this.#start(hass).catch((error: unknown) => {
      if (!this.#stopped) this.#options.onError(error);
    });
  }

  /** Ends subscriptions and timers. */
  stop(): void {
    this.#stopped = true;
    clearInterval(this.#timer);
    clearInterval(this.#refreshTimer);
    const unsubscribe = this.#unsubscribe;
    this.#unsubscribe = undefined;
    // The connection may already be closed; nothing left to end then
    void unsubscribe?.().catch(() => undefined);
  }

  async #start(hass: HomeAssistant): Promise<void> {
    const plan = historyPlan(this.#options.history);
    const live = plan.offset === 0;
    if (plan.source === 'statistics') {
      const found = await this.#loadStatistics(hass, plan);
      if (this.#stopped) return;
      if (found || this.#options.history.source === 'statistics') {
        if (live) {
          this.#refreshTimer = setInterval(() => {
            void this.#loadStatistics(hass, plan).catch((error: unknown) => {
              if (!this.#stopped) this.#options.onError(error);
            });
          }, STATISTICS_REFRESH);
          this.#slide(plan.window);
        }
        return;
      }
      // `auto` for an entity without statistics: the raw history, as far as it is kept
    }
    if (live) await this.#stream(hass, plan.window);
    else await this.#loadStates(hass, plan.window, plan.offset);
  }

  /** Time range of a window ending `offset` before now. */
  #range(window: number, offset: number): { from: number; to: number } {
    const to = this.#now() - offset;
    return { from: to - window, to };
  }

  #requestFields(): Record<string, unknown> {
    // Attributes are needed for every state if one is read; otherwise the smallest answer
    const attribute = this.#options.attribute !== undefined;
    return {
      entity_ids: [this.#options.entity],
      minimal_response: !attribute,
      no_attributes: !attribute,
      significant_changes_only: !attribute,
    };
  }

  #pointsOf(states: readonly CompressedState[] | undefined): { t: number; v: number | null }[] {
    const points: { t: number; v: number | null }[] = [];
    let attributes: Readonly<Record<string, unknown>> | undefined;
    for (const state of states ?? []) {
      const time = state.lu ?? state.lc;
      if (typeof time !== 'number') continue;
      // Without changes the attributes of a state may be left out; the last ones still apply
      attributes = state.a ?? attributes;
      const attribute = this.#options.attribute;
      const raw = attribute === undefined ? state.s : attributes?.[attribute];
      points.push({ t: Math.round(time * 1000), v: this.#options.value(raw) });
    }
    return points;
  }

  async #loadStates(hass: HomeAssistant, window: number, offset: number): Promise<void> {
    const callWS = hass.callWS;
    if (!callWS) throw new Error('Home Assistant WebSocket API not available');
    const { from, to } = this.#range(window, offset);
    const result = await callWS<HistoryResult>({
      type: 'history/history_during_period',
      start_time: new Date(from).toISOString(),
      end_time: new Date(to).toISOString(),
      ...this.#requestFields(),
    });
    if (this.#stopped) return;
    this.#points = this.#pointsOf(result[this.#options.entity]);
    this.#emit(from, to, true);
  }

  async #stream(hass: HomeAssistant, window: number): Promise<void> {
    const connection = hass.connection;
    if (!connection) throw new Error('Home Assistant WebSocket connection not available');
    const { from } = this.#range(window, 0);
    const unsubscribe = await connection.subscribeMessage(
      (message) => {
        if (this.#stopped) return;
        const { states } = message as { states?: HistoryResult };
        const added = this.#pointsOf(states?.[this.#options.entity]);
        if (added.length === 0 && this.#points.length > 0) return;
        this.#points = [...this.#points, ...added].sort((a, b) => a.t - b.t);
        const range = this.#range(window, 0);
        this.#emit(range.from, range.to, true);
      },
      {
        type: 'history/stream',
        start_time: new Date(from).toISOString(),
        ...this.#requestFields(),
      },
    );
    if (this.#stopped) {
      void unsubscribe().catch(() => undefined);
      return;
    }
    this.#unsubscribe = unsubscribe;
    this.#slide(window, true);
  }

  /** Moves a window ending now along with the time, also when no new value arrives. */
  #slide(window: number, hold = false): void {
    const interval = Math.min(MINUTE, Math.max(5000, window / 300));
    this.#timer = setInterval(() => {
      const { from, to } = this.#range(window, 0);
      this.#emit(from, to, hold);
    }, interval);
  }

  async #loadStatistics(
    hass: HomeAssistant,
    plan: ReturnType<typeof historyPlan>,
  ): Promise<boolean> {
    const callWS = hass.callWS;
    if (!callWS) throw new Error('Home Assistant WebSocket API not available');
    const { from, to } = this.#range(plan.window, plan.offset);
    const result = await callWS<StatisticsResult>({
      type: 'recorder/statistics_during_period',
      start_time: new Date(from).toISOString(),
      end_time: new Date(to).toISOString(),
      statistic_ids: [this.#options.entity],
      period: plan.period,
      types: [plan.statistic],
    });
    if (this.#stopped) return false;
    const rows = result[this.#options.entity] ?? [];
    this.#points = rows.flatMap((row) => {
      const start = row.start;
      if (typeof start !== 'number') return [];
      const value = row[plan.statistic];
      return [
        {
          t: start,
          v:
            typeof value === 'number' && Number.isFinite(value)
              ? this.#options.statisticValue(value)
              : null,
        },
      ];
    });
    this.#emit(from, to, false);
    return rows.length > 0;
  }

  /**
   * Passes the points of `from` to `to` on. Older points are dropped; the last one before `from`
   * moves to `from`, so the line starts at the left edge with the value valid there. With `hold`
   * the last value is held until `to` (a state stays valid until it changes).
   */
  #emit(from: number, to: number, hold: boolean): void {
    const points = this.#points;
    let first = 0;
    while (first + 1 < points.length && (points[first + 1]?.t ?? Infinity) <= from) first++;
    const kept = points.slice(first);
    const head = kept[0];
    if (head && head.t < from) kept[0] = { t: from, v: head.v };
    this.#points = kept;

    const last = kept[kept.length - 1];
    const series =
      hold && last && last.v !== null && last.t < to ? [...kept, { t: to, v: last.v }] : kept;
    this.#options.onSeries({ from, to, points: series });
  }
}
