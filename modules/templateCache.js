import compileTemplate from './_templateCompiler.js';
import _ from './underscore.js';
import './templateSettings.js';

// Bounded compilation index for `_.template`.
//
// A quotation page compiles the same master template over and over with a
// small set of per-agent parameter sets (field names, currency, thousands
// separator, delimiters, data variable). Compilation is the expensive part,
// so the compiled function is kept in an index keyed by the template text
// together with the *resolved* settings. The settings key is canonicalized:
// object keys are sorted, so `{a: 1, b: 2}` and `{b: 2, a: 1}` resolve to the
// same entry. The index has a hard capacity and evicts the least recently
// touched entry first, so a burst of novel parameter sets can never grow it
// without limit.

var objectToString = Object.prototype.toString;

// Default number of distinct (template, settings) pairs kept per process.
export var DEFAULT_TEMPLATE_CACHE_MAX = 500;

// Stable ids for function values so two references to the same function
// share a key while distinct functions do not collide.
var functionIds = new WeakMap();
var functionIdSequence = 0;

function functionKey(fn) {
  var id = functionIds.get(fn);
  if (id === undefined) {
    id = ++functionIdSequence;
    functionIds.set(fn, id);
  }
  return 'f#' + id;
}

// Deterministic canonical encoding. Object keys are emitted in sorted order,
// which makes key insertion order irrelevant. Short type tags keep values of
// different types (number `1` vs string `"1"`, null vs undefined, ...) from
// colliding. The output is only used as an index key / cache fingerprint,
// never parsed back.
function encode(value, seen) {
  if (value === null) return 'null';
  var type = typeof value;
  if (type === 'string') return 's' + JSON.stringify(value);
  if (type === 'number') return 'n' + value;
  if (type === 'boolean') return value ? 'b1' : 'b0';
  if (type === 'undefined') return 'u';
  if (type === 'bigint') return 'bi' + value;
  if (type === 'symbol') return 'sy' + String(value);
  if (type === 'function') return functionKey(value);

  var tag = objectToString.call(value);
  if (tag === '[object RegExp]') {
    return 'r' + JSON.stringify(value.source + '/' + value.flags);
  }
  if (tag === '[object Date]') {
    return 'd' + value.getTime();
  }
  if (Array.isArray(value)) {
    var arrayParts = ['a['];
    for (var a = 0; a < value.length; a += 1) {
      if (a > 0) arrayParts.push(',');
      arrayParts.push(encode(value[a], seen));
    }
    arrayParts.push(']');
    return arrayParts.join('');
  }

  if (!seen) seen = new WeakMap();
  if (seen.has(value)) return '[circular]';
  seen.set(value, true);

  var keys = Object.keys(value).sort();
  var parts = [];
  for (var k = 0; k < keys.length; k += 1) {
    var key = keys[k];
    parts.push(JSON.stringify(key) + ':' + encode(value[key], seen));
  }
  seen.delete(value);
  return 'o{' + parts.join(',') + '}';
}

// Canonical, order-independent key for a JSON-like parameter/settings value.
export function stableKey(value) {
  return encode(value, null);
}

// Fast canonical key for the compilation hot path. It recursively rebuilds
// plain data with object keys inserted in sorted order and lets the native
// JSON serializer do the final encoding, which is substantially faster than
// a hand-built tagged string. RegExp/Date values are represented by tagged
// wrapper arrays; callers pass template settings (plain config plus the
// three delimiter regexes), so this covers every value the compiler reads.
function sortCanonical(value) {
  if (value === null || typeof value !== 'object') return value;
  var tag = objectToString.call(value);
  if (tag === '[object RegExp]') return ['@re', value.source, value.flags];
  if (tag === '[object Date]') return ['@date', value.getTime()];
  if (Array.isArray(value)) {
    var array = new Array(value.length);
    for (var i = 0; i < value.length; i += 1) array[i] = sortCanonical(value[i]);
    return array;
  }
  var keys = Object.keys(value).sort();
  var sorted = {};
  for (var k = 0; k < keys.length; k += 1) {
    sorted[keys[k]] = sortCanonical(value[keys[k]]);
  }
  return sorted;
}

export function canonicalKey(value) {
  return JSON.stringify(sortCanonical(value));
}

// Cheap fingerprint of the live global `_.templateSettings` compile fields.
// The compiler only reads the regex `.source` (it builds a fresh global
// matcher) and the bare `variable` name, so concatenating those captures
// every compile-affecting change without re-canonicalizing on every call.
// Reading the live `_.templateSettings` each time also notices whole-object
// reassignment performed by callers and tests.
function regexSource(regex) {
  return regex && regex.source ? regex.source : '';
}

function globalSettingsFingerprint() {
  var settings = _.templateSettings || {};
  return [
    settings.variable || '',
    regexSource(settings.escape),
    regexSource(settings.interpolate),
    regexSource(settings.evaluate)
  ].join('|');
}

// Canonical keys for long-lived parameter objects are remembered by identity.
// Agent configuration sets are stable value objects; the order-independent
// content key is expensive to rebuild on every quotation. Fresh objects with
// reordered keys (the canonicalization requirement) simply miss the memo
// and are canonicalized structurally, then collapse onto the same entry via
// the canonical string key. The global fingerprint is never memoized, so
// global settings changes are always observed.
var canonicalKeyMemo = new WeakMap();

function keyForInput(input) {
  if (input && typeof input === 'object') {
    var remembered = canonicalKeyMemo.get(input);
    if (remembered === undefined) {
      remembered = canonicalKey(input);
      canonicalKeyMemo.set(input, remembered);
    }
    return remembered;
  }
  return canonicalKey(input);
}

