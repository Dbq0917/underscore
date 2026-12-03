// Shared state for `debounce` and `throttle`: the pending timer, the
// timestamp of the previous call, the queued arguments and context, and
// the latest result. Keeping these together in one place ensures that
// invocation, `cancel` and `flush` always observe — and clear — the same
// state, so a cancelled or flushed call can never leak stale arguments
// into the next one.
export default function rateLimitState(func) {
  var state = {
    timeout: null,
    previous: 0,
    args: null,
    context: null,
    result: void 0
  };

  // Runs `func` with the queued arguments and returns the latest result.
  // The queue is cleared before `func` runs, so that a recursive call
  // from within `func` starts from a clean slate instead of being
  // overwritten afterwards.
  state.invoke = function() {
    var args = state.args, context = state.context;
    state.args = state.context = null;
    if (args) state.result = func.apply(context, args);
    return state.result;
  };

  // Whether a call is still queued, waiting for its timer to fire.
  state.pending = function() {
    return state.timeout !== null;
  };

  // Clears the timer along with the queued arguments, so that nothing is
  // left behind for the next call.
  state.cancel = function() {
    clearTimeout(state.timeout);
    state.timeout = null;
    state.previous = 0;
    state.args = state.context = null;
  };

  return state;
}
