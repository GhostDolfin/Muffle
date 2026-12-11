#!/usr/bin/env node
// Compiles the built-in lists (filters/*.txt) into the static rulesets the
// browser loads (rules/*.json). Run it after editing a list:
//
//   node tools/build.mjs
//
// Needs Node 18+. The extension itself has no build step: rules/ is committed.
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const require = createRequire(import.meta.url);
const { compile } = require(join(root, 'src/shared/filter-compiler.js'));
const manifest = JSON.parse(readFileSync(join(root, 'manifest.json'), 'utf8'));

const index = {};
let problems = 0;

for (const { id, path } of manifest.declarative_net_request.rule_resources) {
  const source = `filters/${id}.txt`;
  // One rule per domain (no merging) so the popup can name what it blocked.
  const out = compile(readFileSync(join(root, source), 'utf8'), { group: false });

  for (const s of out.skipped) {
    console.error(`${source}:${s.line}: ${s.reason}\n    ${s.text}`);
    problems++;
  }

  const rules = out.rules.map((rule, i) => ({ id: i + 1, ...rule }));
  for (const rule of rules) {
    const target = rule.action.redirect && rule.action.redirect.extensionPath;
    if (target && !existsSync(join(root, target))) {
      console.error(`${source}: redirect target ${target} does not exist`);
      problems++;
    }
  }

  writeFileSync(join(root, path), '[\n' + rules.map((r) => '  ' + JSON.stringify(r)).join(',\n') + '\n]\n');
  writeFileSync(join(root, `rules/${id}.cosmetic.json`), JSON.stringify(out.cosmetic, null, 1) + '\n');

  const selectors = out.cosmetic.hide.length + Object.values(out.cosmetic.hideOn).reduce((n, list) => n + list.length, 0);
  index[id] = { title: out.meta.title || id, rules: rules.length, selectors };
  console.log(`${id}: ${rules.length} network rules, ${selectors} element-hiding selectors`);
}

writeFileSync(join(root, 'rules/index.json'), JSON.stringify(index, null, 2) + '\n');

if (problems) {
  console.error(`\n${problems} problem(s) found`);
  process.exit(1);
}
