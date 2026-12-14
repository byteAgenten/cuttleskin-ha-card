import {
  parseCompositionConfig,
  PATH_SEPARATOR,
  type CompositionConfig,
  type CompositionItem,
  type CompositionSource,
  type ConfigIssue,
  type VariableConfig,
  type VariableValue,
} from '@cuttleskin/config';
import type { DocumentContent } from '../document/document';
import { Graphic } from '../graphic';
import { fetchText } from '../util/fetch-text';
import { createLogger } from '../util/logger';
import { Observable, type EventMap, type EventSink } from '../util/observable';
import { View, type ViewSurface } from '../view/view';
import type { Viewport } from '../view/viewport';
import { InstanceMotion, isIdentity, NO_EFFECT, type InstanceEffect } from './instance-motion';
import {
  compositionWithStartValues,
  graphicWithStartValues,
  type ReplacedDefaults,
  type StartValues,
} from './start-values';

const log = createLogger('cuttleskin.composition');

/** Content of a graphic or composition version, as delivered for a composition. */
export type CompositionContent =
  | {
      readonly kind: 'graphic';
      readonly svg: DocumentContent;
      /** Graphic configuration (JSON text or parsed JSON). */
      readonly config: unknown;
      /** Image URLs by file name, see `Graphic.setAssetUrls`. */
      readonly assetUrls?: Readonly<Record<string, string>>;
      /** Root for relative image URLs, see `Graphic.setAssetRoot`. */
      readonly assetRoot?: string;
    }
  | {
      readonly kind: 'composition';
      /** Composition configuration (JSON text or parsed JSON). */
      readonly config: unknown;
    };

/**
 * Everything a composition shows: the root and the contents of all versions in its tree, each
 * once, keyed by `sourceKey`. A version used by several items is delivered only once.
 */
export interface CompositionBundle {
  readonly root: string;
  readonly contents: Readonly<Record<string, CompositionContent>>;
}

/**
 * Key of a version in `CompositionBundle.contents`: `<graphicId>@<version>` for portal
 * sources, the key itself for export sources (`"pumpe-v3"`).
 */
export function sourceKey(source: CompositionSource): string {
  return typeof source === 'string' ? source : `${source.graphicId}@${String(source.version)}`;
}

/** Format name in the manifest of an exported composition. */
export const MANIFEST_FORMAT = 'cuttleskin-composition';

/**
 * Manifest of an exported composition (`<name>.composition.json`): the root and every content
 * of the tree once, with file paths relative to the manifest.
 */
export interface CompositionManifest {
  readonly format: typeof MANIFEST_FORMAT;
  readonly version: 1;
  readonly root: string;
  readonly contents: Readonly<
    Record<
      string,
      | {
          readonly kind: 'graphic';
          readonly svg: string;
          readonly config: string;
          readonly assetRoot?: string;
        }
      | { readonly kind: 'composition'; readonly config: string }
    >
  >;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Checks the structure of a manifest; throws a `CompositionError` naming the first problem. */
function checkManifest(value: unknown): CompositionManifest {
  if (!isRecord(value) || value.format !== MANIFEST_FORMAT) {
    throw new CompositionError(`Not a composition manifest (format must be "${MANIFEST_FORMAT}")`);
  }
  if (value.version !== 1) {
    throw new CompositionError(`Unsupported manifest version ${String(value.version)}`);
  }
  if (typeof value.root !== 'string' || !isRecord(value.contents)) {
    throw new CompositionError('Manifest needs "root" and "contents"');
  }
  for (const [key, entry] of Object.entries(value.contents)) {
    const valid =
      isRecord(entry) &&
      typeof entry.config === 'string' &&
      (entry.kind === 'composition' ||
        (entry.kind === 'graphic' &&
          typeof entry.svg === 'string' &&
          (entry.assetRoot === undefined || typeof entry.assetRoot === 'string')));
    if (!valid) throw new CompositionError(`Invalid manifest entry "${key}"`);
  }
  return value as unknown as CompositionManifest;
}

export interface CompositionOptions {
  /** Levels of compositions including the root; deeper trees are refused. Default 5. */
  readonly maxDepth?: number;
  /** Graphics in the whole tree; larger trees are refused. Default 200. */
  readonly maxInstances?: number;
}

/**
 * Events of a composition. Element events of all instances arrive as `element.<event>` with the
 * path of the element instead of its name (`pump1.button`, nested `station1.pump2.button`);
 * variable changes as `variable.change` with the path of the variable.
 */
export type CompositionEvents = EventMap & {
  ready: [];
  error: [error: unknown];
  'variable.change': [path: string, value: VariableValue, formattedValue: string];
  /** The own variables of this composition changed what one of its instances looks like. */
  'instance.effect': [id: string, effect: InstanceEffect];
};

/**
 * A variable with its path in the composition: of an instance (`pump1.speed`, `instance` is
 * the graphic) or of a composition itself (`position`, `instance` is that composition).
 */
export interface CompositionVariable {
  readonly path: string;
  readonly instance: Graphic | Composition;
  readonly name: string;
  /** Configuration as it is used; `defaultValue` is the start value where one is set. */
  readonly config: VariableConfig;
  /**
   * Default of the variable in its own graphic or composition, before start values of the
   * items above (`CompositionItem.values`) replaced it; e.g. to show what resetting gives.
   */
  readonly contentDefault: VariableValue | undefined;
}

/** Thrown when a composition cannot be built: missing content, cycle or exceeded limit. */
export class CompositionError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'CompositionError';
  }
}