// Generic Map-backed LRU. `get` refreshes recency; insertion and overflow
// evict the oldest entry (the first key in Map insertion order).
export function LRUCache(max) {
  this.max = max;
  this.table = new Map();
  this.evictions = 0;
}

LRUCache.prototype.get = function(key) {
  var table = this.table;
  if (!table.has(key)) return undefined;
  var value = table.get(key);
  table.delete(key);
  table.set(key, value);
  return value;
};

LRUCache.prototype.peek = function(key) {
  return this.table.get(key);
};

LRUCache.prototype.set = function(key, value) {
  var table = this.table;
  if (table.has(key)) table.delete(key);
  table.set(key, value);
  while (table.size > this.max) {
    var oldestKey = table.keys().next().value;
    table.delete(oldestKey);
    this.evictions += 1;
  }
};

LRUCache.prototype.delete = function(key) {
  return this.table.delete(key);
};

LRUCache.prototype.clear = function() {
  this.table.clear();
  this.evictions = 0;
};

Object.defineProperty(LRUCache.prototype, 'size', {
  get: function() {
    return this.table.size;
  }
});

LRUCache.prototype.resize = function(max) {
  this.max = max;
  var table = this.table;
  while (table.size > this.max) {
    var oldestKey = table.keys().next().value;
    table.delete(oldestKey);
    this.evictions += 1;
  }
};

// Compilation index: template text -> (canonical settings key -> entry).
// The outer Map is keyed by the template string itself, so the (often long)
// template source never has to be canonicalized per call. A separate entry
// Map keeps global LRU recency across all templates and settings.
export function TemplateCache(options) {
  options = options || {};
  this.max = options.max || DEFAULT_TEMPLATE_CACHE_MAX;
  this.byTemplate = new Map();
  this.order = new Map();
  this.stats = {
    hits: 0,
    misses: 0,
    compiles: 0,
    evictions: 0
  };
}

// Canonical identity of the compile parameters for a `_.template` call:
// order-independent encoding of the caller settings (or the legacy
// `oldSettings` fallback) plus a cheap fingerprint of the live global
// template settings. The template text itself is handled by the caller's
// own keying layer (the in-memory index uses it as the outer Map key).
export function cacheSettingsKey(settings, oldSettings) {
  // The compiler falls back to `oldSettings` only when `settings` is falsy.
  var input = settings ? settings : (oldSettings || null);
  return keyForInput(input) + '\u0000' + globalSettingsFingerprint();
};

TemplateCache.prototype.settingsKey = function(settings, oldSettings) {
  return cacheSettingsKey(settings, oldSettings);
};

// Return the compiled template for `text` + `settings`, compiling only on a
// miss. The raw compiler runs on every miss, so syntax errors keep their
// original `source` attachment and failed compilations are never cached.
TemplateCache.prototype.compile = function(text, settings, oldSettings) {
  var settingsKey = this.settingsKey(settings, oldSettings);
  var byText = this.byTemplate.get(text);
  var entry = byText ? byText.get(settingsKey) : undefined;

  if (entry) {
    this.order.delete(entry);
    this.order.set(entry, true);
    this.stats.hits += 1;
    return entry.fn;
  }

  this.stats.misses += 1;
  var compiled = compileTemplate(text, settings, oldSettings);
  entry = { fn: compiled, text: text, settingsKey: settingsKey };

  if (!byText) {
    byText = new Map();
    this.byTemplate.set(text, byText);
  }
  byText.set(settingsKey, entry);
  this.order.set(entry, true);
  this.stats.compiles += 1;

  while (this.order.size > this.max) {
    var oldest = this.order.keys().next().value;
    this.order.delete(oldest);
    var bucket = this.byTemplate.get(oldest.text);
    if (bucket) {
      bucket.delete(oldest.settingsKey);
      if (bucket.size === 0) this.byTemplate.delete(oldest.text);
    }
    this.stats.evictions += 1;
  }

  return compiled;
};

TemplateCache.prototype.has = function(text, settings, oldSettings) {
  var settingsKey = this.settingsKey(settings, oldSettings);
  var byText = this.byTemplate.get(text);
  return Boolean(byText && byText.has(settingsKey));
};

TemplateCache.prototype.configure = function(options) {
  if (options && options.max) {
    this.max = options.max;
    while (this.order.size > this.max) {
      var oldest = this.order.keys().next().value;
      this.order.delete(oldest);
      var bucket = this.byTemplate.get(oldest.text);
      if (bucket) {
        bucket.delete(oldest.settingsKey);
        if (bucket.size === 0) this.byTemplate.delete(oldest.text);
      }
      this.stats.evictions += 1;
    }
  }
  return this;
};

TemplateCache.prototype.clear = function() {
  this.byTemplate.clear();
  this.order.clear();
  this.stats.hits = 0;
  this.stats.misses = 0;
  this.stats.compiles = 0;
  this.stats.evictions = 0;
};

TemplateCache.prototype.snapshot = function() {
  return {
    max: this.max,
    size: this.order.size,
    hits: this.stats.hits,
    misses: this.stats.misses,
    compiles: this.stats.compiles,
    evictions: this.stats.evictions
  };
};

// Process-wide default index used by `_.template`.
export var templateCache = new TemplateCache();

export function configureTemplateCache(options) {
  return templateCache.configure(options);
}

export function clearTemplateCache() {
  templateCache.clear();
}

export function templateCacheStats() {
  return templateCache.snapshot();
}

export default templateCache;
