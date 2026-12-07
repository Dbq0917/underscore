// Cross-process shared compiled-template cache (Node.js only).
//
// The in-memory `TemplateCache` inside each render process cannot be shared
// between the four rendering processes. This layer adds a disk-backed tier
// that all processes point at the same cache directory:
//
//   process A miss -> compile -> atomically publish `<hash>.json`
//   process B miss -> find the artifact on disk -> revive the compiled
//                     function via `new Function` (no template re-compile)
//
// A per-key lock file (`<hash>.lock`, exclusive create) plus a double-check
// after acquiring it makes concurrent processes converge on a single
// compilation per key cluster-wide. Artifacts are published via temp file +
// atomic rename, so readers never observe a half-written file.
//
// The disk tier has a hard capacity and an explicit LRU order index
// (`.lru-index.json`) guarded by its own lock, so eviction is deterministic
// and does not depend on filesystem atime granularity (which is coarse or
// coalesced in some sandboxes). Every disk hit refreshes the entry's
// position in the shared index, so "least recently touched" is enforced
// across all processes.
//
// Usage:
//   import { SharedTemplateCache } from './template-cache-shared.mjs';
//   const cache = new SharedTemplateCache({ dir: '/var/cache/quote-templates' });
//   const render = cache.compile(masterTemplate, agentParameters);

import {
  mkdirSync,
  existsSync,
  readFileSync,
  writeFileSync,
  renameSync,
  unlinkSync,
  readdirSync,
  statSync,
  openSync,
  closeSync,
  writeSync
} from 'node:fs';
import { join, basename } from 'node:path';
import { createHash } from 'node:crypto';
import { cacheSettingsKey, LRUCache } from './modules/templateCache.js';
import compileTemplate from './modules/_templateCompiler.js';
import _ from './modules/index-default.js';

const ARTIFACT_VERSION = 1;
const INDEX_NAME = '.lru-index.json';
const INDEX_LOCK_NAME = '.lru-index.lock';
const DEFAULT_MEMORY_MAX = 128;
const DEFAULT_DISK_MAX = 256;
const DEFAULT_LOCK_TIMEOUT_MS = 10000;
const DEFAULT_POLL_MS = 2;
const STALE_LOCK_MS = 30000;

var tempSequence = 0;

function sha256(text) {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

// Block the current (synchronous) call stack for `ms` without a child
// process. Atomics.wait on a shared int32 is the standard synchronous sleep
// available in Node's main thread.
function sleepSync(ms) {
  var buffer = new SharedArrayBuffer(4);
  Atomics.wait(new Int32Array(buffer), 0, 0, ms);
}

function tryCreateLock(lockPath) {
  try {
    var fd = openSync(lockPath, 'wx');
    try {
      writeSync(fd, String(process.pid) + '\n' + Date.now() + '\n');
    } catch (e) { /* lock metadata is best-effort */ }
    closeSync(fd);
    return true;
  } catch (error) {
    if (error && error.code === 'EEXIST') return false;
    throw error;
  }
}

function releaseLock(lockPath) {
  try { unlinkSync(lockPath); } catch (e) { /* already gone */ }
}

function lockAgeMs(lockPath) {
  try { return Date.now() - statSync(lockPath).mtimeMs; }
  catch (e) { return 0; }
}

// Run `fn` while holding an exclusive file lock, waiting for a holder that
// is finishing a short critical section. Used for the shared LRU index.
function withFileLock(lockPath, timeoutMs, pollMs, fn) {
  if (tryCreateLock(lockPath)) {
    try { return fn(); } finally { releaseLock(lockPath); }
  }
  var deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    sleepSync(pollMs);
    if (!existsSync(lockPath) && tryCreateLock(lockPath)) {
      try { return fn(); } finally { releaseLock(lockPath); }
    }
    if (lockAgeMs(lockPath) > STALE_LOCK_MS) {
      releaseLock(lockPath);
      if (tryCreateLock(lockPath)) {
        try { return fn(); } finally { releaseLock(lockPath); }
      }
    }
  }
  // Coordination timed out: perform the best-effort mutation without the
  // lock rather than blocking rendering.
  return fn();
}

