// Reproduces the quotation-page workload from the task brief:
//   40,000 quotations, one master template, 4 agent parameter sets with
//   different field names / currency / separators.
//
// Three measurements are reported:
//   1. baseline      : the raw compiler on every request (the old behaviour,
//                      ~0.31 s / 7.8 µs in the brief's environment).
//   2. cached stable  : `_.template` with the four long-lived agent config
//                      objects reused (the production hot path; the cache
//                      compiles each set once and reuses the function).
//   3. canonical order: a worst case where every request carries a fresh
//                      parameter object with shuffled key order; the
//                      order-independent key must still collapse all
//                      permutations of an agent onto one entry.
//
// Run:  node benchmark/quote-cache.bench.mjs

import { performance } from 'node:perf_hooks';
import {
  template,
  compileTemplate,
  clearTemplateCache,
  templateCacheStats
} from '../modules/index-all.js';
import {
  COMPILE_COUNT,
  AGENT_PROFILES,
  buildRequests,
  MASTER_TEMPLATE,
  sampleData
} from './quote-scenario.mjs';

const TARGET_MS = Number(process.env.BENCH_TARGET_MS || 90);
const ROUNDS = 3;

function timeRounds(run) {
  const samples = [];
  for (let round = 0; round < ROUNDS; round += 1) {
    const start = performance.now();
    run(round);
    samples.push(performance.now() - start);
  }
  const sorted = samples.slice().sort(function(a, b) { return a - b; });
  return { samples: samples, min: sorted[0], median: sorted[Math.floor(sorted.length / 2)] };
}

function ms(value) { return value.toFixed(2) + ' ms'; }
function usPerCall(totalMs, count) { return (totalMs * 1000 / count).toFixed(2) + ' µs/call'; }

// 40k requests over the four stable agent configuration objects.
const stableRequests = new Array(COMPILE_COUNT);
for (var i = 0; i < COMPILE_COUNT; i += 1) {
  stableRequests[i] = { text: MASTER_TEMPLATE, params: AGENT_PROFILES[i % AGENT_PROFILES.length] };
}

// 40k requests with a freshly built, key-order-shuffled parameter object each.
// One independent request set per measured round so the WeakMap key memo can
// not turn the adversarial order-shuffle case into a warm-object case.
const shuffledRoundRequests = [];
for (var r = 0; r < ROUNDS; r += 1) {
  shuffledRoundRequests.push(buildRequests(COMPILE_COUNT));
}

// Correctness: every agent's cached template renders its own currency and
// grouping conventions, and cached output matches raw compilation.
const failures = [];
AGENT_PROFILES.forEach(function(profile) {
  const cachedFn = template(MASTER_TEMPLATE, profile);
  const rawFn = compileTemplate(MASTER_TEMPLATE, profile);
  const data = sampleData(profile);
  if (cachedFn(data) !== rawFn(data)) {
    failures.push(profile.agentId + ': cached output differs from raw compiler');
  }
  const expectedTotal = profile.currencySymbol + '1,234,567'
    .replace(/,/g, profile.thousandsSeparator) + profile.decimalSeparator + '89';
  if (cachedFn(data).indexOf(expectedTotal) === -1) {
    failures.push(profile.agentId + ': missing expected total "' + expectedTotal + '"');
  }
});
clearTemplateCache();

const baseline = timeRounds(function() {
  for (var i = 0; i < stableRequests.length; i += 1) {
    var req = stableRequests[i];
    compileTemplate(req.text, req.params);
  }
});

var stableStats = null;
const cachedStable = timeRounds(function(round) {
  clearTemplateCache();
  for (var i = 0; i < stableRequests.length; i += 1) {
    var req = stableRequests[i];
    template(req.text, req.params);
  }
  if (round === ROUNDS - 1) stableStats = templateCacheStats();
});

var shuffledStats = null;
const cachedShuffled = timeRounds(function(round) {
  clearTemplateCache();
  var roundRequests = shuffledRoundRequests[round];
  for (var i = 0; i < roundRequests.length; i += 1) {
    var req = roundRequests[i];
    template(req.text, req.params);
  }
  if (round === ROUNDS - 1) shuffledStats = templateCacheStats();
});

const speedup = baseline.min / cachedStable.min;

console.log('');
console.log('Quotation template compilation benchmark');
console.log('  requests: ' + COMPILE_COUNT + ' | agent parameter sets: ' + AGENT_PROFILES.length);
console.log('');
console.log('  baseline  raw compile every request:');
console.log('    best   ' + ms(baseline.min) + '  (' + usPerCall(baseline.min, COMPILE_COUNT) + ')');
console.log('    median ' + ms(baseline.median));
console.log('  cached    stable agent params reused:');
console.log('    best   ' + ms(cachedStable.min) + '  (' + usPerCall(cachedStable.min, COMPILE_COUNT) + ')');
console.log('    median ' + ms(cachedStable.median));
console.log('    stats  ' + JSON.stringify(stableStats));
console.log('  canonical fresh params with shuffled key order:');
console.log('    best   ' + ms(cachedShuffled.min) + '  (' + usPerCall(cachedShuffled.min, COMPILE_COUNT) + ')');
console.log('    median ' + ms(cachedShuffled.median));
console.log('    stats  ' + JSON.stringify(shuffledStats));
console.log('');
console.log('  speedup (baseline best / cached-stable best): ' + speedup.toFixed(2) + 'x');
console.log('  target: cached-stable best around 70 ms (gate ' + TARGET_MS + ' ms)');
console.log('');

if (failures.length) {
  failures.forEach(function(message) { console.error('  FAIL ' + message); });
  process.exit(1);
}
if (stableStats.compiles !== AGENT_PROFILES.length || stableStats.hits !== COMPILE_COUNT - AGENT_PROFILES.length) {
  console.error('  FAIL stable run should compile once per agent and hit the rest: ' + JSON.stringify(stableStats));
  process.exit(1);
}
// The stats captured on the last (fresh-object) round must still collapse.
if (shuffledStats.compiles !== AGENT_PROFILES.length || shuffledStats.hits !== COMPILE_COUNT - AGENT_PROFILES.length) {
  console.error('  FAIL shuffled-order params must collapse to ' + AGENT_PROFILES.length + ' canonical sets, got compiles=' +
    shuffledStats.compiles + ' hits=' + shuffledStats.hits);
  process.exit(1);
}
if (cachedStable.min > TARGET_MS) {
  console.error('  FAIL cached-stable best ' + ms(cachedStable.min) + ' exceeds gate ' + TARGET_MS + ' ms');
  process.exit(1);
}

console.log('  PASS rendering correctness, order-independent canonical collapse and perf gate');
console.log('');
