import {
  COMPOSITION_TRANSFORMATION_TYPES,
  INSTANCE_ID_PATTERN,
  type CompositionConfig,
  type CompositionItem,
  type CompositionPath,
  type CompositionSource,
  type CompositionStage,
} from '../composition-config';
import type { TransformationConfig, VariableValue } from '../graphic-config';
import { parseGraphicConfig } from './parse-graphic-config';
import { INVALID, IssueCollector, joinPath, type ConfigIssue, type Invalid } from './issues';
import {
  finiteNumber,
  list,
  nonEmptyString,
  optional,
  record,
  type UnknownRecord,
} from './primitives';

export interface CompositionParseResult {
  readonly config: CompositionConfig;
  readonly issues: readonly ConfigIssue[];
}

const EMPTY_COMPOSITION: CompositionConfig = {
  stage: { width: 1920, height: 1080 },
  items: [],
};

function positiveNumber(value: unknown, path: string, issues: IssueCollector): number | Invalid {
  const parsed = finiteNumber(value, path, issues);
  if (parsed === INVALID) return INVALID;
  return parsed > 0 ? parsed : issues.add(path, 'Must be greater than 0', 'config.notPositive');
}

function parseStage(
  value: unknown,
  path: string,
  issues: IssueCollector,
): CompositionStage | Invalid {
  const stage = record(value, path, issues);
  if (stage === INVALID) return INVALID;
  const width = positiveNumber(stage.width, joinPath(path, 'width'), issues);
  const height = positiveNumber(stage.height, joinPath(path, 'height'), issues);
  return width === INVALID || height === INVALID ? INVALID : { width, height };
}

function parseSource(
  value: unknown,
  path: string,
  issues: IssueCollector,
): CompositionSource | Invalid {
  // Exports refer to their contents by key
  if (typeof value === 'string') return nonEmptyString(value, path, issues);
  const source = record(value, path, issues);
  if (source === INVALID) return INVALID;
  const graphicId = nonEmptyString(source.graphicId, joinPath(path, 'graphicId'), issues);
  const versionPath = joinPath(path, 'version');
  const version = finiteNumber(source.version, versionPath, issues);
  if (version !== INVALID && (!Number.isInteger(version) || version < 1)) {
    issues.add(versionPath, 'Must be a whole number of at least 1', 'config.versionNumber');
    return INVALID;
  }
  return graphicId === INVALID || version === INVALID ? INVALID : { graphicId, version };
}

function parseInstanceId(
  value: unknown,
  path: string,
  issues: IssueCollector,
  taken: Set<string>,
): string | Invalid {
  const id = nonEmptyString(value, path, issues);
  if (id === INVALID) return INVALID;
  if (!INSTANCE_ID_PATTERN.test(id)) {
    return issues.add(
      path,
      `Invalid instance id "${id}": a letter, then letters, digits or _`,
      'config.instanceIdFormat',
      { id },
    );
  }
  if (taken.has(id)) {
    return issues.add(path, `Duplicate instance id: ${id}`, 'config.duplicateInstanceId', { id });
  }
  taken.add(id);
  return id;
}

function parseItem(
  value: unknown,
  path: string,
  issues: IssueCollector,
  taken: Set<string>,
): CompositionItem | Invalid {
  const item: UnknownRecord | Invalid = record(value, path, issues);
  if (item === INVALID) return INVALID;
  const source = parseSource(item.source, joinPath(path, 'source'), issues);
  const x = finiteNumber(item.x, joinPath(path, 'x'), issues);
  const y = finiteNumber(item.y, joinPath(path, 'y'), issues);
  const width = positiveNumber(item.width, joinPath(path, 'width'), issues);
  const height = positiveNumber(item.height, joinPath(path, 'height'), issues);
  const rotation = optional(item.rotation, (v) =>
    finiteNumber(v, joinPath(path, 'rotation'), issues),
  );
  if (
    source === INVALID ||
    x === INVALID ||
    y === INVALID ||
    width === INVALID ||
    height === INVALID ||
    rotation === INVALID
  ) {
    return INVALID;
  }
  // Checked last, so that an invalid item does not take its ID from a later valid one
  const id = parseInstanceId(item.id, joinPath(path, 'id'), issues, taken);
  if (id === INVALID) return INVALID;
  const values = parseItemValues(item.values, joinPath(path, 'values'), issues);
  // Only for the editor; anything but true counts as not locked
  const locked = item.locked === true;
  return {
    id,
    source,
    x,
    y,
    width,
    height,
    rotation: rotation ?? 0,
    ...(values === undefined ? {} : { values }),
    ...(locked ? { locked } : {}),
  };
}

