import defaults from './defaults.js';
import _ from './underscore.js';
import registry from './templateSettings.js';
import compileTemplate from './_compileTemplate.js';

// Error thrown when a compiled template is rendered after the settings
// revision it was built from is no longer current (a later publish or a
// rollback). Refusing to render prevents stale closures from silently
// producing output that disagrees with the active configuration.
function TemplateRevisionError(message) {
  var error = new Error(message);
  error.name = 'TemplateRevisionError';
  return error;
}

// Wire the trial compiler into the registry so every proposed revision is
// validated by actually compiling (and rendering) a sample before it is
// published. A typo in an escape that would otherwise compile fine and render
// blank is rejected at publish time instead.
registry.attachTrialCompiler(compileTemplate);

// JavaScript micro-templating, similar to John Resig's implementation.
// Underscore templating handles arbitrary delimiters, preserves whitespace,
// and correctly escapes quotes within interpolated code.
// NB: `oldSettings` only exists for backwards compatibility.
export default function template(text, settings, oldSettings) {
  if (!settings && oldSettings) settings = oldSettings;

  if (settings) {
    // Explicit per-call settings: compile against a one-off snapshot merged
    // over the active revision, exactly as historical callers expect. Such
    // templates are detached from the global revision lifecycle, carry no
    // revision id and never go stale through a publish or a rollback.
    var merged = defaults({}, settings, _.templateSettings);
    var standalone = compileTemplate(text, merged);
    standalone.revision = null;
    return standalone;
  }

  var revision = registry.current();
  var render = compileTemplate(text, revision.settings);

  // Stamp the artifact with the exact revision it was built from, so logs and
  // callers can always tell which set of delimiters produced any output.
  render.revision = revision.id;
  render.templateSettings = revision.settings;

  var guarded = function(data) {
    // The guard is what makes a publish or rollback take effect for templates
    // that were compiled earlier: once the pointer moves, the old closure can
    // no longer render with the retired (possibly broken) revision.
    if (registry.isStale(render)) {
      throw TemplateRevisionError(
        'template was compiled against revision ' + render.revision +
        ' but the active revision is ' + registry.current().id +
        '; recompile with _.template before rendering'
      );
    }
    return render.apply(this, arguments);
  };
  guarded.source = render.source;
  guarded.revision = render.revision;
  guarded.templateSettings = render.templateSettings;
  registry.registerArtifact(guarded);
  return guarded;
}
