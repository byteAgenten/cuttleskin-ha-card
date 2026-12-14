import {
  normalizeSeries,
  normalizeXy,
  type VariableConfig,
  type VariableType,
  type VariableValue,
} from '@cuttleskin/config';

function parseNumber(value: string): number | null {
  const parsed = parseFloat(value);
  return Number.isNaN(parsed) ? null : parsed;
}

/** Converts external input into the variable's type; `null` if it cannot be represented. */
export function convertValue(value: unknown, type: VariableType): VariableValue | null {
  switch (type) {
    case 'number':
      if (typeof value === 'number') return Number.isFinite(value) ? value : null;
      if (typeof value === 'string') return parseNumber(value);
      if (typeof value === 'boolean') return value ? 1 : 0;
      return null;
    case 'boolean':
      if (typeof value === 'boolean') return value;
      if (typeof value === 'number') return value > 0;
      if (typeof value === 'string') {
        const number = parseNumber(value);
        return number === null ? value.trim().toLowerCase() === 'true' : number > 0;
      }
      return null;
    case 'text':
      if (typeof value === 'string') return value;
      if (typeof value === 'number' || typeof value === 'boolean') return String(value);
      return null;
    case 'series':
    case 'xy': {
      const normalize = type === 'series' ? normalizeSeries : normalizeXy;
      // Also accepts JSON text, e.g. from attributes or form fields
      if (typeof value === 'string') {
        try {
          return normalize(JSON.parse(value));
        } catch {
          return null;
        }
      }
      return normalize(value);
    }
  }
}

/** Clamps number values into the configured domain. */
export function sanitizeValue(
  value: VariableValue | null,
  config: VariableConfig,
): VariableValue | null {
  if (config.type !== 'number' || typeof value !== 'number') return value;
  return Math.min(Math.max(value, config.minimum), config.maximum);
}

/** Display text of a value; numbers are rounded to integers, series give their last value. */
export function formatValue(value: VariableValue | null): string {
  if (value === null) return '';
  if (typeof value === 'number') return String(Math.round(value));
  if (typeof value === 'object') {
    for (let i = value.points.length - 1; i >= 0; i--) {
      const v = value.points[i]?.v;
      if (v !== undefined && v !== null) return String(Math.round(v));
    }
    return '';
  }
  return String(value);
}

/** Value used when no `defaultValue` is configured. */
export function domainDefault(config: VariableConfig): VariableValue {
  switch (config.type) {
    case 'number':
      return config.minimum;
    case 'boolean':
      return false;
    case 'text':
      return '';
    case 'series':
    case 'xy':
      return { points: [] };
  }
}
