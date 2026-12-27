import { requireValid } from './validation.mjs';

const numeric = /^(0|[1-9][0-9]*)$/;
const label = /^[0-9A-Za-z-]+$/;
export function version(value, partial = false) {
  requireValid(typeof value === 'string', 'invalid version');
  const [core, ...rest] = value.split('-');
  const nums = core.split('.');
  requireValid(nums.length <= 3 && (nums.length === 3 || (partial && !rest.length)) &&
    nums.every(n => n.length <= 20 && numeric.test(n) && BigInt(n) < 2n ** 64n), 'invalid version');
  const pre = rest.length ? rest.join('-').split('.') : [];
  requireValid(pre.every(s => label.test(s) && !/^0[0-9]+$/.test(s)), 'invalid prerelease');
  return { core: nums.map(BigInt), pre };
}

function comparePre(a, b) {
  if (!a.length || !b.length) { return Math.sign(b.length - a.length); }
  for (let i = 0; i < Math.min(a.length, b.length); i++) {
    if (a[i] === b[i]) { continue; }
    const n = numeric.test(a[i]);
    if (n !== numeric.test(b[i])) { return n ? -1 : 1; }
    if (n && a[i].length !== b[i].length) { return a[i].length - b[i].length; }
    return a[i] < b[i] ? -1 : 1;
  }
  return a.length - b.length;
}

function matches(op, actual, bound) {
  const prefix = bound.core;
  const diff = prefix.findIndex((v, i) => actual.core[i] !== v);
  if (op === '^') {
    const i = prefix.findIndex(v => v !== 0n);
    if (diff !== -1 && diff < (i < 0 ? prefix.length : i + 1)) { return false; }
  }
  if (op === '~' && diff !== -1 && diff < 2) { return false; }
  const cmp = diff < 0 ? comparePre(actual.pre, bound.pre) : actual.core[diff] < prefix[diff] ? -1 : 1;
  if (op === '^') { return cmp >= 0 || (diff < 0 && prefix.length < 3); }
  if (op === '~') { return cmp >= 0; }
  if (cmp === 0) { return op.endsWith('='); }
  if (op === '=' || (diff < 0 && prefix.length < 3)) { return false; }
  return op.startsWith('>') ? cmp > 0 : cmp < 0;
}

export function requirement(text, pin) {
  requireValid(typeof text === 'string', 'registry requirements must be strings');
  const parts = text === '*' ? [] : text.split(',');
  requireValid(parts.length <= 32, 'too many version comparators');
  const actual = pin === undefined ? null : version(pin);
  let eligible = !actual?.pre.length;
  for (const part of parts) {
    const m = /^ *([<>]=?|[=~^])? *([0-9][0-9A-Za-z.-]*) *$/.exec(part);
    requireValid(m, 'invalid version requirement');
    const bound = version(m[2], true);
    if (actual) {
      requireValid(matches(m[1] ?? '^', actual, bound), 'unsatisfied tool dependency');
      if (bound.pre.length && bound.core.every((v, i) => actual.core[i] === v)) { eligible = true; }
    }
  }
  requireValid(eligible, 'prerelease not opted into');
}