function readArtifact(filePath) {
  try {
    var record = JSON.parse(readFileSync(filePath, 'utf8'));
    if (!record || record.v !== ARTIFACT_VERSION || typeof record.source !== 'string') {
      return null;
    }
    return record;
  } catch (e) {
    return null;
  }
}

function publishFile(filePath, payload) {
  var tempPath = filePath + '.tmp-' + process.pid + '-' + (++tempSequence);
  writeFileSync(tempPath, payload, 'utf8');
  renameSync(tempPath, filePath);
}

// Rebuild a callable template from a persisted compiled source. This is the
// cross-process "fetch": the expensive parse/source-generation never repeats,
// only the final `new Function` evaluation runs in the receiving process.
function reviveArtifact(record, underscore) {
  var source = record.source;
  var bodyStart = source.indexOf('{');
  var bodyEnd = source.lastIndexOf('}');
  var body = source.slice(bodyStart + 1, bodyEnd);
  var argument = record.argument || 'obj';
  var render = new Function(argument, '_', body);
  var compiled = function(data) {
    return render.call(this, data, underscore);
  };
  compiled.source = source;
  compiled.argument = argument;
  return compiled;
}

export function SharedTemplateCache(options) {
  options = options || {};
  this.dir = options.dir;
  if (!this.dir) throw new Error('SharedTemplateCache requires a `dir` cache directory');
  mkdirSync(this.dir, { recursive: true });
  this.memoryMax = options.memoryMax || DEFAULT_MEMORY_MAX;
  this.diskMax = options.diskMax || DEFAULT_DISK_MAX;
  this.lockTimeoutMs = options.lockTimeoutMs || DEFAULT_LOCK_TIMEOUT_MS;
  this.pollMs = options.pollMs || DEFAULT_POLL_MS;
  this.memory = new LRUCache(this.memoryMax);
  this.indexPath = join(this.dir, INDEX_NAME);
  this.indexLockPath = join(this.dir, INDEX_LOCK_NAME);
  this.stats = {
    memoryHits: 0,
    diskHits: 0,
    compiles: 0,
    lockWaits: 0,
    lockTimeouts: 0,
    diskEvictions: 0
  };
}

SharedTemplateCache.prototype._hashFor = function(identity) {
  return sha256(identity);
};

SharedTemplateCache.prototype._artifactPath = function(hash) {
  return join(this.dir, hash + '.json');
};

// Read the shared LRU order. `order` is oldest hash first, newest last.
// If the index is missing (first use, or an externally cleaned directory),
// rebuild it from the artifact files present on disk.
SharedTemplateCache.prototype._readIndex = function() {
  try {
    var index = JSON.parse(readFileSync(this.indexPath, 'utf8'));
    if (index && Array.isArray(index.order)) return index.order;
  } catch (e) { /* rebuild below */ }
  var order = [];
  try {
    readdirSync(this.dir).forEach(function(name) {
      if (name.slice(-5) === '.json' && name.charAt(0) !== '.') {
        order.push(basename(name, '.json'));
      }
    });
  } catch (e) { /* empty dir */ }
  return order;
};

SharedTemplateCache.prototype._writeIndex = function(order) {
  publishFile(this.indexPath, JSON.stringify({ v: 1, order: order }));
};

// Insert a newly published hash as most-recent and evict oldest entries past
// the disk capacity. Runs under the global index lock so concurrent processes
// never lose an eviction or corrupt the order.
SharedTemplateCache.prototype._notePublished = function(hash) {
  var self = this;
  withFileLock(this.indexLockPath, this.lockTimeoutMs, this.pollMs, function() {
    var order = self._readIndex().filter(function(existing) { return existing !== hash; });
    order.push(hash);
    while (order.length > self.diskMax) {
      var oldest = order.shift();
      try {
        unlinkSync(self._artifactPath(oldest));
        self.stats.diskEvictions += 1;
      } catch (e) { /* artifact already removed */ }
    }
    self._writeIndex(order);
  });
};