/**
 * Start values of an instance: variable paths with a number, true/false or a text. Invalid
 * entries are dropped one by one and reported, the instance stays; whether the variables exist
 * is only known with the content (the portal checks it on save, the runtime ignores unknown
 * ones). Without valid entries the field is left out.
 */
function parseItemValues(
  value: unknown,
  path: string,
  issues: IssueCollector,
): Readonly<Record<string, VariableValue>> | undefined {
  if (value === undefined || value === null) return undefined;
  const entries = record(value, path, issues);
  if (entries === INVALID) return undefined;
  const values: Record<string, VariableValue> = {};
  for (const [name, entry] of Object.entries(entries)) {
    if (
      typeof entry === 'boolean' ||
      typeof entry === 'string' ||
      (typeof entry === 'number' && Number.isFinite(entry))
    ) {
      values[name] = entry;
    } else {
      issues.add(
        joinPath(path, name),
        'Expected a number, true/false or a text',
        'config.invalidStartValue',
        { name },
      );
    }
  }
  return Object.keys(values).length > 0 ? values : undefined;
}

/**
 * Validates a composition configuration (parsed JSON). Like graphic configurations, invalid
 * items are dropped and reported as issues; a missing or invalid stage falls back to
 * 1920 × 1080.
 */
export function parseCompositionConfig(input: unknown): CompositionParseResult {
  const issues = new IssueCollector();
  const root = record(input, '', issues);
  if (root === INVALID) return { config: EMPTY_COMPOSITION, issues: issues.issues };

  const stage = parseStage(root.stage, 'stage', issues);
  const taken = new Set<string>();
  const items = list(root.items, 'items', issues, (value, path) =>
    parseItem(value, path, issues, taken),
  );
  const paths = list(root.paths, 'paths', issues, (value, path) =>
    parsePath(value, path, issues, taken),
  );

  // Variables and transformations in the format of graphics; then only the types and targets
  // that make sense for whole instances
  const { config: animated, issues: animatedIssues } = parseGraphicConfig({
    variables: root.variables ?? [],
    transformations: root.transformations ?? [],
  });
  for (const issue of animatedIssues) issues.issues.push(issue);
  const itemIds = new Set(items.map((item) => item.id));
  const pathNames = new Set(paths.map((entry) => entry.name));
  const transformations = animated.transformations.filter((transformation, index) =>
    isInstanceTransformation(transformation, `transformations[${String(index)}]`, {
      issues,
      itemIds,
      pathNames,
    }),
  );

  return {
    config: {
      stage: stage === INVALID ? EMPTY_COMPOSITION.stage : stage,
      items,
      ...(animated.variables.length ? { variables: animated.variables } : {}),
      ...(transformations.length ? { transformations } : {}),
      ...(paths.length ? { paths } : {}),
    },
    issues: issues.issues,
  };
}

/** A path of the stage; its name must differ from instance IDs and other paths. */
function parsePath(
  value: unknown,
  path: string,
  issues: IssueCollector,
  taken: Set<string>,
): CompositionPath | Invalid {
  const entry = record(value, path, issues);
  if (entry === INVALID) return INVALID;
  const d = nonEmptyString(entry.d, joinPath(path, 'd'), issues);
  if (d === INVALID) return INVALID;
  const name = parseInstanceId(entry.name, joinPath(path, 'name'), issues, taken);
  return name === INVALID ? INVALID : { name, d };
}

/**
 * Whether a parsed transformation can be applied to an instance: an allowed type, an existing
 * instance as target and, for `motion-path`, an existing path. Reports the reason otherwise.
 */
function isInstanceTransformation(
  transformation: TransformationConfig,
  path: string,
  context: {
    readonly issues: IssueCollector;
    readonly itemIds: ReadonlySet<string>;
    readonly pathNames: ReadonlySet<string>;
  },
): boolean {
  const { issues, itemIds, pathNames } = context;
  if (!(COMPOSITION_TRANSFORMATION_TYPES as readonly string[]).includes(transformation.type)) {
    issues.add(
      joinPath(path, 'type'),
      `Transformation type not available for instances: ${transformation.type}`,
      'config.instanceTransformationType',
      { type: transformation.type },
    );
    return false;
  }
  if (!itemIds.has(transformation.element)) {
    issues.add(
      joinPath(path, 'element'),
      `Unknown instance: ${transformation.element}`,
      'config.unknownInstance',
      { id: transformation.element },
    );
    return false;
  }
  if (
    transformation.type === 'motion-path' &&
    (transformation.path === undefined || !pathNames.has(transformation.path))
  ) {
    issues.add(
      joinPath(path, 'path'),
      `Unknown path: ${String(transformation.path)}`,
      'config.unknownPath',
      { name: String(transformation.path) },
    );
    return false;
  }
  return true;
}
