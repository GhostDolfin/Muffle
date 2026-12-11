# Muffle

A lightweight ad and tracker blocker for Chrome, Edge, Brave and Firefox, built on Manifest V3.

- Blocks requests to ad networks and trackers before they leave your computer
- Hides the empty ad slots left behind on pages
- Downloads EasyList on first run, and can subscribe to any other filter list
- 36 regional lists for sites in other languages, switched on to match your browser's languages
- Toolbar popup: switch it off for one site, see what was blocked on the page, hide anything by clicking on it
- Your own filters, in the same syntax as Adblock Plus and uBlock Origin

## Install

**Chrome, Edge or Brave**

1. Unzip the download.
2. Open `chrome://extensions` (or `edge://extensions`, `brave://extensions`).
3. Turn on **Developer mode**.
4. Click **Load unpacked** and choose the `muffle` folder (the one containing `manifest.json`).
5. Pin it: click the puzzle-piece icon in the toolbar, then the pin next to Muffle.

After editing any file, click the reload arrow on Muffle's card in `chrome://extensions`.

**Firefox 128 or later**

`manifest.json` is written for Chrome, so Firefox needs its own copy first.

1. Build it (needs Node 18 or later): `node tools/firefox.mjs`. The copy goes in `dist/firefox`.
2. Open `about:debugging#/runtime/this-firefox`.
3. Click **Load Temporary Add-on…** and choose `dist/firefox/manifest.json`.
4. Firefox asks for site access separately: open the Extensions menu (puzzle piece), click the gear next to Muffle, and allow it on all sites.

Temporary add-ons disappear when Firefox restarts. To keep it installed, change the ID in `tools/firefox.mjs` to
your own and sign the build through addons.mozilla.org.

## Using it

- The badge on the toolbar icon counts the requests blocked on the current page.
- Click the icon to see what was blocked, to pause Muffle on that site (the page reloads, and the icon turns grey),
  or to **Hide something on this page**: point at an element, click, adjust with Bigger or Smaller, then Hide.
- The settings page (sliders icon in the popup) has the built-in lists, filter list subscriptions, My filters and
  paused sites.

## Regional lists

EasyList is written for English-language sites. For other languages Muffle offers 36 community lists, from
Albanian to Vietnamese, under **Regional lists** on the settings page. When Muffle is installed it switches on
up to three of them to match the browser's languages (none for English); you can turn any of them on or off.

They are described in `filters/catalog.json`: each list's address, backup mirrors (used when the main address
fails), the languages and countries it covers, its homepage and its licence. Edit that file to add or change a
regional list; Muffle picks up the changes the next time it is installed or updated.

Many of these lists are GPL or Creative Commons share-alike, and some forbid commercial use, so Muffle never
bundles them in this repository: it downloads them on the user's computer, like EasyList. The `bundle` field in
the catalogue marks the few whose licence would allow shipping them (`ok`) for reference.

Lists made for uBlock Origin or AdGuard wrap some filters in `!#if … !#endif` blocks for particular platforms.
Muffle keeps the filters meant for its browser (Chrome or Firefox) and leaves out the rest.

## How it works

| Part | What it does |
| --- | --- |
| `rules/*.json` | Built-in lists, loaded by the browser as static `declarativeNetRequest` rulesets |
| `src/background.js` | Turns settings into dynamic rules (paused sites, My filters, subscribed lists), downloads lists, injects the hiding CSS, serves the popup and settings page |
| `src/shared/filter-compiler.js` | Compiles Adblock Plus / EasyList syntax into `declarativeNetRequest` rules and CSS selectors. Used by the extension and by the build script |
| `src/content/content.js` | Runs in every frame; asks for that site's hiding CSS, then reports the page's class names and ids so it gets only the generic rules that could match (see below) |
| `src/content/picker.js` | The element picker, injected only when you ask for it |
| `src/surrogates/` | Harmless stand-ins for Google Analytics and Tag Manager, so checkout buttons that wait for analytics still work |
| `filters/*.txt` | Source of the built-in lists |
| `filters/catalog.json` | The regional lists offered on the settings page |

Lists you add yourself must use an https:// address (plain http only works for lists on your own
computer), and anything over 30 MB is refused.

Hiding is done in two steps so pages stay fast. When a frame starts loading it gets the site's own
rules and the few generic ones every page needs (Muffle's built-in set, and list rules that don't
depend on a class or id). Then the page reports the class names and ids it contains, and gets only
the generic rules that need one of them. With EasyList, EasyPrivacy and Fanboy's Annoyances on,
the hiding CSS each frame of the test page gets went from 802 KB (about 41,000 rules) to 27 KB.
The merged rules are saved as one ready-made bundle, so the background starts quickly after the
browser puts it to sleep.

Chrome lets an extension add 30,000 dynamic rules. The compiler merges plain domain filters into a few large rules,
so EasyList takes roughly a third of that. The settings page shows how much is used. When a list doesn't fit, its
exceptions are kept and some blocking rules are dropped.

## Developing

Needs Node 18 or later. The extension itself has no build step.

```sh
npm run build    # after editing filters/*.txt: recompile rules/
npm run build:firefox  # write the Firefox copy to dist/firefox
npm test         # unit tests for the filter compiler
npm install && npx playwright install chromium
npm run test:e2e # loads the extension in Chromium and checks every feature against a local test site
npm run test:qa  # edge cases and security checks (26 of them)
npm run test:regional  # regional lists: language matching, mirror fallback, !#if blocks
npm run test:perf -- --lists <folder>  # page-load cost, list install speed, memory; pass a folder
                 # with easylist.txt, easyprivacy.txt and fanboy-annoyance.txt for real numbers
```

`python3 tools/make-icons.py` redraws the toolbar icons (needs Pillow).

## Not supported yet

- Filters that need code running in the page: uBlock-style scriptlets (`##+js(...)`), `:has-text()` and other
  procedural selectors. This is what YouTube and some anti-adblock walls need.
- Regular-expression filters, `$popup`, `$csp`, `$removeparam` and HTML filtering (`##^`, `$$`).

These lines are skipped, and the settings page reports how many were skipped for each list.

## Privacy

Muffle keeps no record of the pages you visit and sends nothing anywhere. Its only network requests download the
filter lists you switch on, directly from the people who maintain them.

## Licence

MIT: see `LICENSE`. The bundled DM Sans font has its own licence (below).

## Credits

DM Sans by Colophon Foundry, under the SIL Open Font License (`src/fonts/OFL.txt`). EasyList, EasyPrivacy,
Peter Lowe's list, Fanboy's Annoyances and the regional lists in `filters/catalog.json` belong to their
maintainers, under the licences listed there; Muffle downloads them, it doesn't bundle them.