/** Shared state while the tree of a composition is built. */
interface BuildContext {
  readonly bundle: CompositionBundle;
  readonly maxDepth: number;
  readonly maxInstances: number;
  /** Graphics created so far in the whole tree. */
  instances: number;
  /** Issues of all configurations, with paths prefixed by the instance path. */
  readonly issues: ConfigIssue[];
}

/** One item on the stage: its box and what it shows, isolated in a shadow root. */
interface Instance {
  readonly item: CompositionItem;
  readonly host: HTMLDivElement;
  readonly content: Graphic | Composition;
  /** What the composition's variables currently do to the instance. */
  readonly effect: InstanceEffect;
  /** Defaults of a graphic the start values of the item replaced. */
  readonly replaced: ReplacedDefaults;
}

const DEFAULT_MAX_DEPTH = 5;
const DEFAULT_MAX_INSTANCES = 200;

/** Splits `a.b.c` into `a` and `b.c`; without a separator the rest is empty. */
function splitPath(path: string): [head: string, rest: string] {
  const index = path.indexOf(PATH_SEPARATOR);
  return index === -1 ? [path, ''] : [path.slice(0, index), path.slice(index + 1)];
}

function joinPath(id: string, rest: string): string {
  return `${id}${PATH_SEPARATOR}${rest}`;
}

/** Logs start values that matched no variable of an instance (or had the wrong type). */
function warnIgnored(prefix: string, ignored: readonly string[]): void {
  for (const name of ignored) {
    log.warn(`Start value ignored, no fitting variable: ${prefix ? joinPath(prefix, name) : name}`);
  }
}

/**
 * Places the host of an instance at its box in stage units, rotated around the center; then
 * applies what the composition's variables do to it (matrix in stage units, opacity).
 */
function applyBox(host: HTMLElement, item: CompositionItem, effect: InstanceEffect): void {
  host.style.width = `${String(item.width)}px`;
  host.style.height = `${String(item.height)}px`;
  if (isIdentity(effect.matrix)) {
    host.style.left = `${String(item.x)}px`;
    host.style.top = `${String(item.y)}px`;
    host.style.removeProperty('transform-origin');
    host.style.transform = `rotate(${String(item.rotation)}deg)`;
  } else {
    // Placed from the origin of the stage, so that the matrix works in stage units: first the
    // rotation around the center of the box, then the box position, then the matrix
    const { a, b, c, d, e, f } = effect.matrix;
    const halfWidth = item.width / 2;
    const halfHeight = item.height / 2;
    host.style.left = '0px';
    host.style.top = '0px';
    host.style.transformOrigin = '0 0';
    host.style.transform = [
      `matrix(${[a, b, c, d, e, f].map(String).join(', ')})`,
      `translate(${String(item.x + halfWidth)}px, ${String(item.y + halfHeight)}px)`,
      `rotate(${String(item.rotation)}deg)`,
      `translate(${String(-halfWidth)}px, ${String(-halfHeight)}px)`,
    ].join(' ');
  }
  if (effect.opacity === 1) host.style.removeProperty('opacity');
  else host.style.opacity = String(effect.opacity);
  // Fully transparent instances do not catch clicks, as elements of graphics
  if (effect.opacity <= 0) host.style.visibility = 'hidden';
  else host.style.removeProperty('visibility');
}

