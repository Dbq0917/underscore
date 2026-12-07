// Child process for the four-process shared-cache verification.
// Configure via environment:
//   QUOTE_CACHE_DIR       shared disk cache directory
//   QUOTE_WORKER_ID       0..3
//   QUOTE_CALLS_PER_KEY  calls per agent parameter set (default 250)

import { SharedTemplateCache } from '../template-cache-shared.mjs';
import { AGENT_PROFILES, MASTER_TEMPLATE } from './quote-scenario.mjs';

const dir = process.env.QUOTE_CACHE_DIR;
const workerId = Number(process.env.QUOTE_WORKER_ID || 0);
const callsPerKey = Number(process.env.QUOTE_CALLS_PER_KEY || 250);

if (!dir) {
  console.error('QUOTE_CACHE_DIR is required');
  process.exit(2);
}

const cache = new SharedTemplateCache({ dir: dir, memoryMax: 64, diskMax: 64 });

// Every worker starts cold (its own in-memory LRU) and compiles the same four
// template+parameter identities. The first pass races across processes;
// later passes are in-memory hits within each worker.
for (var round = 0; round < callsPerKey; round += 1) {
  for (var i = 0; i < AGENT_PROFILES.length; i += 1) {
    cache.compile(MASTER_TEMPLATE, AGENT_PROFILES[i]);
  }
}

const snapshot = cache.snapshot();
console.log('RESULT ' + JSON.stringify({ workerId: workerId, pid: process.pid, snapshot: snapshot }));
