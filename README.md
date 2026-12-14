<img src="brand/icon.png" alt="cuttleskin" width="96" align="right">

# cuttleskin card for Home Assistant

Dashboard card `custom:cuttleskin-card` that shows a **cuttleskin graphic** – an animated,
data-driven SVG such as a gauge, a clock, a status display or a map – and drives its variables
from the states of Home Assistant entities.

Create and export the graphics in the cuttleskin editor at [cuttleskin.com](https://cuttleskin.com).
The cuttleskin runtime is built in; the card is a single file without further dependencies.

![Six cuttleskin graphics on a dashboard: chronograph, climate display, race track, metro map, pixel-art speedometer and solar system](docs/examples.png)

## Install

### Marketplace (Home Assistant 2026.11 and later)

1. **Settings → Marketplace → Add from link** (top right).
2. GitHub link: `byteAgenten/cuttleskin-ha-card`. If asked for the type, choose **Dashboard**.
3. Install **cuttleskin card** and reload the browser.

The Marketplace adds the dashboard resource itself
(`/local/community/cuttleskin-ha-card/cuttleskin-ha-card.js`).

### HACS (before Home Assistant 2026.11)

HACS → menu (top right) → **Custom repositories** → repository
`https://github.com/byteAgenten/cuttleskin-ha-card`, type **Dashboard**, then install
**cuttleskin card**.

### Manually

1. Download `cuttleskin-ha-card.js` from the latest
   [release](https://github.com/byteAgenten/cuttleskin-ha-card/releases) and put it into
   `config/www/`.
2. Settings → Dashboards → menu (top right) → Resources → Add resource:
   - URL: `/local/cuttleskin-ha-card.js`
   - Type: JavaScript module
3. Reload the browser. After an update, clear the browser cache or append a version to the URL,
   e.g. `/local/cuttleskin-ha-card.js?v=2`.

Afterwards **cuttleskin** appears in the card picker under the community cards.

## Get a graphic

A cuttleskin graphic consists of an SVG and a configuration that binds variables to elements of
the SVG (rotation, position, scale, colour, opacity, text). There are three ways to get one:

### Download a public graphic

Browse the public graphics at [cuttleskin.com](https://cuttleskin.com), open one and click
**Export**. Exporting needs a free account. Public graphics may be used freely, also commercially.

### Draw it yourself and configure it in the editor

1. Draw the graphic in an SVG drawing program such as Adobe Illustrator, Affinity Designer or
   Inkscape. Give every element that is to move or change a unique ID (depending on the program the object ID or the layer name) and
   group parts that move together.
2. Save it as SVG, sign in at [cuttleskin.com](https://cuttleskin.com) and create a new graphic
   with the SVG.
3. In the editor, add the variables (e.g. `temperature` from −20 to 50) and the transformations
   for each element, and check the result with the playhead.
4. Click **Export**.

### Let Claude create it

The Claude skill [cuttleskin-skill](https://github.com/byteAgenten/cuttleskin-skill) draws the SVG
and writes the configuration from a description, e.g. "a gauge for the living room temperature
from −20 to 50 °C". It validates the result and documents the variables. Installation for Claude
Code and the Claude apps is described in the skill repository. Paste the result into a new graphic
at [cuttleskin.com](https://cuttleskin.com) to review and fine-tune it in the editor, then export
it.

## Add a graphic

1. Export the graphic in the cuttleskin editor. The ZIP contains the SVG, the configuration
   (`*.config.json`), a README with the variables and, if used, images in `assets/`.
2. Unpack it into `config/www/cuttleskin/<name>/`. Home Assistant serves `www/` under `/local/`.
3. Add the card and enter the URLs of SVG and configuration.

```yaml
type: custom:cuttleskin-card
svg: /local/cuttleskin/speedometer/speedometer.svg
config: /local/cuttleskin/speedometer/speedometer.config.json
aspect_ratio: 1.5 # optional, width / height; default from the viewBox
variables:
  speed: sensor.car_speed # short form: just the entity
  doorFrontLeft:
    entity: cover.garage_door
    map: { open: true, closed: false } # map states to variable values
  fuel:
    entity: sensor.car
    attribute: fuel_level # attribute instead of the state
```

| Field          | Required | Meaning                                                                                        |
| -------------- | -------- | ---------------------------------------------------------------------------------------------- |
| `svg`          | yes      | URL of the SVG file                                                                            |
| `config`       | yes      | URL of the cuttleskin configuration (JSON)                                                     |
| `assets`       | no       | URL of the image folder (relative to the SVG); default: `assets/` next to the SVG              |
| `aspect_ratio` | no       | aspect ratio of the card area; default: from the `viewBox` of the graphic                      |
| `variables`    | no       | name of the cuttleskin variable → entity or `{ entity, attribute?, map?, formula?, history? }` |
| `actions`      | no       | element name of the graphic → actions on tap, hold and double tap                              |

Without `svg` and `config` (new card, preview in the card picker) the card shows the cuttleskin
logo and a hint.

The visual editor loads the configuration and offers an entity picker per variable, and the
history settings for time series. `attribute`, `map` and `formula` are only available in the code
editor; the visual editor keeps them.

### Converting values with `formula`

Every variable can convert its value before it is set. `x` is the value of the entity or
attribute, after `map`:

```yaml
variables:
  hour:
    entity: sensor.clock_hour
    formula: 'x / 24 * 100' # 12 o'clock → 50
  temperature:
    entity: sensor.living_room_temperature
    formula: 'clamp((x - 32) * 5 / 9, -20, 50)' # Fahrenheit → Celsius, limited
  brightness:
    entity: light.hallway
    attribute: brightness
    formula: 'round(x / 255 * 100)' # 0–255 → 0–100 %
```

| Allowed                        | Meaning                                                |
| ------------------------------ | ------------------------------------------------------ |
| `x`                            | the value; `on`/`true` counts as 1, `off`/`false` as 0 |
| numbers, `+ - * / %`, `()`     | arithmetic; `%` stays positive (`-1 % 12` = 11)        |
| `round(a)`, `round(a, n)`      | round, optionally to `n` decimals                      |
| `floor`, `ceil`, `abs`         | round down, round up, absolute value                   |
| `min(a, b, …)`, `max(a, b, …)` | smallest or largest value                              |
| `clamp(a, lo, hi)`             | limit `a` to the range `lo` to `hi`                    |

If the value is not a number (e.g. `unknown`) or the result is not finite, the graphic keeps its
last value. The formula is not evaluated as JavaScript; nothing beyond the table is possible.

### Actions on elements

Elements that the graphic reports events for (view **Events** in the cuttleskin editor) can run
Home Assistant actions, like the buttons of other cards. The card addresses them by their name in
the graphic, not by the SVG ID:

```yaml
actions:
  livingRoomLamp:
    entity: light.living_room
    tap_action:
      action: toggle
    hold_action:
      action: more-info
  garageDoor:
    tap_action:
      action: perform-action
      perform_action: cover.toggle
      target:
        entity_id: cover.garage
    double_tap_action:
      action: navigate
      navigation_path: /dashboard-garage
```

- `tap_action`, `hold_action` (pressed for half a second) and `double_tap_action` take the usual
  Home Assistant actions: `toggle`, `more-info`, `perform-action`, `navigate`, `url`, `none`.
- `entity` is used by actions without their own entity, e.g. `toggle` and `more-info`.
- Elements with an action show the hand cursor. A name without an element in the graphic is
  ignored; an element without a name in the graphic is addressed by its ID.
- The visual editor shows a section "Actions: <name>" per element, with the entity and the
  gestures whose events the graphic reports: `click` → tap, `pointerdown` → hold,
  `dblclick` → double tap.

### History for charts

A time series variable (`series`, the data of a chart) takes the history of its entity from the
Home Assistant recorder with `history`:

```yaml
variables:
  production:
    entity: sensor.pv_power
    history:
      window: 24h # time range up to now: e.g. 30m, 6h, 24h, 7d, 2w
      offset: 1d # optional: shift into the past, here yesterday
      source: auto # auto | states | statistics
      statistic: mean # statistics only: mean | min | max | sum | change
      period: hour # statistics only: 5minute | hour | day | week | month
    formula: x / 1000 # applies to every point
```

Short form: `history: 24h`. Only `window` is needed.

- **`source: auto`** (default): the raw history (every recorded value) up to 24 hours, the
  long-term statistics above. Entities without statistics (sensors without `state_class`) use the
  raw history, as far as the recorder keeps it (10 days by default).
- **`states`:** raw history. For a range ending now the curve follows new values as they arrive;
  the last value holds until now. With `offset` it is loaded once.
- **`statistics`:** long-term statistics, `mean` by default, hourly up to 7 days and daily above.
  For a range ending now they are fetched again every 5 minutes.
- The time range slides along; older points drop out, and the time axis shows exactly the range.
- `attribute`, `map` and `formula` apply to every point; what is not a number afterwards (also
  `unavailable`) becomes a gap. Statistics only use `formula`.
- `history` is ignored for other variable types. x/y curves (`xy`) are not supported by the card
  yet.
- The visual editor shows a section "History: <name>" per time series variable. Choosing only the
  entity gives the last 24 hours.

### Size and values

- The graphic is always zoomed to fit the card and fitted again on every size change.
- Numbers in states (`"21.5"`) are converted; `map` applies first, then `on` → `true` and
  `off` → `false`.
- `unavailable` and `unknown` are ignored; the graphic keeps its last value.
- Variables the graphic does not know are ignored.

## Limits

- Only elements with an entry under `actions` react to taps; the rest of the graphic is display
  only.
- The visual editor uses Home Assistant's internal `ha-form` element. If it is not available, use
  the code editor.

## Security

The graphic is inserted into the Home Assistant interface (inside the card's shadow DOM). The
runtime sanitizes every SVG first (`vendor/cuttleskin-runtime/src/document/sanitize.ts`):

- `<script>`, `<foreignObject>` and elements outside the SVG namespace are removed.
- Event handler attributes (`onload`, `onclick`, …) are removed.
- Links and image references keep only relative URLs, `http(s):`, `blob:` and image data URLs;
  `javascript:` and other schemes are dropped, also for image URLs set from entity states.
- SMIL animations that would set an event handler or a link are removed.

## Build from source

```sh
npm install
npm run build   # → dist/cuttleskin-ha-card.js
```

The card's source is in `src/`. The cuttleskin runtime is in `vendor/cuttleskin-runtime/` as
source, a copy of [cuttleskin-runtime](https://github.com/byteAgenten/cuttleskin-runtime). The
bundle is built from both without obfuscation.

## License

[MIT](LICENSE) © byteAgenten GmbH