// Refresh recency after a disk hit.
SharedTemplateCache.prototype._noteTouched = function(hash) {
  var self = this;
  withFileLock(this.indexLockPath, this.lockTimeoutMs, this.pollMs, function() {
    var order = self._readIndex();
    if (order[order.length - 1] === hash) return;
    var next = order.filter(function(existing) { return existing !== hash; });
    next.push(hash);
    self._writeIndex(next);
  });
};

SharedTemplateCache.prototype._diskHit = function(key, hash, record) {
  var compiled = reviveArtifact(record, _);
  this.memory.set(key, compiled);
  this.stats.diskHits += 1;
  this._noteTouched(hash);
  return compiled;
};

SharedTemplateCache.prototype._compileAndPublish = function(key, hash, text, settings, oldSettings) {
  var compiled = compileTemplate(text, settings, oldSettings);
  var record = {
    v: ARTIFACT_VERSION,
    key: key,
    text: text,
    argument: compiled.argument || 'obj',
    source: compiled.source
  };
  publishFile(this._artifactPath(hash), JSON.stringify(record));
  this.memory.set(key, compiled);
  this.stats.compiles += 1;
  this._notePublished(hash);
  return compiled;
};

// Compile `text` with `settings`, sharing the result with every process using
// the same `dir`. Returns the compiled template function.
SharedTemplateCache.prototype.compile = function(text, settings, oldSettings) {
  var settingsKey = cacheSettingsKey(settings, oldSettings);
  // The template text is part of the identity even when settings match.
  var identity = text + '\u0000' + settingsKey;
  var hash = this._hashFor(identity);
  var filePath = this._artifactPath(hash);
  var lockPath = filePath + '.lock';

  var cachedInMemory = this.memory.get(identity);
  if (cachedInMemory !== undefined) {
    this.stats.memoryHits += 1;
    return cachedInMemory;
  }

  var record = readArtifact(filePath);
  if (record) {
    return this._diskHit(identity, hash, record);
  }

  if (tryCreateLock(lockPath)) {
    try {
      // Double-check: a previous lock holder may have published while we
      // were acquiring the exclusive lock.
      record = readArtifact(filePath);
      if (record) return this._diskHit(identity, hash, record);
      return this._compileAndPublish(identity, hash, text, settings, oldSettings);
    } finally {
      releaseLock(lockPath);
    }
  }

  // Another process holds the key lock. Wait for its published artifact.
  var deadline = Date.now() + this.lockTimeoutMs;
  while (Date.now() < deadline) {
    sleepSync(this.pollMs);
    record = readArtifact(filePath);
    if (record) {
      this.stats.lockWaits += 1;
      return this._diskHit(identity, hash, record);
    }
    if (lockAgeMs(lockPath) > STALE_LOCK_MS) {
      releaseLock(lockPath);
      if (tryCreateLock(lockPath)) {
        try {
          record = readArtifact(filePath);
          if (record) return this._diskHit(identity, hash, record);
          return this._compileAndPublish(identity, hash, text, settings, oldSettings);
        } finally {
          releaseLock(lockPath);
        }
      }
    }
  }

  // Coordination timed out (e.g. a crashed holder without a stale lock yet):
  // preserve availability by compiling locally and publishing atomically.
  this.stats.lockTimeouts += 1;
  return this._compileAndPublish(identity, hash, text, settings, oldSettings);
};

SharedTemplateCache.prototype.clearMemory = function() {
  this.memory.clear();
};

SharedTemplateCache.prototype.diskSize = function() {
  try {
    return readdirSync(this.dir).filter(function(name) {
      return name.charAt(0) !== '.' && name.slice(-5) === '.json';
    }).length;
  } catch (e) {
    return 0;
  }
};

SharedTemplateCache.prototype.snapshot = function() {
  return {
    dir: this.dir,
    memorySize: this.memory.size,
    diskFiles: this.diskSize(),
    memoryMax: this.memoryMax,
    diskMax: this.diskMax,
    stats: this.stats
  };
};

export default SharedTemplateCache;
