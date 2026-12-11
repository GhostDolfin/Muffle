#!/usr/bin/env node
// Builds a Firefox copy of Muffle in dist/firefox/.
//
// Chrome runs an extension's background code as a service worker, Firefox as
// a page with a list of scripts. Each browser warns about the other's way of
// declaring it, so manifest.json is Chrome's and this script writes Firefox's.
//
//   node tools/firefox.mjs
//   Firefox: about:debugging → This Firefox → Load Temporary Add-on… → dist/firefox/manifest.json
import { cpSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const out = join(root, 'dist', 'firefox');

rmSync(out, { recursive: true, force: true });
mkdirSync(out, { recursive: true });
for (const dir of ['icons', 'rules', 'src']) cpSync(join(root, dir), join(out, dir), { recursive: true });
mkdirSync(join(out, 'filters'));
cpSync(join(root, 'filters', 'catalog.json'), join(out, 'filters', 'catalog.json')); // the regional lists

const manifest = JSON.parse(readFileSync(join(root, 'manifest.json'), 'utf8'));
manifest.background = { scripts: ['src/shared/filter-compiler.js', 'src/background.js'] };
delete manifest.minimum_chrome_version;
// Firefox already gives every install its own random moz-extension:// address.
for (const entry of manifest.web_accessible_resources || []) delete entry.use_dynamic_url;
// Change the id to your own before signing it on addons.mozilla.org.
manifest.browser_specific_settings = { gecko: { id: 'muffle@localhost', strict_min_version: '128.0' } };
writeFileSync(join(out, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n');

console.log(`Firefox build written to ${out}`);
