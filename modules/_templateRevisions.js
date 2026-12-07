import isRegExp from './isRegExp.js';
import isObject from './isObject.js';
import has from './_has.js';

// Internal registry of immutable template-setting revisions.
//
// Hot-updating `_.templateSettings` used to mutate a shared object in place.
// That caused two classes of production incidents:
//
//   1. A settings change could be applied piece by piece, so templates compiled
//      around the same moment ran against a half-old / half-new configuration;
//      a typo in an escape (which is just a string or regex literal) failed
//      silently and every template rendered empty.
//   2. Rolling the settings back did not touch already compiled templates,
//      whose closures kept rendering with the broken revision.
//
// This module makes every published set of settings an immutable, frozen
// snapshot identified by a monotonically increasing revision id. A new
// revision is only published after validation (including a trial compile)
// succeeds, and the pointer to the "current" revision is moved in a single
// atomic step, so an invalid or half-written configuration can never become
// active. Every compiled template is stamped with the revision id it was
// built from, which makes it detectable when it has gone stale after a
// publish or a rollback.

// Mirrors the injection guard in `template.js`; kept here so validation
// rejects an unsafe `variable` before a revision is ever published.
var bareIdentifier = /^\s*(\w|\$)+\s*$/;

var settingKeys = ['evaluate', 'interpolate', 'escape', 'variable'];

// A broken escape/interpolate regex is still a legal RegExp, so it would not
// be caught by the type checks above and would silently render blank pages.
// To catch it, we build a trial template from the *candidate's own*
// delimiters and require every placeholder to be replaced in the output.
function escapeForRegExp(text) {
  return text.replace(/[\\^$.*+?()[\]{}|]/g, '\\$&');
}

// Reverse the escaping a literal delimiter carries inside a regex source:
// `/\{\{...\}\}/` yields source text `\{\{`, which has to be turned back into
// the literal `{{` before it can be embedded in a trial template.
function unescapeRegExpLiteral(text) {
  return text.replace(/\\(.)/g, '$1');
}

