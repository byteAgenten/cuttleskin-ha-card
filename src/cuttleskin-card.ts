import { create, type Graphic } from '@cuttleskin/runtime';
import {
  assetRoot,
  hasSource,
  historyPointValue,
  parseCardConfig,
  resolveValue,
  statisticPointValue,
  type CuttleskinCardConfig,
  type VariableSource,
} from './card-config';
import { HistoryFeed } from './history';
import { bindElementActions } from './element-actions';
import { INTEGRATION_ENABLED } from './features';
import type { HomeAssistant } from './hass';
import { errorText, loadIntegrationGraphic } from './integration';
import { LOGO_SVG } from './logo';
import { cardLanguage, message, type MessageKey } from './messages';

export const CARD_TAG = 'cuttleskin-card';
export const EDITOR_TAG = 'cuttleskin-card-editor';

/** Assumed card width in pixels for `getCardSize` (Home Assistant counts in rows of 50 px). */
const ASSUMED_CARD_WIDTH = 400;

/*
 * The card fills the height Home Assistant gives it (sections view with fixed rows); without one
 * (masonry view) the graphic area takes its height from the aspect ratio. Either way the graphic
 * is zoomed to fit the area.
 */
const STYLE = `
  :host { display: block; height: 100%; }
  ha-card { overflow: hidden; height: 100%; display: flex; flex-direction: column; }
  .graphic { width: 100%; flex: 1 1 auto; min-height: 0; }
  .message {
    padding: 12px 16px;
    color: var(--error-color, #db4437);
    font-size: 0.9em;
    white-space: pre-line;
  }
  .message[hidden] { display: none; }
  .placeholder {
    display: flex;
    flex-direction: column;
    align-items: center;
    justify-content: center;
    gap: 12px;
    padding: 24px 16px;
    color: var(--primary-text-color, #212121);
    text-align: center;
  }
  .placeholder svg { width: min(70%, 260px); height: auto; }
  .placeholder p {
    margin: 0;
    color: var(--secondary-text-color, #727272);
    font-size: 0.9em;
  }
`;

/**
 * Dashboard card `custom:cuttleskin-card`: loads a cuttleskin graphic, sets its variables from
 * entity states and runs Home Assistant actions on taps of its named elements.
 *
 * Lifecycle (driven by Home Assistant): `setConfig` with the YAML configuration, then `hass` on
 * every state change in the whole system.
 */
export class CuttleskinCard extends HTMLElement {
  /**
   * Configuration of a newly added card and of the preview in the card picker; Home Assistant
   * adds `type`. Without a graphic the card shows the cuttleskin logo and a hint.
   */
  static getStubConfig(): Omit<CuttleskinCardConfig, 'type'> {
    return { variables: {} };
  }

  /** Visual editor. */
  static getConfigElement(): HTMLElement {
    return document.createElement(EDITOR_TAG);
  }

