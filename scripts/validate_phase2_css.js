/* Phase 2 CSS validation: parse each modified stylesheet with postcss
   (same parser chain vite uses) and report rule counts + errors. */
const path = require('path');
const fs = require('fs');
const postcss = require(path.join('/home/z/my-project/_audit/ELGOODIE-SaaS-main/node_modules/postcss'));

const base = '/home/z/my-project/_audit/ELGOODIE-SaaS-main/src/theme';
const files = ['healthcare-ui.css', 'dashboard.css', 'components.css', 'premium-global.css', 'globals.css', 'glass.css', 'hospital-dash.css', 'performance-board.css', 'owner.css', 'billing.css', 'login-neo.css', 'handover.css', 'pagination.css', 'mobile.css'];

let fail = false;
for (const f of files) {
  const css = fs.readFileSync(path.join(base, f), 'utf8');
  try {
    const root = postcss.parse(css, { from: f });
    let rules = 0, decls = 0;
    root.walkRules(() => rules++);
    root.walkDecls(() => decls++);
    // brace balance sanity (postcss would throw anyway)
    const open = (css.match(/\{/g) || []).length;
    const close = (css.match(/\}/g) || []).length;
    const balanced = open === close;
    if (!balanced) fail = true;
    console.log(`${f}: OK — ${rules} rules, ${decls} declarations, braces ${open}/${close} ${balanced ? 'balanced' : 'UNBALANCED'}`);
  } catch (e) {
    fail = true;
    console.log(`${f}: SYNTAX ERROR — ${e.message}`);
  }
}

// Confirm the Phase 2 markers and that no pre-Phase-2 literals remain.
// Strip /* */ comments first so changelog notes don't false-positive.
// NOTE: --hd-* chart tones (healthcare-ui :48) and gold semantic chips
// (components .lab-*) are deliberately NOT Phase 2 scope (Phase 4).
const checks = [
  ['healthcare-ui.css', /#B9A7FF|#BFF5F7|#D5C9FF|linear-gradient\(180deg,#/, 0, 'old pastel/lavender literals'],
  ['healthcare-ui.css', /PHASE 2/g, 0, 'PHASE 2 comment markers'],
  ['dashboard.css', /rgba\(39,231,218|rgba\(0,212,199|rgba\(45,217,196/, 0, 'old cyan literals'],
  ['components.css', /rgba\(142,240,153|linear-gradient\(150deg,var\(--teal\),var\(--blue\)/, 0, 'old green/teal-blue literals'],
  ['premium-global.css', /rgba\(139,92,246/, 0, 'old violet literal'],
  ['performance-board.css', /rgba\(16,18,22|#101216|#BFF5F7|#D5C9FF/, 0, 'hero dark-ink/pastel literals'],
  ['owner.css', /#000000|rgba\(255,255,255,0\.(0|2)/, 0, 'unthemeable canvas + white-alpha surfaces'],
  ['billing.css', /#04211f/i, 0, 'off-system brand-fill ink'],
  ['login-neo.css', /#1565d8|#2563eb|#7c3aed|#b7791f|#007f95/, 0, 'old rainbow/blue literals'],
  // 4B-1 sweeps: glass.css literals consolidated to tokens; hd tone family re-tuned.
  ['glass.css', /#F3F6F8|#10223d|#b4c4dc|#f1f6fa|#183456|#536783|rgba\(0, 199, 199, 0\.85\)|rgba\(0, 166, 166, 0\.90\)|rgba\(0, 166, 166, 0\.40\)|rgba\(255, 255, 255, 0\.92\)|rgba\(255, 255, 255, 0\.96\)/, 0, 'pre-4B1 glass literals (C1/C2)'],
  ['healthcare-ui.css', /#7C93FF|#5EE7F2|#B79CFF|#F5C451|#5BE3B1|#FF8585/, 0, 'duplicate pastel hd tones (C3)'],
  ['hospital-dash.css', /#4169FF|#20D9E8|#9333EA|#F044B8|#34D399|#F87171|#F5C451|#3052E0|#0E8FA8|#7E22CE|#D6258F|#C98A0B|#0F9F6E|#DC2626/, 0, 'old saturated hd tones (C3)'],
];
for (const [f, re, expectedMax, label] of checks) {
  const raw = fs.readFileSync(path.join(base, f), 'utf8');
  const css = raw.replace(/\/\*[\s\S]*?\*\//g, '');
  const n = (label.includes('markers') ? (raw.match(re) || []).length : (css.match(re) || []).length);
  if (label.includes('markers')) {
    console.log(`${f}: PHASE 2 comment markers = ${n} ${n > 0 ? 'OK' : 'MISSING'}`);
    if (n === 0) fail = true;
  } else {
    console.log(`${f}: ${label} remaining = ${n} ${n <= expectedMax ? 'OK' : 'STILL PRESENT'}`);
    if (n > expectedMax) fail = true;
  }
}

// 4B-1 presence check: the additive glass token family must be defined in
// BOTH modes in globals.css and actually consumed by glass.css.
const gcssRaw = fs.readFileSync(path.join(base, 'globals.css'), 'utf8');
const glassRaw = fs.readFileSync(path.join(base, 'glass.css'), 'utf8');
const gcssNoComments = gcssRaw.replace(/\/\*[\s\S]*?\*\//g, '');
const defsDark = (gcssNoComments.match(/--glass-(card|card-sub|chip|line|line-soft|input|table|iconbtn|tip|sidebar|topbar|modal):/g) || []).length;
const glassNoComments = glassRaw.replace(/\/\*[\s\S]*?\*\//g, '');
const consumers = (glassNoComments.match(/var\(--glass-(card|card-sub|chip|line|line-soft|input|table|iconbtn|tip|sidebar|topbar|modal)\)/g) || []).length;
console.log(`4B-1 tokens: globals additive defs = ${defsDark} (need ≥24: 12 dark + 12 light), glass.css consumers = ${consumers} (need ≥10)`);
if (defsDark < 24 || consumers < 10) fail = true;

console.log(fail ? 'VALIDATION: FAIL' : 'VALIDATION: ALL PASS');
process.exit(fail ? 1 : 0);