// Derive literal open/close delimiters from a settings regex such as
// /<%-([\s\S]+?)%>/g -> ['<%-', '%>']. Returns null when the pattern does not
// have the expected two-literal-shape, in which case that delimiter kind is
// skipped in the trial.
function delimiterPair(regexp) {
  var source = regexp.source;
  var openMatch = /^([^(]+)\(/.exec(source);
  var closeMatch = /\)([^()]*)$/.exec(source);
  if (!openMatch || !closeMatch) return null;
  return [
    unescapeRegExpLiteral(openMatch[1]),
    unescapeRegExpLiteral(closeMatch[1])
  ];
}

// The three slot kinds share a closing delimiter and differ only by an
// optional trailing marker on the opening delimiter (`<`, `<=`, `<-`). A
// typo that turns one opening literal into a different string (the original
// incident had a mistyped escape marker) typically produces an opener whose
// longest common prefix with the sibling openers is just the shared base.
// We require every opener to start with the common base of the configured
// opener family, so an unrelated literal cannot pass as a valid slot.
function commonPrefix(a, b) {
  var length = Math.min(a.length, b.length);
  var index = 0;
  while (index < length && a.charAt(index) === b.charAt(index)) index++;
  return a.slice(0, index);
}

function assertOpenerFamily(pairs) {
  var openers = [];
  var kinds = ['evaluate', 'interpolate', 'escape'];
  for (var i = 0; i < kinds.length; i++) {
    if (pairs[kinds[i]]) openers.push(pairs[kinds[i]][0]);
  }
  if (openers.length < 2) return;
  var shared = openers[0];
  for (var j = 1; j < openers.length; j++) {
    shared = commonPrefix(shared, openers[j]);
  }
  if (!shared) {
    throw new Error('template delimiters have no common opening base; ' +
      'a delimiter literal appears to be mistyped');
  }
  // Convention check: when evaluate is configured alongside interpolate or
  // escape, the latter openers must be the evaluate opener plus exactly one
  // marker character (e.g. `<%` -> `<%=` / `<%-`, `{{` -> `{{=` / `{{-`).
  // A mistyped marker such as `<%--` violates this and is rejected before it
  // can make every template render blank.
  var evaluateOpener = pairs.evaluate && pairs.evaluate[0];
  if (evaluateOpener) {
    for (var k = 0; k < kinds.length; k++) {
      var kind = kinds[k];
      if (kind === 'evaluate' || !pairs[kind]) continue;
      var opener = pairs[kind][0];
      if (opener.length !== evaluateOpener.length + 1 ||
          opener.indexOf(evaluateOpener) !== 0) {
        throw new Error('template "' + kind +
          '" opener must be the evaluate opener plus one marker character; ' +
          'got ' + opener + ' against base ' + evaluateOpener);
      }
    }
  }
  // The closing literals of all configured kinds must be identical.
  var closeBase = null;
  for (var m = 0; m < kinds.length; m++) {
    var closeKind = kinds[m];
    if (!pairs[closeKind]) continue;
    var closer = pairs[closeKind][1];
    if (closeBase === null) {
      closeBase = closer;
    } else if (closer !== closeBase) {
      throw new Error('template delimiters must share one closing literal; ' +
        'got ' + closer + ' against ' + closeBase);
    }
  }
}

function buildTrial(settings) {
  var kinds = ['escape', 'interpolate', 'evaluate'];
  var body = '';
  var expected = [];
  var variable = settings.variable;
  var prefix = variable ? variable + '.' : '';
  var pairs = {};
  var present = {};
  for (var i = 0; i < kinds.length; i++) {
    var kind = kinds[i];
    present[kind] = isRegExp(settings[kind]);
    if (present[kind]) {
      var pair = delimiterPair(settings[kind]);
      if (pair) pairs[kind] = pair;
    }
  }
  // Structural assertion: every provided regex must match a slot built from
  // its *own* literal delimiters. This catches the "typo'd escape" class of
  // failure (e.g. `<%--` instead of `<%-`) where the regex is valid but the
  // configured delimiter never appears in real templates.
  for (var j = 0; j < kinds.length; j++) {
    var checkKind = kinds[j];
    if (!present[checkKind]) continue;
    var checkPair = pairs[checkKind];
    if (!checkPair) {
      throw new Error('template setting "' + checkKind +
        '" has an unsupported delimiter shape');
    }
    var probe = checkPair[0] + ' ' + prefix + 'ok ' + checkPair[1];
    var probeRegex = new RegExp(settings[checkKind].source);
    if (!probeRegex.test(probe)) {
      throw new Error('template setting "' + checkKind +
        '" does not match its own delimiter shape: ' + probe);
    }
  }
  assertOpenerFamily(pairs);
  if (pairs.evaluate) {
    body += pairs.evaluate[0] + ' if (' + prefix + 'ok) { ' +
      pairs.evaluate[1];
  }
  if (pairs.escape) {
    body += pairs.escape[0] + ' ' + prefix + 'html ' + pairs.escape[1];
    expected.push('&lt;b&gt;&amp;&lt;/b&gt;');
  }
  if (pairs.interpolate) {
    body += pairs.interpolate[0] + ' ' + prefix + 'name ' +
      pairs.interpolate[1];
    expected.push('mo e');
  }
  if (pairs.evaluate) {
    body += pairs.evaluate[0] + ' } ' + pairs.evaluate[1];
  }
  // Plain literal containing characters that must survive string-escaping.
  var literal = "it's a line\nbreak \\ test";
  var text = body + literal;
  var activeDelimiters = kinds
    .filter(function(kind) { return !!pairs[kind]; })
    .map(function(kind) { return pairs[kind]; });
  return {
    text: text,
    // When `variable` is set, the template references that bare identifier;
    // otherwise the compiler scopes data through `with(obj || {})`.
    data: {ok: true, html: '<b>&</b>', name: 'mo e'},
    expected: expected,
    // Any leftover configured delimiter in the output means a placeholder was
    // never matched during the trial render.
    delimiterPattern: activeDelimiters.length
      ? RegExp(activeDelimiters
          .map(function(pair) {
            return escapeForRegExp(pair[0]) + '|' +
              escapeForRegExp(pair[1]);
          }).join('|'))
      : null,
    literal: literal
  };
}

function deepFreeze(obj) {
  if (isObject(obj) && typeof Object.freeze === 'function') {
    Object.freeze(obj);
  }
  return obj;
}

// Copy a candidate settings object into a fresh snapshot. Regexes are
// immutable enough to share, but the container itself is frozen so callers
// cannot mutate a published revision through a retained reference.
function snapshotSettings(settings) {
  var snapshot = {};
  for (var i = 0; i < settingKeys.length; i++) {
    var key = settingKeys[i];
    if (has(settings, key) && settings[key] != null) {
      snapshot[key] = settings[key];
    }
  }
  return deepFreeze(snapshot);
}

export function validateTemplateSettings(settings, trialCompiler) {
  if (!isObject(settings)) {
    throw new TypeError('template settings must be an object');
  }
  for (var i = 0; i < settingKeys.length; i++) {
    var key = settingKeys[i];
    if (!has(settings, key) || settings[key] == null) continue;
    if (key === 'variable') {
      if (typeof settings[key] !== 'string' ||
          !bareIdentifier.test(settings[key])) {
        throw new Error(
          'template setting "variable" is not a bare identifier: ' +
          settings[key]
        );
      }
    } else if (!isRegExp(settings[key])) {
      throw new TypeError(
        'template setting "' + key + '" must be a RegExp, got: ' +
        settings[key]
      );
    }
  }
  // Trial compile against the *proposed* settings. A typo that produces a
  // legal-but-wrong regex will not throw at parse time, so we additionally
  // require every expected fragment to show up in the rendered output.
  if (trialCompiler) {
    var trial = buildTrial(settings);
    var trialTemplate = trialCompiler(trial.text, settings);
    var rendered = trialTemplate(trial.data);
    if (typeof rendered !== 'string' || rendered === '') {
      throw new Error('template settings failed the trial render: ' +
        'rendered output was empty');
    }
    for (var j = 0; j < trial.expected.length; j++) {
      if (rendered.indexOf(trial.expected[j]) < 0) {
        throw new Error('template settings failed the trial render; ' +
          'missing expected fragment: ' + trial.expected[j]);
      }
    }
    if (trial.delimiterPattern && trial.delimiterPattern.test(rendered)) {
      throw new Error('template settings failed the trial render; ' +
        'a delimiter was left unprocessed in the output');
    }
    if (rendered.indexOf(trial.literal) < 0) {
      throw new Error('template settings failed the trial render; ' +
        'literal text was corrupted');
    }
  }
  return true;
}

export function createRevisionRegistry(initialSettings, trialCompiler) {
  var revisions = [];
  var artifacts = [];
  var currentId = -1;
  var sequence = 0;
  var compiler = trialCompiler || null;

  function publish(settings, note) {
    // Validate against the full candidate first; nothing is mutated until
    // this returns, so a failure leaves the active revision completely
    // untouched.
    validateTemplateSettings(settings, compiler);
    var revision = deepFreeze({
      id: sequence++,
      settings: snapshotSettings(settings),
      createdAt: Date.now(),
      note: note == null ? null : String(note)
    });
    revisions.push(revision);
    // Single atomic pointer move: from this point every compile sees either
    // the whole new revision or the whole previous one, never a mix.
    currentId = revision.id;
    return revision;
  }

  function rollback(targetId) {
    var target;
    if (targetId == null) {
      if (revisions.length === 1) {
        throw new Error('no previous template revision to roll back to');
      }
      for (var i = revisions.length - 1; i >= 0; i--) {
        if (revisions[i].id !== currentId) {
          target = revisions[i];
          break;
        }
      }
      if (!target) {
        throw new Error('no previous template revision to roll back to');
      }
    } else {
      target = find(targetId);
    }
    if (target.id === currentId) return target;
    // Rollback is an atomic pointer move to a revision that was validated
    // when it was first published, so compiles before and after it share the
    // exact same settings snapshot.
    currentId = target.id;
    return target;
  }

  function find(id) {
    for (var i = 0; i < revisions.length; i++) {
      if (revisions[i].id === id) return revisions[i];
    }
    throw new Error('unknown template revision id: ' + id);
  }

  function current() {
    return find(currentId);
  }

  function list() {
    return revisions.slice();
  }

  function registerArtifact(compiled) {
    artifacts.push(compiled);
    return compiled;
  }

  function isStale(compiled) {
    return !compiled || typeof compiled.revision !== 'number' ||
      compiled.revision !== currentId;
  }

  function staleArtifacts() {
    var result = [];
    for (var i = 0; i < artifacts.length; i++) {
      if (isStale(artifacts[i])) result.push(artifacts[i]);
    }
    return result;
  }

  var registry = {
    publish: publish,
    rollback: rollback,
    find: find,
    current: current,
    list: list,
    registerArtifact: registerArtifact,
    isStale: isStale,
    staleArtifacts: staleArtifacts,
    attachTrialCompiler: function(trialCompiler) {
      compiler = trialCompiler;
    }
  };

  registry.publish(initialSettings, 'initial revision');
  return registry;
}