  readonly #root = this.attachShadow({ mode: 'open' });
  #config: CuttleskinCardConfig | undefined;
  #hass: HomeAssistant | undefined;
  #graphic: Graphic | undefined;
  #container: HTMLDivElement | undefined;
  #message: HTMLDivElement | undefined;
  /** Aspect ratio from the SVG `viewBox`, used without `aspect_ratio`. */
  #svgAspectRatio: number | undefined;
  /** Identifies the latest load; results of older loads are discarded. */
  #loadToken: object | undefined;
  /** A portal graphic was configured before Home Assistant set `hass`. */
  #waitingForHass = false;
  /** Fits the graphic into the card again whenever the card changes its size. */
  readonly #resizeObserver = new ResizeObserver(() => {
    this.#fit();
  });
  /** Last value set per variable; unchanged values are not set again (that restarts transitions). */
  readonly #lastValues = new Map<string, unknown>();
  /** Removes the actions bound to the elements of the graphic. */
  #unbindActions: (() => void) | undefined;
  /** History feeds of time series variables, with the source they were started for. */
  readonly #feeds = new Map<string, { key: string; feed: HistoryFeed }>();
  /** Messages of failed history feeds per variable. */
  readonly #feedErrors = new Map<string, string>();

  /** The loaded graphic, e.g. for tests; `undefined` while loading or after an error. */
  get graphic(): Graphic | undefined {
    return this.#graphic;
  }

  setConfig(input: unknown): void {
    const config = parseCardConfig(input);
    const previous = this.#config;
    this.#config = config;
    this.#lastValues.clear();

    // The editor calls setConfig on every keystroke: only reload when the source changes
    if (
      !previous ||
      previous.svg !== config.svg ||
      previous.config !== config.config ||
      previous.assets !== config.assets ||
      previous.graphic !== config.graphic ||
      previous.version !== config.version
    ) {
      void this.#load(config);
    } else {
      this.#applyAspectRatio();
      this.#bindActions();
      this.#update();
    }
  }

  /** Connects the elements named in `actions` with Home Assistant, replacing earlier bindings. */
  #bindActions(): void {
    this.#unbindActions?.();
    this.#unbindActions = undefined;
    const graphic = this.#graphic;
    const actions = this.#config?.actions;
    if (!graphic || !actions) return;
    this.#unbindActions = bindElementActions(graphic, actions, this);
  }

  set hass(hass: HomeAssistant) {
    this.#hass = hass;
    // Graphics of the portal are loaded through Home Assistant, which needs `hass`
    if (this.#waitingForHass && this.#config) {
      this.#waitingForHass = false;
      void this.#load(this.#config);
      return;
    }
    this.#update();
  }

  connectedCallback(): void {
    // Feeds stop while the card is not shown (e.g. another dashboard view)
    this.#update();
  }

  disconnectedCallback(): void {
    this.#stopFeeds();
  }

  /** Height in rows of 50 px for the masonry layout. */
  getCardSize(): number {
    const ratio = this.#aspectRatio();
    return Math.min(20, Math.max(1, Math.round(ASSUMED_CARD_WIDTH / ratio / 50)));
  }

  #aspectRatio(): number {
    return this.#config?.aspect_ratio ?? this.#svgAspectRatio ?? 1;
  }

  #applyAspectRatio(): void {
    // The logo of a card without graphic takes its natural height
    if (this.#container && this.#container.className !== 'placeholder') {
      this.#container.style.aspectRatio = String(this.#aspectRatio());
    }
  }

  #render(): HTMLDivElement {
    if (!this.#message) {
      const style = document.createElement('style');
      style.textContent = STYLE;
      const card = document.createElement('ha-card');
      this.#message = document.createElement('div');
      this.#message.className = 'message';
      this.#message.hidden = true;
      card.append(this.#message);
      this.#root.replaceChildren(style, card);
    }
    // A fresh container per load; the runtime replaces its content
    if (this.#container) {
      this.#resizeObserver.unobserve(this.#container);
      this.#container.remove();
    }
    this.#container = document.createElement('div');
    this.#container.className = 'graphic';
    this.#message.before(this.#container);
    this.#resizeObserver.observe(this.#container);
    return this.#container;
  }

  /**
   * Zooms the graphic so that it fills the card without being cut off. Skipped while the card is
   * not laid out (e.g. on a hidden dashboard tab), where the size is 0.
   */
  #fit(): void {
    const graphic = this.#graphic;
    if (!graphic) return;
    // The runtime observes the size itself; make sure it has read the current one
    graphic.view.resize();
    const { viewSize, contentBounds } = graphic.view.viewport;
    if (
      viewSize.width <= 0 ||
      viewSize.height <= 0 ||
      contentBounds.width <= 0 ||
      contentBounds.height <= 0
    ) {
      return;
    }
    graphic.view.zoomToFit();
  }

  /** Text in Home Assistant's user language. */
  #text(key: MessageKey, values?: Readonly<Record<string, string | number>>): string {
    return message(cardLanguage(this.#hass?.language), key, values);
  }

  #showMessage(text: string | undefined): void {
    if (!this.#message) return;
    this.#message.textContent = text ?? '';
    this.#message.hidden = text === undefined;
  }

  /** Loads the graphic from the files or, with `graphic`, through the cuttleskin integration. */
  async #loadInto(graphic: Graphic, config: CuttleskinCardConfig, hass: HomeAssistant | undefined) {
    if (config.graphic !== undefined) {
      if (!hass) throw new Error('Home Assistant not ready');
      const loaded = await loadIntegrationGraphic(hass, config.graphic, config.version);
      graphic.setAssetUrls(loaded.assetUrls);
      return graphic.load(loaded.graphic.svg, loaded.graphic.config);
    }
    graphic.setAssetRoot(assetRoot(config, document.baseURI));
    return graphic.loadUrl(config.svg ?? '', config.config ?? '');
  }

  async #load(config: CuttleskinCardConfig): Promise<void> {
    const token = {};
    this.#loadToken = token;
    this.#unbindActions?.();
    this.#unbindActions = undefined;
    this.#stopFeeds();
    this.#graphic?.destroy();
    this.#graphic = undefined;
    this.#svgAspectRatio = undefined;
    this.#showMessage(undefined);

    const container = this.#render();
    if (!hasSource(config)) {
      // Not set up yet (new card or preview in the card picker): logo and a hint
      container.className = 'placeholder';
      container.innerHTML = LOGO_SVG;
      const hint = document.createElement('p');
      hint.textContent = this.#text(INTEGRATION_ENABLED ? 'placeholder' : 'placeholderFiles');
      container.append(hint);
      return;
    }
    this.#applyAspectRatio();
    if (config.graphic !== undefined && !this.#hass) {
      this.#waitingForHass = true;
      return;
    }
    this.#waitingForHass = false;
    const graphic = create(container);
    try {
      const issues = await this.#loadInto(graphic, config, this.#hass);
      if (this.#loadToken !== token) {
        graphic.destroy();
        return;
      }
      if (issues.length > 0) {
        this.#showMessage(this.#text('invalidEntries', { count: issues.length }));
      }
    } catch (error) {
      graphic.destroy();
      if (this.#loadToken !== token) return;
      this.#showMessage(this.#text('loadFailed', { reason: errorText(error) }));
      return;
    }

    const bounds = graphic.document.contentBounds();
    if (bounds.width > 0 && bounds.height > 0) this.#svgAspectRatio = bounds.width / bounds.height;
    this.#graphic = graphic;
    this.#applyAspectRatio();
    this.#fit();
    this.#bindActions();
    this.#update();
  }

  /** Sets changed entity values on the graphic. */
  #update(): void {
    const graphic = this.#graphic;
    const hass = this.#hass;
    const config = this.#config;
    if (!graphic || !hass || !config) return;

    const fed = new Set<string>();
    for (const [name, source] of Object.entries(config.variables ?? {})) {
      const variable = graphic.variable(name);
      if (!variable) continue;
      if (source.history && variable.model.type === 'series') {
        fed.add(name);
        this.#ensureFeed(name, source, hass);
        continue;
      }
      const value = resolveValue(hass.states[source.entity], source);
      if (value === undefined || Object.is(this.#lastValues.get(name), value)) continue;
      this.#lastValues.set(name, value);
      graphic.setValue(name, value);
    }
    // Variables no longer fed from the history
    for (const name of [...this.#feeds.keys()]) {
      if (!fed.has(name)) this.#stopFeed(name);
    }
  }

  /** Starts the history feed of a variable, or restarts it after its source changed. */
  #ensureFeed(name: string, source: VariableSource, hass: HomeAssistant): void {
    if (!this.isConnected) return;
    const key = JSON.stringify(source);
    if (this.#feeds.get(name)?.key === key) return;
    this.#stopFeed(name);
    const feed = new HistoryFeed({
      entity: source.entity,
      history: source.history ?? { window: '24h' },
      ...(source.attribute === undefined ? {} : { attribute: source.attribute }),
      value: (raw) => historyPointValue(raw, source),
      statisticValue: (value) => statisticPointValue(value, source),
      onSeries: (series) => {
        if (this.#feedErrors.delete(name)) this.#showFeedErrors();
        this.#graphic?.setValue(name, series);
      },
      onError: (error) => {
        this.#feedErrors.set(
          name,
          this.#text('historyFailed', { entity: source.entity, reason: errorText(error) }),
        );
        this.#showFeedErrors();
      },
    });
    this.#feeds.set(name, { key, feed });
    feed.start(hass);
  }

  #stopFeed(name: string): void {
    this.#feeds.get(name)?.feed.stop();
    this.#feeds.delete(name);
    if (this.#feedErrors.delete(name)) this.#showFeedErrors();
  }

  #stopFeeds(): void {
    for (const name of [...this.#feeds.keys()]) this.#stopFeed(name);
  }

  #showFeedErrors(): void {
    const texts = [...this.#feedErrors.values()];
    this.#showMessage(texts.length > 0 ? texts.join('\n') : undefined);
  }
}