/**
 * Graphics and other compositions placed on a stage of fixed logical size, which is scaled
 * proportionally into the container. Every item is shown in its own shadow root, so that
 * equal IDs, gradients and styles of different graphics do not interfere. Variables and
 * events are addressed by path: the instance IDs from the root down, then the variable or
 * element name (`station1.pump2.speed`).
 */
export class Composition extends Observable<CompositionEvents> {
  readonly container: HTMLElement;
  /**
   * Visible area of the stage: zooming and panning like for a graphic, in stage coordinates.
   * Events come as `view.zoomChange` and `view.viewportChange`.
   */
  readonly view: View;
  /**
   * Whether the stage is fitted into the container on every load and whenever the container is
   * resized (default). Switch it off to keep a zoom level chosen by the user.
   */
  autoFit = true;
  readonly #options: CompositionOptions;
  readonly #stage: HTMLDivElement;
  readonly #resize: ResizeObserver;
  #config: CompositionConfig | null = null;
  /** Defaults of the own variables that start values from above replaced. */
  #replaced: ReplacedDefaults = new Map();
  #instances = new Map<string, Instance>();
  #fitPadding = 0;
  /** The composition's own variables and transformations of instances, if it has any. */
  #motion: InstanceMotion | null = null;

  /** Replaces the content of `container`. `parent` is used for nested compositions. */
  constructor(container: HTMLElement, options: CompositionOptions = {}, parent?: EventSink) {
    super(parent);
    this.container = container;
    this.#options = options;
    const document = container.ownerDocument;
    this.#stage = document.createElement('div');
    this.#stage.className = 'cuttleskin-stage';
    this.#stage.style.cssText = 'position:absolute;left:0;top:0;transform-origin:0 0;';
    // The stage is positioned in the container and must not spill out of it
    if (getComputedStyle(container).position === 'static') container.style.position = 'relative';
    container.style.overflow = 'hidden';
    container.replaceChildren(this.#stage);
    this.view = new View(this.#surface(), this);
    this.#resize = new ResizeObserver(() => {
      if (this.autoFit) this.fit();
    });
    this.#resize.observe(container);
  }

