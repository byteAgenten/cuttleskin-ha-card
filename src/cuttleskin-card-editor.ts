import { parseGraphicConfigJson, type VariableConfig } from '@cuttleskin/runtime';
import { ACTION_GESTURES, type ActionGesture } from './card-config';
import { INTEGRATION_ENABLED } from './features';
import type { HomeAssistant } from './hass';
import {
  HISTORY_SOURCES,
  STATISTIC_PERIODS,
  STATISTIC_TYPES,
  type HistorySource,
  type StatisticPeriod,
  type StatisticType,
} from './history';
import { errorText, graphicPath, type IntegrationGraphic } from './integration';
import { cardLanguage, message, type CardLanguage, type MessageKey } from './messages';

/** Delay before the cuttleskin configuration is fetched after the URL was edited (ms). */
const LOAD_DELAY = 400;
/** How long to wait for Home Assistant's `ha-form` element (ms). */
const FORM_TIMEOUT = 3000;
/** Prefix of the flat form field names for variables, e.g. `var:speed`. */
const VARIABLE_FIELD = 'var:';
/** Prefix of the form sections for the actions of an element, e.g. `act:livingRoomLamp`. */
const ACTION_FIELD = 'act:';
/** Prefix of the form sections for the history of a time series variable, e.g. `hist:power`. */
const HISTORY_FIELD = 'hist:';
/** Time range of a time series variable that has none yet. */
const DEFAULT_WINDOW = '24h';
const WINDOW_CHOICES = ['30m', '1h', '6h', '12h', '24h', '48h', '7d', '30d', '90d', '365d'];
const OFFSET_CHOICES = ['1d', '7d', '30d'];
const STATISTIC_LABELS: Readonly<Record<StatisticType, MessageKey>> = {
  mean: 'statisticMean',
  min: 'statisticMin',
  max: 'statisticMax',
  sum: 'statisticSum',
  change: 'statisticChange',
};
const PERIOD_LABELS: Readonly<Record<StatisticPeriod, MessageKey>> = {
  '5minute': 'period5minute',
  hour: 'periodHour',
  day: 'periodDay',
  week: 'periodWeek',
  month: 'periodMonth',
};
const SOURCE_LABELS: Readonly<Record<HistorySource, MessageKey>> = {
  auto: 'sourceAuto',
  states: 'sourceStates',
  statistics: 'sourceStatistics',
};

/** Texts of the fixed form fields and of the fields in an action section. */
const LABELS: Readonly<Record<string, MessageKey>> = {
  graphic: 'labelGraphic',
  svg: 'labelSvg',
  config: 'labelConfig',
  aspect_ratio: 'labelAspectRatio',
  entity: 'labelActionEntity',
  tap_action: 'labelTapAction',
  hold_action: 'labelHoldAction',
  double_tap_action: 'labelDoubleTapAction',
  window: 'labelWindow',
  offset: 'labelOffset',
  source: 'labelSource',
  statistic: 'labelStatistic',
  period: 'labelPeriod',
};

/**
 * Field description for `ha-form`: a field with one of Home Assistant's selectors, or an
 * `expandable` section whose fields are stored as an object under its name.
 */
interface FormField {
  readonly name: string;
  readonly required?: boolean;
  readonly selector?: Readonly<Record<string, unknown>>;
  readonly type?: 'expandable';
  readonly title?: string;
  readonly schema?: readonly FormField[];
}

/** Event of the graphic each gesture belongs to; only gestures of reported events are offered. */
const GESTURE_EVENTS: Readonly<Record<ActionGesture, string>> = {
  tap_action: 'click',
  hold_action: 'pointerdown',
  double_tap_action: 'dblclick',
};

/** Element of the graphic that can get actions, with the gestures its events allow. */
interface ActionElement {
  readonly name: string;
  readonly gestures: readonly ActionGesture[];
}

/**
 * Fields of the section for one element: the entity for actions without their own, and its
 * gestures with Home Assistant's action selector (as in the editors of its own cards).
 */
function actionSectionFields(gestures: readonly ActionGesture[]): FormField[] {
  return [
    { name: 'entity', selector: { entity: {} } },
    ...gestures.map((gesture) => ({ name: gesture, selector: { ui_action: {} } })),
  ];
}

/** Home Assistant's form element. Not a documented API; only these properties are used. */
type HaForm = HTMLElement & {
  hass: HomeAssistant | undefined;
  schema: readonly FormField[];
  data: Record<string, unknown>;
  computeLabel: (field: FormField) => string | undefined;
};

