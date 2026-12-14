import { PATH_SEPARATOR, type CompositionConfig, type VariableValue } from '@cuttleskin/config';

/** Start values by variable path relative to an instance (see `CompositionItem.values`). */
export type StartValues = Readonly<Record<string, VariableValue>>;

/** Defaults the start values replaced, by variable name; `undefined` where there was none. */
export type ReplacedDefaults = ReadonlyMap<string, VariableValue | undefined>;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * `value` as start value of a variable of `type`, numbers limited to `minimum` … `maximum`;
 * `undefined` when the type does not fit.
 */
function fitting(
  variable: Record<string, unknown>,
  value: VariableValue,
): VariableValue | undefined {
  switch (variable.type) {
    case 'number': {
      if (typeof value !== 'number') return undefined;
      const min = typeof variable.minimum === 'number' ? variable.minimum : -Infinity;
      const max = typeof variable.maximum === 'number' ? variable.maximum : Infinity;
      return Math.min(Math.max(value, min), max);
    }
    case 'boolean':
      return typeof value === 'boolean' ? value : undefined;
    case 'text':
      return typeof value === 'string' ? value : undefined;
    default:
      return undefined;
  }
}

/**
 * Replaces the `defaultValue` of the variables named in `values`, so that they start with these
 * values right away (without transitions). Returns the new list, the replaced defaults and the
 * names that matched no variable or whose value has the wrong type.
 */
function replaceDefaults(
  variables: readonly unknown[],
  values: StartValues,
): { variables: unknown[]; replaced: Map<string, VariableValue | undefined>; ignored: string[] } {
  const replaced = new Map<string, VariableValue | undefined>();
  const result = variables.map((variable) => {
    if (!isRecord(variable) || typeof variable.name !== 'string') return variable;
    const value = values[variable.name];
    if (value === undefined) return variable;
    const start = fitting(variable, value);
    if (start === undefined) return variable;
    replaced.set(variable.name, variable.defaultValue as VariableValue | undefined);
    return { ...variable, defaultValue: start };
  });
  const ignored = Object.keys(values).filter((name) => !replaced.has(name));
  return { variables: result, replaced, ignored };
}

/**
 * Graphic configuration (JSON text or parsed JSON) whose variables start with `values`. Values
 * of unknown variables and of the wrong type are returned in `ignored`; a configuration without
 * a list of variables stays as it is.
 */
export function graphicWithStartValues(
  config: unknown,
  values: StartValues | undefined,
): { config: unknown; replaced: ReplacedDefaults; ignored: readonly string[] } {
  if (!values || Object.keys(values).length === 0) {
    return { config, replaced: new Map(), ignored: [] };
  }
  let parsed: unknown = config;
  if (typeof config === 'string') {
    try {
      parsed = JSON.parse(config) as unknown;
    } catch {
      // Reported by the graphic itself when it loads the text
      return { config, replaced: new Map(), ignored: Object.keys(values) };
    }
  }
  if (!isRecord(parsed) || !Array.isArray(parsed.variables)) {
    return { config, replaced: new Map(), ignored: Object.keys(values) };
  }
  const { variables, replaced, ignored } = replaceDefaults(parsed.variables, values);
  return { config: { ...parsed, variables }, replaced, ignored };
}

/**
 * Composition configuration with start values given from above (its own item in the parent):
 * names without a dot replace the defaults of its own variables, paths with a dot go into the
 * start values of the instance they begin with. Values from above win over the instance's own.
 */
export function compositionWithStartValues(
  config: CompositionConfig,
  values: StartValues | undefined,
): { config: CompositionConfig; replaced: ReplacedDefaults; ignored: readonly string[] } {
  if (!values || Object.keys(values).length === 0) {
    return { config, replaced: new Map(), ignored: [] };
  }
  const own: Record<string, VariableValue> = {};
  const byItem = new Map<string, Record<string, VariableValue>>();
  for (const [path, value] of Object.entries(values)) {
    const index = path.indexOf(PATH_SEPARATOR);
    if (index === -1) {
      own[path] = value;
      continue;
    }
    const id = path.slice(0, index);
    const entries = byItem.get(id) ?? {};
    entries[path.slice(index + 1)] = value;
    byItem.set(id, entries);
  }
  const itemIds = new Set(config.items.map((item) => item.id));
  const { variables, replaced, ignored } = replaceDefaults(config.variables ?? [], own);
  return {
    config: {
      ...config,
      ...(config.variables
        ? { variables: variables as NonNullable<CompositionConfig['variables']> }
        : {}),
      items: config.items.map((item) => {
        const given = byItem.get(item.id);
        return given ? { ...item, values: { ...item.values, ...given } } : item;
      }),
    },
    replaced,
    ignored: [
      ...ignored,
      ...[...byItem.keys()]
        .filter((id) => !itemIds.has(id))
        .flatMap((id) =>
          Object.keys(byItem.get(id) ?? {}).map((rest) => `${id}${PATH_SEPARATOR}${rest}`),
        ),
    ],
  };
}
