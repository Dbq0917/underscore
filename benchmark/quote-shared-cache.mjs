// Verifies the cross-process shared template cache required by the brief:
// four render processes point at the same cache directory and concurrently
// compile the same four template+parameter identities. The lock + atomic
// publication must converge on exactly one compilation per key cluster-wide;
// every other process fetches the published artifact from disk. A second wave
// of four fresh processes on the warm directory must compile nothing.
//
// It also runs a small in-process check of the disk tier's LRU cap.
//
// Run:  node benchmark/quote-shared-cache.mjs

import { spawn } from 'node:child_process';
import { mkdtempSync, readdirSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import SharedTemplateCache from '../template-cache-shared.mjs';
import { AGENT_PROFILES, MASTER_TEMPLATE } from './quote-scenario.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const workerPath = join(here, 'quote-shared-worker.mjs');
const WORKERS = 4;
const KEY_COUNT = AGENT_PROFILES.length;
const CALLS_PER_KEY = Number(process.env.QUOTE_CALLS_PER_KEY || 250);
const CALLS_PER_WORKER = CALLS_PER_KEY * KEY_COUNT;
const TOTAL_CALLS = WORKERS * CALLS_PER_WORKER;

function runPhase(name, dir) {
  return new Promise(function(resolve, reject) {
    const results = [];
    let remaining = WORKERS;
    for (let workerId = 0; workerId < WORKERS; workerId += 1) {
      const child = spawn(process.execPath, [workerPath], {
        env: Object.assign({}, process.env, {
          QUOTE_CACHE_DIR: dir,
          QUOTE_WORKER_ID: String(workerId),
          QUOTE_CALLS_PER_KEY: String(CALLS_PER_KEY)
        }),
        stdio: ['ignore', 'pipe', 'pipe']
      });
      let stdout = '';
      let stderr = '';
      child.stdout.on('data', function(chunk) { stdout += chunk; });
      child.stderr.on('data', function(chunk) { stderr += chunk; });
      child.on('error', reject);
      child.on('exit', function(code) {
        if (code !== 0) {
          reject(new Error(name + ': worker ' + workerId + ' exited with ' + code + '\n' + stderr));
          return;
        }
        const line = stdout.split('\n').find(function(candidate) {
          return candidate.indexOf('RESULT ') === 0;
        });
        if (!line) {
          reject(new Error(name + ': worker ' + workerId + ' produced no RESULT line.\nstdout=' + stdout + '\nstderr=' + stderr));
          return;
        }
        results.push(JSON.parse(line.slice('RESULT '.length)));
        remaining -= 1;
        if (remaining === 0) resolve(results);
      });
    }
  });
}

function aggregate(results) {
  const totals = { memoryHits: 0, diskHits: 0, compiles: 0, lockWaits: 0, lockTimeouts: 0, diskEvictions: 0 };
  results.forEach(function(result) {
    const stats = result.snapshot.stats;
    Object.keys(totals).forEach(function(key) {
      totals[key] += stats[key] || 0;
    });
  });
  return totals;
}

const errors = [];
const cacheDir = mkdtempSync(join(tmpdir(), 'underscore-quote-cache-'));
console.log('Shared cache directory: ' + cacheDir);
console.log('Workers: ' + WORKERS + ' | keys: ' + KEY_COUNT + ' | calls per worker: ' + CALLS_PER_WORKER);

const coldResults = await runPhase('cold', cacheDir);
const coldTotals = aggregate(coldResults);
console.log('');
console.log('Cold concurrent phase (four processes, empty cache):');
coldResults
  .slice()
  .sort(function(a, b) { return a.workerId - b.workerId; })
  .forEach(function(result) {
    console.log('  worker ' + result.workerId + ' pid ' + result.pid + ' ' + JSON.stringify(result.snapshot.stats) +
      ' diskFiles=' + result.snapshot.diskFiles);
  });
console.log('  totals: ' + JSON.stringify(coldTotals));

const warmResults = await runPhase('warm', cacheDir);
const warmTotals = aggregate(warmResults);
console.log('');
console.log('Warm phase (four fresh processes, shared directory populated):');
console.log('  totals: ' + JSON.stringify(warmTotals));

const artifactFiles = readdirSync(cacheDir).filter(function(name) {
  return name.charAt(0) !== '.' && name.slice(-5) === '.json';
});
console.log('  artifact files on disk: ' + artifactFiles.length);

// Cluster-wide convergence: exactly one raw compilation per identity.
if (coldTotals.compiles !== KEY_COUNT) {
  errors.push('cold phase cluster compiles=' + coldTotals.compiles + ', expected ' + KEY_COUNT + ' (one per key)');
}
if (coldTotals.lockTimeouts !== 0) {
  errors.push('cold phase had ' + coldTotals.lockTimeouts + ' lock timeouts');
}
const expectedColdDiskHits = (WORKERS - 1) * KEY_COUNT;
if (coldTotals.diskHits !== expectedColdDiskHits) {
  errors.push('cold diskHits=' + coldTotals.diskHits + ', expected ' + expectedColdDiskHits +
    ' (one fetch per non-winning process per key)');
}
const expectedColdMemoryHits = TOTAL_CALLS - KEY_COUNT - expectedColdDiskHits;
if (coldTotals.memoryHits !== expectedColdMemoryHits) {
  errors.push('cold memoryHits=' + coldTotals.memoryHits + ', expected ' + expectedColdMemoryHits);
}
if (artifactFiles.length !== KEY_COUNT) {
  errors.push('disk artifact count=' + artifactFiles.length + ', expected ' + KEY_COUNT);
}

// Warm wave: every process starts with empty memory, so each key is fetched
// from disk once per process and nothing is compiled.
if (warmTotals.compiles !== 0) {
  errors.push('warm phase compiles=' + warmTotals.compiles + ', expected 0');
}
const expectedWarmDiskHits = WORKERS * KEY_COUNT;
if (warmTotals.diskHits !== expectedWarmDiskHits) {
  errors.push('warm diskHits=' + warmTotals.diskHits + ', expected ' + expectedWarmDiskHits);
}
if (warmTotals.memoryHits !== TOTAL_CALLS - expectedWarmDiskHits) {
  errors.push('warm memoryHits=' + warmTotals.memoryHits + ', expected ' + (TOTAL_CALLS - expectedWarmDiskHits));
}

// Disk-tier LRU cap: cap 3, five distinct template identities -> oldest two
// artifacts must be evicted.
const lruDir = mkdtempSync(join(tmpdir(), 'underscore-quote-disk-lru-'));
const lruCache = new SharedTemplateCache({ dir: lruDir, diskMax: 3, memoryMax: 8 });
for (var templateIndex = 0; templateIndex < 5; templateIndex += 1) {
  lruCache.compile('LRU-TEMPLATE-' + templateIndex, AGENT_PROFILES[0]);
}
const survivors = readdirSync(lruDir)
  .filter(function(name) { return name.charAt(0) !== '.' && name.slice(-5) === '.json'; })
  .map(function(name) {
    return JSON.parse(readFileSync(join(lruDir, name), 'utf8')).text;
  })
  .sort();
console.log('');
console.log('Disk LRU self-check survivors (cap 3 after 5 inserts): ' + JSON.stringify(survivors));
if (survivors.length !== 3 || survivors[0] !== 'LRU-TEMPLATE-2' || survivors[2] !== 'LRU-TEMPLATE-4') {
  errors.push('disk LRU eviction produced wrong survivors: ' + JSON.stringify(survivors));
}

// A brand-new cache instance over the capped directory must fetch a surviving
// artifact from disk instead of recompiling.
const secondInstance = new SharedTemplateCache({ dir: lruDir, diskMax: 3, memoryMax: 8 });
secondInstance.compile('LRU-TEMPLATE-4', AGENT_PROFILES[0]);
if (secondInstance.snapshot().stats.diskHits !== 1 || secondInstance.snapshot().stats.compiles !== 0) {
  errors.push('new instance did not disk-fetch surviving artifact: ' + JSON.stringify(secondInstance.snapshot().stats));
}

console.log('');
if (errors.length) {
  console.error('FAILED with ' + errors.length + ' issue(s):');
  errors.forEach(function(message) { console.error('  - ' + message); });
  process.exit(1);
}
console.log('PASS: four processes share one cache; first writer publishes, others fetch;');
console.log('      cold cluster compiles = ' + KEY_COUNT + '; warm compiles = 0; disk LRU evicts oldest.');
console.log('Cache retained at: ' + cacheDir);
