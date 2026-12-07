import _ from './underscore.js';
import { createRevisionRegistry } from './_templateRevisions.js';

// By default, Underscore uses ERB-style template delimiters. Change the
// following template settings to use alternative delimiters.
var defaultSettings = {
  evaluate: /<%([\s\S]+?)%>/g,
  interpolate: /<%=([\s\S]+?)%>/g,
  escape: /<%-([\s\S]+?)%>/g
};

// Registry of immutable, validated settings revisions. The trial compiler is
// attached lazily by `template.js` to break the import cycle; it is wired up
// before any external code can publish a revision.
var registry = createRevisionRegistry(defaultSettings);

// View handed out for reads of `_.templateSettings`. Reads expose the active
// revision's frozen snapshot; any in-place write or delete that legacy code
// performs (e.g. `_.templateSettings.variable = 'data'`) is translated into a
// full atomic republish, so the old mutable-object style keeps working while
// every change still goes through validation and the revision pointer.
function settingsView() {
  var snapshot = registry.current().settings;
  if (typeof Proxy !== 'function') {
    // ES5 fallback: expose the snapshot through per-property accessors so
    // legacy in-place writes/delete still route through an atomic publish.
    var legacyView = {};
    for (var legacyKey in snapshot) {
      (function(key) {
        Object.defineProperty(legacyView, key, {
          configurable: true,
          enumerable: true,
          get: function() {
            return registry.current().settings[key];
          },
          set: function(value) {
            republish(function(next) {
              next[key] = value;
            });
          }
        });
      }(legacyKey));
    }
    return legacyView;
  }
  // The proxy target is deliberately a plain, non-frozen copy: a frozen
  // target would make the delete trap throw for `delete settings.variable`.
  // The published revision itself stays frozen; only this throwaway view is
  // mutable, and every mutation is republished atomically.
  var view = {};
  for (var key in snapshot) view[key] = snapshot[key];
  return new Proxy(view, {
    set: function(target, key, value) {
      republish(function(next) {
        next[key] = value;
      });
      return true;
    },
    deleteProperty: function(target, key) {
      republish(function(next) {
        delete next[key];
      });
      return true;
    }
  });
}

// Build a candidate from the active snapshot, apply one mutation to it, then
// publish the whole candidate atomically.
function republish(mutate) {
  var active = registry.current().settings;
  var next = {};
  for (var key in active) next[key] = active[key];
  mutate(next);
  registry.publish(next);
}

// The live `_.templateSettings` is a view over the current revision's frozen
// snapshot. Reading it always returns the whole configuration that is active
// right now; writing it routes through the atomic publish pipeline, so a
// half-written or invalid assignment can never leave a partial state behind.
Object.defineProperty(_, 'templateSettings', {
  configurable: true,
  enumerable: true,
  get: function() {
    return settingsView();
  },
  set: function(settings) {
    registry.publish(settings);
  }
});

export { registry as templateRevisionRegistry };
export default registry;
