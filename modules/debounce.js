import restArguments from './restArguments.js';
import now from './now.js';
import rateLimitState from './_rateLimitState.js';

// When a sequence of calls of the returned function ends, the argument
// function is triggered. The end of a sequence is defined by the `wait`
// parameter. If `immediate` is passed, the argument function will be
// triggered at the beginning of the sequence instead of at the end.
export default function debounce(func, wait, immediate) {
  var state = rateLimitState(func);

  var later = function() {
    var passed = now() - state.previous;
    if (wait > passed) {
      state.timeout = setTimeout(later, wait - passed);
    } else {
      state.timeout = null;
      if (!immediate) state.invoke();
      // This check is needed because `func` can recursively invoke `debounced`.
      if (!state.timeout) state.args = state.context = null;
    }
  };

  var debounced = restArguments(function(_args) {
    state.context = this;
    state.args = _args;
    state.previous = now();
    if (!state.pending()) {
      state.timeout = setTimeout(later, wait);
      if (immediate) state.invoke();
    }
    return state.result;
  });

  // Immediately runs the queued call, if there is one, and restarts the
  // wait window from this moment. Returns the latest result.
  debounced.flush = function() {
    if (state.pending()) {
      state.previous = now();
      state.invoke();
    }
    return state.result;
  };

  debounced.cancel = state.cancel;
  debounced.pending = state.pending;

  return debounced;
}