/** Card helpers Home Assistant exposes on `window`; used to get `ha-form` loaded. */
interface CardHelpers {
  createCardElement(config: Record<string, unknown>): HTMLElement;
}
type WindowWithHelpers = Window & { loadCardHelpers?: () => Promise<CardHelpers> };
type CardClass = { getConfigElement?: () => Promise<HTMLElement> | HTMLElement };

/**
 * `ha-form` is loaded lazily by Home Assistant. Opening the editor of a built-in card loads it;
 * this is a common workaround in community cards, not a documented API.
 */
async function ensureHaForm(): Promise<boolean> {
  if (customElements.get('ha-form')) return true;
  try {
    const helpers = await (window as WindowWithHelpers).loadCardHelpers?.();
    const card = helpers?.createCardElement({ type: 'entities', entities: [] });
    await (card?.constructor as CardClass | undefined)?.getConfigElement?.();
  } catch {
    // Falls through to the timeout
  }
  return Promise.race([
    customElements.whenDefined('ha-form').then(() => true),
    new Promise<boolean>((resolve) => {
      setTimeout(() => {
        resolve(false);
      }, FORM_TIMEOUT);
    }),
  ]);
}

function describeVariable(language: CardLanguage, variable: VariableConfig): string {
  switch (variable.type) {
    case 'number':
      return message(language, 'typeNumber', {
        minimum: variable.minimum,
        maximum: variable.maximum,
      });
    case 'boolean':
      return message(language, 'typeBoolean');
    case 'text':
      return message(language, 'typeText');
    case 'series':
      return message(language, 'typeSeries');
    case 'xy':
      return message(language, 'typeXy');
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Visual editor of the card. Fetches the cuttleskin configuration and shows one entity picker per
 * variable and, per element the graphic reports events for, a section with its actions. Reports
 * every change as `config-changed` with the complete configuration.
 */
export class CuttleskinCardEditor extends HTMLElement {
  #config: Record<string, unknown> = {};
  #hass: HomeAssistant | undefined;
  #form: HaForm | undefined;
  #variables: readonly VariableConfig[] = [];
  /** Elements the graphic reports tap, hold or double tap events for; each gets a section. */
  #actionElements: readonly ActionElement[] = [];
  #loadedUrl: string | undefined;
  #loadError: string | undefined;
  #loadTimer: ReturnType<typeof setTimeout> | undefined;
  #formAvailable: boolean | undefined;

  setConfig(config: unknown): void {
    this.#config = isRecord(config) ? config : {};
    this.#scheduleLoad();
    this.#render();
  }

  set hass(hass: HomeAssistant) {
    const first = this.#hass === undefined;
    this.#hass = hass;
    if (this.#form) this.#form.hass = hass;
    // Variables of a portal graphic need `hass`; retry once it is there
    if (first && this.#source().startsWith('graphic:')) {
      this.#loadedUrl = undefined;
      this.#scheduleLoad();
    }
  }

  connectedCallback(): void {
    if (this.#formAvailable !== undefined) return;
    void ensureHaForm().then((available) => {
      this.#formAvailable = available;
      this.#render();
    });
  }

  /** Source of the variables: the portal graphic (`graphic:<id>`) or the configuration URL. */
  #source(): string {
    const graphic =
      INTEGRATION_ENABLED && typeof this.#config.graphic === 'string'
        ? this.#config.graphic.trim()
        : '';
    if (graphic !== '') return `graphic:${graphic}`;
    return typeof this.#config.config === 'string' ? this.#config.config.trim() : '';
  }

  #scheduleLoad(): void {
    const source = this.#source();
    if (source === this.#loadedUrl) return;
    clearTimeout(this.#loadTimer);
    this.#loadTimer = setTimeout(() => void this.#loadVariables(source), LOAD_DELAY);
  }

  /** Text of the cuttleskin configuration, from the integration or from the URL. */
  async #configText(source: string): Promise<string> {
    if (source.startsWith('graphic:')) {
      const callApi = this.#hass?.callApi;
      if (!callApi) throw new Error('Home Assistant API not available');
      const version = typeof this.#config.version === 'number' ? this.#config.version : undefined;
      const graphic = await callApi<IntegrationGraphic>(
        'GET',
        graphicPath(source.slice('graphic:'.length), version),
      );
      return JSON.stringify(graphic.config);
    }
    const response = await fetch(source);
    if (!response.ok) throw new Error(`HTTP ${String(response.status)}`);
    return response.text();
  }

  async #loadVariables(source: string): Promise<void> {
    this.#loadedUrl = source;
    let variables: readonly VariableConfig[] = [];
    let actionElements: readonly ActionElement[] = [];
    let error: string | undefined;
    if (source !== '') {
      try {
        const { config } = parseGraphicConfigJson(await this.#configText(source));
        variables = config.variables;
        actionElements = (config.elements ?? [])
          .map((element) => ({
            name: element.name ?? element.id,
            gestures: ACTION_GESTURES.filter((gesture) =>
              (element.events ?? []).includes(GESTURE_EVENTS[gesture]),
            ),
          }))
          .filter((element) => element.gestures.length > 0);
      } catch (cause) {
        error = this.#text('configUnreadable', { reason: errorText(cause) });
      }
    }
    // A newer source was entered meanwhile
    if (source !== this.#loadedUrl) return;
    this.#variables = variables;
    this.#actionElements = actionElements;
    this.#loadError = error;
    this.#render();
  }

  #render(): void {
    if (this.#formAvailable === undefined) return;
    if (!this.#formAvailable) {
      this.textContent = this.#text('editorUnavailable');
      return;
    }

    if (!this.#form) {
      this.#form = document.createElement('ha-form') as HaForm;
      this.#form.addEventListener('value-changed', (event) => {
        const { value } = (event as CustomEvent<{ value: Record<string, unknown> }>).detail;
        this.#changed(value);
      });
      this.#form.computeLabel = (field) => this.#label(field);
      this.replaceChildren(this.#form);
    }

    const note = this.querySelector('.note') ?? document.createElement('p');
    note.className = 'note';
    note.textContent =
      this.#loadError ??
      this.#text(this.#variables.length === 0 ? 'noVariables' : 'entitiesHeading');
    this.#form.after(note);

    this.#form.hass = this.#hass;
    this.#form.schema = this.#schema();
    this.#form.data = this.#formData();
  }

  #schema(): FormField[] {
    return [
      ...(INTEGRATION_ENABLED ? [{ name: 'graphic', selector: { text: {} } }] : []),
      { name: 'svg', selector: { text: {} } },
      { name: 'config', selector: { text: {} } },
      {
        name: 'aspect_ratio',
        selector: { number: { min: 0.1, max: 10, step: 0.01, mode: 'box' } },
      },
      ...this.#variables.flatMap((variable): FormField[] => [
        { name: `${VARIABLE_FIELD}${variable.name}`, selector: { entity: {} } },
        ...(variable.type === 'series'
          ? [
              {
                type: 'expandable' as const,
                name: `${HISTORY_FIELD}${variable.name}`,
                title: this.#text('historyOf', { name: variable.name }),
                schema: this.#historyFields(),
              },
            ]
          : []),
      ]),
      ...this.#actionElements.map(({ name, gestures }): FormField => ({
        type: 'expandable',
        name: `${ACTION_FIELD}${name}`,
        title: this.#text('actionsOf', { name }),
        schema: actionSectionFields(gestures),
      })),
    ];
  }

  /** Fields of the history section of a time series variable. */
  #historyFields(): FormField[] {
    const select = (options: readonly { value: string; label: string }[], custom = false) => ({
      select: { mode: 'dropdown', options, ...(custom ? { custom_value: true } : {}) },
    });
    const plain = (values: readonly string[]) => values.map((value) => ({ value, label: value }));
    return [
      { name: 'window', selector: select(plain(WINDOW_CHOICES), true) },
      { name: 'offset', selector: select(plain(OFFSET_CHOICES), true) },
      {
        name: 'source',
        selector: select(
          HISTORY_SOURCES.map((value) => ({ value, label: this.#text(SOURCE_LABELS[value]) })),
        ),
      },
      {
        name: 'statistic',
        selector: select(
          STATISTIC_TYPES.map((value) => ({ value, label: this.#text(STATISTIC_LABELS[value]) })),
        ),
      },
      {
        name: 'period',
        selector: select(
          STATISTIC_PERIODS.map((value) => ({ value, label: this.#text(PERIOD_LABELS[value]) })),
        ),
      },
    ];
  }

  /** Text in Home Assistant's user language. */
  #text(key: MessageKey, values?: Readonly<Record<string, string | number>>): string {
    return message(this.#language(), key, values);
  }

  #language(): CardLanguage {
    return cardLanguage(this.#hass?.language);
  }

  #label(field: FormField): string | undefined {
    if (!field.name.startsWith(VARIABLE_FIELD)) {
      const key = LABELS[field.name];
      return key ? this.#text(key) : undefined;
    }
    const name = field.name.slice(VARIABLE_FIELD.length);
    const variable = this.#variables.find((candidate) => candidate.name === name);
    return variable ? `${name} (${describeVariable(this.#language(), variable)})` : name;
  }

  /** `ha-form` works with flat fields; the variable mapping is flattened to `var:<name>`. */
  #formData(): Record<string, unknown> {
    const sources = isRecord(this.#config.variables) ? this.#config.variables : {};
    const data: Record<string, unknown> = {
      graphic: this.#config.graphic,
      svg: this.#config.svg,
      config: this.#config.config,
      aspect_ratio: this.#config.aspect_ratio,
    };
    for (const variable of this.#variables) {
      const source = sources[variable.name];
      data[`${VARIABLE_FIELD}${variable.name}`] =
        typeof source === 'string' ? source : isRecord(source) ? source.entity : undefined;
      if (variable.type === 'series') {
        const history = isRecord(source) ? source.history : undefined;
        data[`${HISTORY_FIELD}${variable.name}`] = isRecord(history)
          ? history
          : typeof history === 'string'
            ? { window: history }
            : {};
      }
    }
    const actions = isRecord(this.#config.actions) ? this.#config.actions : {};
    for (const { name } of this.#actionElements) {
      const entry = actions[name];
      data[`${ACTION_FIELD}${name}`] = isRecord(entry) ? entry : {};
    }
    return data;
  }

  /**
   * Actions from the form: one entry per element section with at least one field set; entries
   * of elements the loaded configuration does not (yet) list are kept.
   */
  #formActions(value: Record<string, unknown>): Record<string, unknown> {
    const previous = isRecord(this.#config.actions) ? this.#config.actions : {};
    const actions: Record<string, unknown> = {};
    const shown = new Set(this.#actionElements.map((element) => element.name));
    for (const [name, entry] of Object.entries(previous)) {
      if (!shown.has(name)) actions[name] = entry;
    }
    for (const name of shown) {
      const section = value[`${ACTION_FIELD}${name}`];
      if (!isRecord(section)) continue;
      const entry = Object.fromEntries(
        Object.entries(section).filter(
          ([, field]) => field !== undefined && field !== null && field !== '',
        ),
      );
      if (Object.keys(entry).length > 0) actions[name] = entry;
    }
    return actions;
  }

  #changed(value: Record<string, unknown>): void {
    const previous = isRecord(this.#config.variables) ? this.#config.variables : {};
    const variables: Record<string, unknown> = {};
    // Keep mappings for variables the loaded configuration does not (yet) list
    for (const [name, source] of Object.entries(previous)) {
      if (!this.#variables.some((variable) => variable.name === name)) variables[name] = source;
    }
    for (const variable of this.#variables) {
      const entity = value[`${VARIABLE_FIELD}${variable.name}`];
      if (typeof entity !== 'string' || entity === '') continue;
      const source = previous[variable.name];
      // Options the form does not show (attribute, map) are kept
      const kept = isRecord(source) ? { ...source, entity } : { entity };
      if (variable.type === 'series') {
        // A time series always takes the history; without a range the last 24 hours
        const section = value[`${HISTORY_FIELD}${variable.name}`];
        const history = Object.fromEntries(
          Object.entries(isRecord(section) ? section : {}).filter(
            ([, field]) => field !== undefined && field !== null && field !== '',
          ),
        );
        variables[variable.name] = {
          ...kept,
          history: { ...history, window: history.window ?? DEFAULT_WINDOW },
        };
      } else {
        variables[variable.name] = isRecord(source) ? kept : entity;
      }
    }

    const config: Record<string, unknown> = {
      ...this.#config,
      svg: value.svg,
      config: value.config,
      variables,
    };
    const actions = this.#formActions(value);
    if (Object.keys(actions).length > 0) config.actions = actions;
    else delete config.actions;
    // Only one source is written: the portal graphic replaces the file URLs
    if (typeof value.graphic === 'string' && value.graphic.trim() !== '') {
      config.graphic = value.graphic.trim();
      delete config.svg;
      delete config.config;
    } else {
      delete config.graphic;
      delete config.version;
    }
    if (typeof value.aspect_ratio === 'number') config.aspect_ratio = value.aspect_ratio;
    else delete config.aspect_ratio;

    this.#config = config;
    this.#scheduleLoad();
    this.dispatchEvent(
      new CustomEvent('config-changed', { detail: { config }, bubbles: true, composed: true }),
    );
  }
}
