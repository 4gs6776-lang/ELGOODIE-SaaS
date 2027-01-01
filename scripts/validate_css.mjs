// GOODIE MEDHUB V2 — CSS + currency validation (4B-1)
// ---------------------------------------------------------------------
// 1. Parses every stylesheet in src/theme with postcss — the same parser
//    chain vite uses — and fails on any syntax error.
// 2. Warns about var() references that no stylesheet defines (possible
//    token typos). Runtime-injected variables are whitelisted.
// 3. Runs unit tests against the REAL money() source in
//    src/components/dashboard/hospital/widgets.jsx (extracted from the
//    file and evaluated verbatim — not a re-implementation), asserting:
//      null / undefined / NaN / Infinity / "" / "   "  →  "—"
//      0 / "0"                                          →  "₦0"
//      "1500" / 1500 / 1500.4 / " 2000 "                →  formatted ₦
// 4. Checks the import order in src/main.jsx: liquid-glass.css must sit
//    after hospital-dash.css and mobile.css must stay last.
//
// PORTABILITY: all paths derive from THIS FILE's location
// (project root = parent of scripts/), so it runs from any checkout:
//     node scripts/validate_css.mjs     (from anywhere)
//
// postcss is resolved from the project's own dependency tree (it ships
// with vite's dependency chain — no new dependency is introduced).
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const thisFile = fileURLToPath(import.meta.url);
// __dirname = .../scripts → project root is one level up. Works from any
// absolute install location (this repo, a CI runner, a different home dir).
const projectRoot = path.resolve(path.dirname(thisFile), '..');
const themeDir = path.join(projectRoot, 'src', 'theme');

function loadPostcss() {
  // Resolve relative to the PROJECT, not this script's own directory, so a
  // checkout without node_modules cannot silently pick up a foreign copy.
  const rootRequire = createRequire(path.join(projectRoot, 'package.json'));
  try {
    return rootRequire('postcss');
  } catch (_) { /* fall through to nested locations */ }
  try {
    return rootRequire(path.join(projectRoot, 'node_modules', 'vite', 'node_modules', 'postcss'));
  } catch (_) { /* try nothing else — report below */ }
  console.error(
    'ERROR: could not resolve postcss from the project dependency tree.\n' +
    'Run "npm install" in the project root first (postcss is already part\n' +
    'of the vite dependency chain — this script adds no dependency).'
  );
  process.exit(2);
}
const postcss = loadPostcss();

const themeFiles = fs.readdirSync(themeDir).filter((f) => f.endsWith('.css')).sort();

let failures = 0;
let warnings = 0;

// ---- 1. parse every stylesheet + collect custom properties -------------
const definedVars = new Map(); // name -> [files]
const usedVars = new Map();    // name -> [file:line]

for (const f of themeFiles) {
  const full = path.join(themeDir, f);
  const css = fs.readFileSync(full, 'utf8');
  let root;
  try {
    root = postcss.parse(css, { from: f });
  } catch (err) {
    console.error(`FAIL  ${f}: parse error → ${err.message}`);
    failures += 1;
    continue;
  }
  let rules = 0, decls = 0;
  root.walkRules(() => rules++);
  root.walkDecls((decl) => {
    decls += 1;
    const isDefinition = decl.prop.startsWith('--');
    const refs = [...decl.value.matchAll(/var\(\s*(--[\w-]+)/g)].map((m) => m[1]);
    if (isDefinition) {
      if (!definedVars.has(decl.prop)) definedVars.set(decl.prop, []);
      definedVars.get(decl.prop).push(f);
    }
    for (const r of refs) {
      if (!usedVars.has(r)) usedVars.set(r, []);
      usedVars.get(r).push(`${f}:${decl.source.start.line}`);
    }
  });
  console.log(`ok    ${f}: ${rules} rules, ${decls} declarations`);
}

// ---- 2. unknown var() references (warn — some are runtime-injected) ----
const RUNTIME_VARS = new Set([
  '--tone', '--bar', '--i', '--glass-tint',
  '--specular-offset', '--specular-stretch',
]);
for (const [name, sites] of [...usedVars].sort()) {
  if (!definedVars.has(name) && !RUNTIME_VARS.has(name)) {
    console.warn(`WARN  ${name} used at ${sites.length} site(s), never defined (first: ${sites[0]})`);
    warnings += 1;
  }
}

// ---- 3. money() unit tests against the real source ---------------------
const widgetsPath = path.join(projectRoot, 'src', 'components', 'dashboard', 'hospital', 'widgets.jsx');
const widgetsSrc = fs.readFileSync(widgetsPath, 'utf8');
const moneyMatch = widgetsSrc.match(/export const nf = new Intl\.NumberFormat\('en-NG'\)\n(?:(?!export const useCountUp)[\s\S])*?export const money = \(n\) => \{[\s\S]*?\n\}/);
if (!moneyMatch) {
  console.error('FAIL  could not locate money() in widgets.jsx — was it moved or renamed?');
  failures += 1;
} else {
  // Evaluate the exact shipped source (nf + money) inside a sandbox.
  const src = moneyMatch[0].replace(/export const /g, 'const ');
  let money;
  try {
    money = new Function(`${src}; return money;`)();
  } catch (err) {
    console.error(`FAIL  money() source failed to evaluate: ${err.message}`);
    failures += 1;
    money = null;
  }
  if (money) {
    const cases = [
      // [input, expected]
      [null, '—'], [undefined, '—'], [NaN, '—'], [Infinity, '—'], [-Infinity, '—'],
      ['', '—'], ['   ', '—'], ['\t', '—'],
      [0, '₦0'], ['0', '₦0'],
      ['1500', '₦1,500'], [1500, '₦1,500'], [1500.4, '₦1,500'], [' 2000 ', '₦2,000'],
      [1234567.89, '₦1,234,568'],
    ];
    for (const [input, expected] of cases) {
      let got;
      try { got = money(input); } catch (err) { got = `THREW: ${err.message}`; }
      if (got !== expected) {
        console.error(`FAIL  money(${JSON.stringify(input)}) → ${JSON.stringify(got)}, expected ${JSON.stringify(expected)}`);
        failures += 1;
      } else {
        console.log(`ok    money(${JSON.stringify(input)}) → ${JSON.stringify(got)}`);
      }
    }
  }
}

// ---- 4. import order in main.jsx ---------------------------------------
const mainPath = path.join(projectRoot, 'src', 'main.jsx');
const mainSrc = fs.readFileSync(mainPath, 'utf8');
const themeImports = [...mainSrc.matchAll(/import\s+'\.\/theme\/([\w-]+\.css)'/g)].map((m) => m[1]);
const idx = (name) => themeImports.indexOf(name);
const orderChecks = [
  ['liquid-glass.css after hospital-dash.css', idx('liquid-glass.css') > idx('hospital-dash.css') && idx('liquid-glass.css') > 0],
  ['liquid-glass.css before pagination.css', idx('liquid-glass.css') < idx('pagination.css')],
  ['mobile.css imported last', idx('mobile.css') === themeImports.length - 1],
];
for (const [label, ok] of orderChecks) {
  if (ok) console.log(`ok    main.jsx: ${label}`);
  else {
    console.error(`FAIL  main.jsx: ${label} (order: ${themeImports.join(' → ')})`);
    failures += 1;
  }
}

console.log('');
if (failures > 0) {
  console.error(`VALIDATION FAILED — ${failures} failure(s), ${warnings} warning(s)`);
  process.exit(1);
}
console.log(`VALIDATION PASSED — ${themeFiles.length} stylesheets parsed, money() tests green, import order correct (${warnings} warning(s))`);
