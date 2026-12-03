import now from './now.js';
import rateLimitState from './_rateLimitState.js';

// Returns a function, that, when invoked, will only be triggered at most once
// during a given window of time. Normally, the throttled function will run
// as much as it can, without ever going more than once per `wait` duration;
// but if you'd like to disable the execution on the leading edge, pass
// `{leading: false}`. To disable execution on the trailing edge, ditto.
export default function throttle(func, wait, options) {
  var state = rateLimitState(func);
  if (!options) options = {};

  var later = function() {
    state.previous = options.leading === false ? 0 : now();
    state.timeout = null;
    state.invoke();
  };

  var throttled = function() {
    var _now = now();
    if (!state.previous && options.leading === false) state.previous = _now;
    var remaining = wait - (_now - state.previous);
    state.context = this;
    state.args = arguments;
    if (remaining <= 0 || remaining > wait) {
      if (state.pending()) {
        clearTimeout(state.timeout);
        state.timeout = null;
      }
      state.previous = _now;
      state.invoke();
    } else if (!state.pending() && options.trailing !== false) {
      state.timeout = setTimeout(later, remaining);
    }
    return state.result;
  };

  // Immediately runs the queued trailing call, if there is one, and
  // restarts the wait window from this moment. Returns the latest result.
  throttled.flush = function() {
    if (state.pending()) {
      clearTimeout(state.timeout);
      state.timeout = null;
      state.previous = options.leading === false ? 0 : now();
      state.invoke();
    }
    return state.result;
  };

  throttled.cancel = state.cancel;
  throttled.pending = state.pending;

  return throttled;
}
