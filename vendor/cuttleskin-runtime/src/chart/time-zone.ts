import { AUTO_TIME_ZONE } from '@cuttleskin/config';
import { createLogger } from '../util/logger';

const log = createLogger('cuttleskin.chart');

interface TimeZoneState {
  zone: string | undefined;
  readonly listeners: Set<() => void>;
}

/**
 * Shared through `globalThis`, so that it applies to all charts on the page, even if several
 * copies of the runtime are loaded (e.g. a page script and the Home Assistant card).
 */
const KEY = Symbol.for('cuttleskin.timeZone');

function state(): TimeZoneState {
  const store = globalThis as typeof globalThis & { [KEY]?: TimeZoneState | undefined };
  const existing = store[KEY];
  if (existing) return existing;
  const created: TimeZoneState = { zone: undefined, listeners: new Set() };
  store[KEY] = created;
  return created;
}

/** Whether `name` is a time zone known to `Intl`, e.g. `Europe/Berlin` or `UTC`. */
export function isTimeZone(name: string): boolean {
  try {
    new Intl.DateTimeFormat('en', { timeZone: name });
    return true;
  } catch {
    return false;
  }
}

/**
 * Sets the time zone for all charts on the page whose configuration says `auto` (the default);
 * charts with a fixed time zone keep it. Without an argument the charts use the time zone of the
 * device again. Unknown names are ignored with a warning.
 */
export function setTimeZone(name?: string): void {
  if (name !== undefined && !isTimeZone(name)) {
    log.warn(`Unknown time zone: ${name}`);
    return;
  }
  const current = state();
  if (current.zone === name) return;
  current.zone = name;
  for (const listener of [...current.listeners]) listener();
}

/** Time zone set with `setTimeZone`; `undefined` if the application has set none. */
export function getTimeZone(): string | undefined {
  return state().zone;
}

/** Calls `listener` whenever `setTimeZone` changes the time zone; returns the unsubscribe function. */
export function onTimeZoneChange(listener: () => void): () => void {
  const { listeners } = state();
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/** Time zone a chart uses: its fixed one, else the one set by the application, else the device's. */
export function resolveTimeZone(configured: string | undefined): string {
  if (configured !== undefined && configured !== AUTO_TIME_ZONE) return configured;
  return getTimeZone() ?? Intl.DateTimeFormat().resolvedOptions().timeZone;
}
