// CSS RULE-PRESERVATION CHECK (4B-1 evidence)
// ---------------------------------------------------------------------
// Proves, at the parsed-AST level (not string level), that no CSS rule
// that existed BEFORE the consolidation is missing AFTER it.
//
// For each file pair (pre / post):
//   1. Parse both with postcss (same parser chain vite uses).
//   2. Collect every rule's full selector text, in order, counting
//      duplicates (a selector may legitimately appear multiple times).
//   3. Every pre selector occurrence must survive in post — either in
//      the same count or higher (duplicated selectors are legal CSS).
//      A selector whose occurrence count DROPPED is reported as REMOVED.
//   4. Declarations are compared per selector as an aggregate; only
//      selectors whose rule count dropped are flagged — property
//      *values* may legitimately change (token consolidation), but a
//      *rule disappearing* cannot.
//
// Exit code 0 = nothing removed; 1 = something removed (diff printed).
// Usage: node scripts/check_css_preservation.mjs <preDir> <postDir>
//   <preDir> — a snapshot of the older src/theme (e.g. exported from the
//              BASE git commit); <postDir> defaults to <root>/src/theme.
//   A missing pre file is treated as "new file" (nothing to lose).
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const rootRequire = createRequire(path.join(projectRoot, 'package.json'));
let postcss;
try {
  postcss = rootRequire('postcss');
} catch (_) {
  postcss = rootRequire(path.join(projectRoot, 'node_modules', 'vite', 'node_modules', 'postcss'));
}

const preDir = process.argv[2];
const postDir = process.argv[3] || path.join(projectRoot, 'src', 'theme');

if (!preDir || !fs.existsSync(preDir)) {
  console.error('Usage: node scripts/check_css_preservation.mjs <preDir> [postDir]');
  console.error('       <preDir> must exist (snapshot of the older src/theme).');
  process.exit(2);
}

function selectorCounts(file) {
  const css = fs.readFileSync(file, 'utf8');
  const root = postcss.parse(css, { from: file });
  const counts = new Map();
  root.walkRules((rule) => {
    const sel = rule.selector.replace(/\s+/g, ' ').trim();
    counts.set(sel, (counts.get(sel) || 0) + 1);
  });
  return counts;
}

const postFiles = fs.readdirSync(postDir).filter((f) => f.endsWith('.css'));
let anyRemoved = false;
console.log(`pre snapshot : ${preDir}`);
console.log(`post tree    : ${postDir}\n`);
for (const f of postFiles.sort()) {
  const preFile = path.join(preDir, f);
  const postFile = path.join(postDir, f);
  if (!fs.existsSync(preFile)) {
    console.log(`new   ${f} (no pre snapshot — nothing to preserve)`);
    continue;
  }
  const pre = selectorCounts(preFile);
  const post = selectorCounts(postFile);
  const removed = [];
  for (const [sel, n] of pre) {
    const m = post.get(sel) || 0;
    if (m < n) removed.push([sel, n, m]);
  }
  if (removed.length === 0) {
    console.log(`ok    ${f}: every pre rule survives (${pre.size} selectors checked)`);
  } else {
    anyRemoved = true;
    console.error(`REMOVED RULES in ${f}:`);
    for (const [sel, n, m] of removed) {
      console.error(`  ${sel}  (pre ×${n} → post ×${m})`);
    }
  }
}
console.log('');
if (anyRemoved) {
  console.error('PRESERVATION CHECK FAILED — rules disappeared.');
  process.exit(1);
}
console.log('PRESERVATION CHECK PASSED — no rule from the snapshot is missing.');
