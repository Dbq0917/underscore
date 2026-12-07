import registry from './templateSettings.js';

// Atomically publish a new template-settings revision.
//
// The candidate is validated in full (types, `variable` injection guard and a
// trial compile/render) before the internal pointer moves. On failure the
// active revision is left untouched and the error is rethrown, so a typo can
// never leave half-new settings in place or make later compiles use a broken
// configuration. Returns the immutable descriptor of the new revision.
export function configureTemplateSettings(settings, note) {
  return registry.publish(settings, note);
}

// Atomically point the active revision back at a previously published one.
// Without an argument, rolls back to the most recent other revision. Because
// revisions are immutable snapshots, templates compiled after the rollback use
// the exact same settings as those compiled when that revision was current.
export function rollbackTemplateSettings(revisionId) {
  return registry.rollback(revisionId);
}

// Descriptor `{id, settings, createdAt, note}` of the active revision. The
// last *successful* publish (or rollback) always wins.
export function currentTemplateRevision() {
  return registry.current();
}

// All published revisions, oldest first, for auditing and log forensics.
export function templateRevisions() {
  return registry.list();
}

// Whether a compiled template belongs to a revision that is no longer active.
// Templates compiled with explicit per-call settings (revision `null`) are
// never considered stale.
export function isStaleTemplate(compiled) {
  if (compiled && compiled.revision === null) return false;
  return registry.isStale(compiled);
}

// Compiled templates whose revision has been retired by a publish or rollback.
export function staleTemplates() {
  return registry.staleArtifacts();
}

export default {
  configureTemplateSettings: configureTemplateSettings,
  rollbackTemplateSettings: rollbackTemplateSettings,
  currentTemplateRevision: currentTemplateRevision,
  templateRevisions: templateRevisions,
  isStaleTemplate: isStaleTemplate,
  staleTemplates: staleTemplates
};