  /** The stage as surface of the view: the viewport becomes a CSS transform of the stage. */
  #surface(): ViewSurface {
    return {
      container: this.container,
      viewSize: () => ({ width: this.container.clientWidth, height: this.container.clientHeight }),
      contentBounds: () => {
        const size = this.#config?.stage;
        return { x: 0, y: 0, width: size?.width ?? 0, height: size?.height ?? 0 };
      },
      show: (viewport) => {
        this.#show(viewport);
      },
    };
  }

  #show({ x, y, zoomLevel }: Viewport): void {
    const left = String(-x * zoomLevel || 0);
    const top = String(-y * zoomLevel || 0);
    this.#stage.style.transform = `translate(${left}px, ${top}px) scale(${String(zoomLevel)})`;
  }

  /** The loaded configuration of this composition (not of nested ones). */
  get config(): CompositionConfig | null {
    return this.#config;
  }

  /**
   * Shows the composition `bundle.root` with everything it contains. Invalid entries of the
   * configurations are skipped and returned as issues, with the instance path in front.
   * Throws a `CompositionError` (and emits `error`) for missing content, cycles and exceeded
   * limits; then nothing is shown.
   */
  load(bundle: CompositionBundle): readonly ConfigIssue[] {
    const context: BuildContext = {
      bundle,
      maxDepth: this.#options.maxDepth ?? DEFAULT_MAX_DEPTH,
      maxInstances: this.#options.maxInstances ?? DEFAULT_MAX_INSTANCES,
      instances: 0,
      issues: [],
    };
    try {
      this.build(bundle.root, [], context, '');
      this.emit('ready');
      return context.issues;
    } catch (error) {
      this.clear();
      log.error('Error building composition', error);
      this.emit('error', error);
      throw error;
    }
  }

  /**
   * Loads an exported composition: reads the manifest (`<name>.composition.json`), fetches all
   * files it lists in parallel, relative to the manifest, and shows the root like `load`.
   * Images of each graphic are resolved against its `assetRoot`, also relative to the manifest.
   */
  async loadUrl(manifestUrl: string | URL): Promise<readonly ConfigIssue[]> {
    let bundle: CompositionBundle;
    try {
      const base = new URL(manifestUrl, this.container.ownerDocument.baseURI);
      const manifest = checkManifest(JSON.parse(await fetchText(base)) as unknown);
      const url = (path: string) => new URL(path, base).href;
      const entries = await Promise.all(
        Object.entries(manifest.contents).map(
          async ([key, entry]): Promise<[string, CompositionContent]> => {
            if (entry.kind === 'composition') {
              return [key, { kind: 'composition', config: await fetchText(url(entry.config)) }];
            }
            const [svg, config] = await Promise.all([
              fetchText(url(entry.svg)),
              fetchText(url(entry.config)),
            ]);
            return [
              key,
              {
                kind: 'graphic',
                svg,
                config,
                ...(entry.assetRoot === undefined ? {} : { assetRoot: url(entry.assetRoot) }),
              },
            ];
          },
        ),
      );
      bundle = { root: manifest.root, contents: Object.fromEntries(entries) };
    } catch (error) {
      log.error('Could not load composition files', error);
      this.emit('error', error);
      throw error;
    }
    return this.load(bundle);
  }

  /**
   * Builds this composition from the content `key`. `ancestors` are the keys of the
   * compositions above it (cycle check), `prefix` its path for issues, `startValues` those of
   * its item in the parent. Internal: used by `load` and by the parent of a nested composition.
   */
  build(
    key: string,
    ancestors: readonly string[],
    context: BuildContext,
    prefix: string,
    startValues?: StartValues,
  ): void {
    if (ancestors.includes(key)) {
      throw new CompositionError(`Cycle: ${[...ancestors, key].join(' → ')}`);
    }
    if (ancestors.length + 1 > context.maxDepth) {
      throw new CompositionError(
        `Composition nested deeper than ${String(context.maxDepth)} levels at ${prefix || 'root'}`,
      );
    }
    const content = context.bundle.contents[key];
    if (!content) throw new CompositionError(`Missing content ${key}`);
    if (content.kind !== 'composition') {
      throw new CompositionError(`${key} is a graphic, not a composition`);
    }
    const parsed =
      typeof content.config === 'string' ? (JSON.parse(content.config) as unknown) : content.config;
    const { config: stored, issues } = parseCompositionConfig(parsed);
    for (const issue of issues) {
      context.issues.push({ ...issue, path: prefix ? joinPath(prefix, issue.path) : issue.path });
    }
    const { config, replaced, ignored } = compositionWithStartValues(stored, startValues);
    warnIgnored(prefix, ignored);

    this.clear();
    this.#config = config;
    this.#replaced = replaced;
    this.#stage.style.width = `${String(config.stage.width)}px`;
    this.#stage.style.height = `${String(config.stage.height)}px`;
    for (const item of config.items) {
      const path = prefix ? joinPath(prefix, item.id) : item.id;
      this.#instances.set(item.id, this.#createInstance(item, [...ancestors, key], context, path));
    }
    if (config.variables?.length || config.transformations?.length) {
      this.#motion = new InstanceMotion(
        this.#stage,
        config,
        (id, effect) => {
          this.#applyEffect(id, effect);
        },
        (name, value, formatted) => {
          this.emit('variable.change', name, value as VariableValue, formatted);
        },
      );
    }
    // The view re-reads the stage bounds; a zoom chosen by the user survives a reload
    this.view.resize();
    if (this.autoFit) this.fit();
  }

  /**
   * Scales the stage into the container, keeping its aspect ratio, and centers it;
   * `padding` in stage units on each side. Without `padding`, the last one given is used
   * (initially 0), also when fitting again on resizes.
   */
  fit(padding?: number): void {
    if (padding !== undefined) this.#fitPadding = padding;
    if (!this.#config) return;
    const { clientWidth: width, clientHeight: height } = this.container;
    if (width === 0 || height === 0) return;
    this.view.zoomToFit(this.#fitPadding);
    // Right away instead of with the next frame, so that the items never show unscaled
    this.#show(this.view.viewport);
  }

  /**
   * Moves, resizes or rotates an instance of this composition without rebuilding anything,
   * e.g. while it is dragged in an editor. The content is fitted into the new box. Returns
   * `false` for an unknown instance.
   */
  place(
    id: string,
    box: Partial<Pick<CompositionItem, 'x' | 'y' | 'width' | 'height' | 'rotation'>>,
  ): boolean {
    const instance = this.#instances.get(id);
    const config = this.#config;
    if (!instance || !config) return false;
    const item = { ...instance.item, ...box };
    this.#instances.set(id, { ...instance, item });
    this.#config = {
      ...config,
      items: config.items.map((entry) => (entry.id === id ? item : entry)),
    };
    applyBox(instance.host, item, instance.effect);
    // Anchors of transformations (e.g. the center of a rotation) follow the box
    this.#motion?.place(id, item);
    // Graphics keep their zoom on resizes; nested compositions fit themselves
    if (instance.content instanceof Graphic) instance.content.view.zoomToFit();
    return true;
  }

  /** The graphic or nested composition of an instance of this composition. */
  instance(id: string): Graphic | Composition | undefined {
    return this.#instances.get(id)?.content;
  }

  /**
   * Sets a variable by path: of the composition itself without a dot (`position`), of an
   * instance with its ID in front (`pump1.speed`, nested `station1.pump2.speed`).
   */
  setValue(path: string, value: unknown, formattedValue?: string): void {
    const [id, rest] = splitPath(path);
    if (!rest) {
      if (this.#motion?.variables.has(path)) this.#motion.setValue(path, value, formattedValue);
      else log.warn(`Unknown variable path: ${path}`);
      return;
    }
    const content = this.#instances.get(id)?.content;
    if (!content) {
      log.warn(`Unknown variable path: ${path}`);
      return;
    }
    content.setValue(rest, value, formattedValue);
  }

  /** Value of a variable by path; `undefined` for unknown paths. */
  getValue(path: string): ReturnType<Graphic['getValue']> {
    const [id, rest] = splitPath(path);
    if (!rest) return this.#motion?.getValue(path);
    const content = this.#instances.get(id)?.content;
    return content ? content.getValue(rest) : undefined;
  }

  /**
   * All variables with their paths: first the composition's own, then those of the instances
   * in drawing order.
   */
  variables(): CompositionVariable[] {
    const contentDefault = (replaced: ReplacedDefaults, config: VariableConfig) =>
      replaced.has(config.name) ? replaced.get(config.name) : config.defaultValue;
    const result: CompositionVariable[] = (this.#config?.variables ?? []).map((config) => ({
      path: config.name,
      instance: this,
      name: config.name,
      config,
      contentDefault: contentDefault(this.#replaced, config),
    }));
    for (const [id, { content, replaced }] of this.#instances) {
      if (content instanceof Composition) {
        for (const variable of content.variables()) {
          result.push({ ...variable, path: joinPath(id, variable.path) });
        }
      } else {
        for (const config of content.config.variables) {
          result.push({
            path: joinPath(id, config.name),
            instance: content,
            name: config.name,
            config,
            contentDefault: contentDefault(replaced, config),
          });
        }
      }
    }
    return result;
  }

  /**
   * What the composition's variables currently do to an instance, in stage units; no change
   * without variables. Used e.g. when rastering.
   */
  effectOf(id: string): InstanceEffect {
    return this.#instances.get(id)?.effect ?? NO_EFFECT;
  }

  /** Removes all instances; the stage stays empty until the next `load`. */
  clear(): void {
    this.#motion?.destroy();
    this.#motion = null;
    for (const { content, host } of this.#instances.values()) {
      content.destroy();
      host.remove();
    }
    this.#instances = new Map();
    this.#config = null;
    this.#replaced = new Map();
  }

  #applyEffect(id: string, effect: InstanceEffect): void {
    const instance = this.#instances.get(id);
    if (!instance) return;
    this.#instances.set(id, { ...instance, effect });
    applyBox(instance.host, instance.item, effect);
    this.emit('instance.effect', id, effect);
  }

  override destroy(): void {
    this.clear();
    this.#resize.disconnect();
    this.view.destroy();
    this.#stage.remove();
    super.destroy();
  }

  /** Box of an item on the stage with its own shadow root, and what the item shows in it. */
  #createInstance(
    item: CompositionItem,
    ancestors: readonly string[],
    context: BuildContext,
    path: string,
  ): Instance {
    const key = sourceKey(item.source);
    const content = context.bundle.contents[key];
    if (!content) throw new CompositionError(`Missing content ${key} for ${path}`);

    const document = this.container.ownerDocument;
    const host = document.createElement('div');
    host.dataset.instance = item.id;
    host.style.position = 'absolute';
    applyBox(host, item, NO_EFFECT);
    this.#stage.append(host);
    const shadow = host.attachShadow({ mode: 'open' });
    const box = document.createElement('div');
    box.style.cssText = 'width:100%;height:100%;';
    shadow.append(box);

    if (content.kind === 'composition') {
      // Events of the nested composition come up with their path below this instance
      const nested = new Composition(box, this.#options, {
        bubble: (event, args) => {
          this.#forward(item.id, event, args);
        },
      });
      nested.build(key, ancestors, context, path, item.values);
      return { item, host, content: nested, effect: NO_EFFECT, replaced: new Map() };
    }

    context.instances += 1;
    if (context.instances > context.maxInstances) {
      throw new CompositionError(
        `More than ${String(context.maxInstances)} graphics in the composition`,
      );
    }
    const graphic = new Graphic(box);
    if (content.assetRoot !== undefined) graphic.setAssetRoot(content.assetRoot);
    if (content.assetUrls) graphic.setAssetUrls(content.assetUrls);
    // Start values of the item become the defaults of this graphic, so it starts with them
    const started = graphicWithStartValues(content.config, item.values);
    warnIgnored(path, started.ignored);
    const issues = graphic.load(content.svg, started.config);
    for (const issue of issues) {
      context.issues.push({ ...issue, path: joinPath(path, issue.path || 'config') });
    }
    graphic.view.zoomToFit();
    this.#connectGraphic(item.id, graphic);
    return { item, host, content: graphic, effect: NO_EFFECT, replaced: started.replaced };
  }

  /** Re-emits element events and variable changes of a graphic with the instance path. */
  #connectGraphic(id: string, graphic: Graphic): void {
    const events = new Set(graphic.config.elements?.flatMap((element) => element.events ?? []));
    for (const event of events) {
      graphic.on(`element.${event}`, (name: unknown, ...rest: unknown[]) => {
        this.emit(`element.${event}`, joinPath(id, String(name)), ...rest);
      });
    }
    graphic.on('variable.change', (variable: unknown, value: unknown, formatted: unknown) => {
      const name = (variable as { name: string }).name;
      this.emit('variable.change', joinPath(id, name), value as VariableValue, String(formatted));
    });
  }

  /** Re-emits an event of a nested composition with this instance in front of its path. */
  #forward(id: string, event: string, args: readonly unknown[]): void {
    if (!event.startsWith('element.') && event !== 'variable.change') return;
    const [path, ...rest] = args;
    this.emit(event, joinPath(id, String(path)), ...rest);
  }
}

/** Creates an empty composition in `container`; fill it with `load`. */
export function createComposition(
  container: HTMLElement,
  options?: CompositionOptions,
): Composition {
  return new Composition(container, options);
}
