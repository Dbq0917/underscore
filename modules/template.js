import { templateCache } from './templateCache.js';

// JavaScript micro-templating, similar to John Resig's implementation.
// Underscore templating handles arbitrary delimiters, preserves whitespace,
// and correctly escapes quotes within interpolated code.
// NB: `oldSettings` only exists for backwards compatibility.
//
// Compilation is memoized in a bounded, order-insensitive LRU index (see
// `./templateCache.js`): the same template text with the same resolved
// settings reuses the compiled function instead of compiling again. The
// raw compiler remains available as `compileTemplate` for callers that need
// an uncached compilation.
export default function template(text, settings, oldSettings) {
  return templateCache.compile(text, settings, oldSettings);
}

// Introspection and control for the default index:
//   _.template.cache.stats()       -> { size, hits, misses, compiles, ... }
//   _.template.cache.clear()
//   _.template.cache.configure({ max: 100 })
template.cache = templateCache;
