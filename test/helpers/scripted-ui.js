// Scripted UI for tests. Every UI method from the Shared Types is implemented;
// calls are recorded as [methodName, arg]; a missing script entry yields the
// safe default (abort / false / null).
export function createScriptedUi(script = {}) {
  const calls = [];
  const record = (name, arg) => calls.push([name, arg]);

  return {
    calls,
    async chooseRange(arg) {
      record('chooseRange', arg);
      return (typeof script.range === 'function' ? script.range(arg) : script.range) ?? null;
    },
    async confirmHostKey(arg) {
      record('confirmHostKey', arg);
      return script.hostKey !== undefined && script.hostKey === arg.fingerprint;
    },
    async askSecret(arg) {
      record('askSecret', arg);
      return script.secret ?? null;
    },
    notice(arg) {
      record('notice', arg);
    },
    async showCheck(arg) {
      record('showCheck', arg);
    },
    async resolveDrift(item, ctx) {
      record('resolveDrift', item);
      if (script.onResolveDrift) await script.onResolveDrift(item, ctx);
      return script.drift?.[item.path] ?? 'abort';
    },
    async confirmDeletes(arg) {
      record('confirmDeletes', arg);
      return script.confirmDeletes ?? false;
    },
    async askConfirmWord(arg) {
      record('askConfirmWord', arg);
      return script.word ?? null;
    },
    async resolveConcurrentChange(item) {
      record('resolveConcurrentChange', item);
      return script.concurrent?.[item.path] ?? 'abort';
    },
    async confirmAuditScript(arg) {
      record('confirmAuditScript', arg);
      return script.auditScript ?? false;
    },
    // Scan: script.scanMode / script.fetch may be a function of the call argument.
    async chooseScanMode() {
      record('chooseScanMode', undefined);
      return (typeof script.scanMode === 'function' ? script.scanMode() : script.scanMode) ?? null;
    },
    async showScanReport(arg) {
      record('showScanReport', arg);
    },
    async confirmFetch(arg) {
      record('confirmFetch', arg);
      return (typeof script.fetch === 'function' ? script.fetch(arg) : script.fetch) === true;
    },
    async confirmFetchPaths(arg) {
      record('confirmFetchPaths', arg);
      return (typeof script.fetchPaths === 'function' ? script.fetchPaths(arg) : script.fetchPaths) === true;
    },
    async progress(arg) {
      record('progress', arg);
    },
    // Wizard: script.fields[field] / script.choices[question] is a string
    // (the same answer every time), an array (answers in order, then null)
    // or a function of the call argument.
    async askField(arg) {
      record('askField', arg);
      return scripted(script.fields, arg.field, arg);
    },
    async askChoice(arg) {
      record('askChoice', arg);
      return scripted(script.choices, arg.question, arg);
    },
    async showWizardSummary(arg) {
      record('showWizardSummary', arg);
    },
  };
}

function scripted(map, key, arg) {
  const entry = map?.[key];
  if (typeof entry === 'function') return entry(arg) ?? null;
  if (Array.isArray(entry)) return entry.length > 0 ? entry.shift() : null;
  return entry ?? null;
}
