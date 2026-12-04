import type { BridgeSettings } from "../shared/settings";

// Drafts as typed; Message length stays text until it is checked.
export type Edits = Partial<Omit<BridgeSettings, "textMax">> & { textMax?: string };

// The settings a Save stores. A field not edited keeps the saved value exactly, so an untouched
// form is never dirty. The key is not among them: it is saved on its own, for the saved URL.
export function draftValues(saved: BridgeSettings, edits: Edits): BridgeSettings {
  return {
    enabled: edits.enabled ?? saved.enabled,
    url: edits.url === undefined ? saved.url : edits.url.trim(),
    authHeader: edits.authHeader === undefined ? saved.authHeader : edits.authHeader.trim(),
    botName: edits.botName === undefined ? saved.botName : edits.botName.trim() || "Grok Bot",
    textMax: edits.textMax === undefined ? saved.textMax : Number(edits.textMax),
  };
}

export type RowsInput = {
  saved: BridgeSettings;
  next: BridgeSettings;
  // urlProblem(saved.url) === null with a URL saved, and headerNameProblem(next.authHeader) === null.
  savedUrlOk: boolean;
  headerOk: boolean;
  // Whether a key is stored for the saved URL; undefined until the daemon says.
  keySaved?: boolean;
  // Why the daemon could not say: a damaged key file, no answer, or newer settings.
  keyError: string | null;
  typedKey: string;
  saving: boolean;
  savingKey: boolean;
  testing: boolean;
  test: { message: string; status?: number } | null;
  // The daemon holds newer settings than the form: only Reload helps.
  stale: boolean;
  // The fields differ from the saved settings, and whether they pass their checks.
  dirty: boolean;
  fieldsOk: boolean;
};

// What the Key, Save key and Send test rows show and allow. Save key and Send test never overlap,
// and the Key input takes a key only while the URL shown is the saved URL, since a Save remounts
// the form and would drop a key typed for an unsaved URL.
export function keyAndTestRows(input: RowsInput) {
  const { saved, next, savedUrlOk, keySaved, keyError } = input;
  const urlUnchanged = next.url === saved.url;
  const keyReady = savedUrlOk && urlUnchanged;
  const busy = input.saving || input.savingKey || input.testing;
  const reloadFirst = "The settings changed on the daemon; press Reload.";
  const keyHint = input.stale
    ? reloadFirst
    : !savedUrlOk
      ? "Save an https webhook URL first. A key is stored for that URL only."
      : !urlUnchanged
        ? "Save the new URL first. A key is stored for one URL; a new URL needs its key again."
        : (keyError ??
          (keySaved === true
            ? "A key is saved for this URL. No app can read it back; type a new one to replace it."
            : keySaved === false
              ? "No key is saved for this URL."
              : "Checking for a saved key…"));
  // The first thing Send test still needs, null when it can run.
  const missing = input.stale
    ? reloadFirst
    : !saved.enabled
      ? "Turn Enabled on and press Save."
    : !savedUrlOk
        ? "Save an https webhook URL, then save a key for it."
        : !urlUnchanged
          ? "Save the new URL, then save a key for it."
          : keySaved !== true
            ? keySaved === undefined && !keyError
              ? "Wait for the check for a saved key."
              : "Save a key for the saved URL."
            : !input.headerOk
              ? "Enter a valid Auth header."
              : null;
  let testHint: string;
  if (input.stale) {
    testHint = reloadFirst;
  } else if (input.test) {
    const { message, status } = input.test;
    testHint =
      message +
      (status === 401 || status === 403 ? " If the routine checks another header, change Auth header and test again." : "") +
      (next.authHeader !== saved.authHeader ? ` Auth header is not saved: agents still use ${saved.authHeader} until you press Save.` : "");
  } else {
    testHint = missing ?? `Sends one test message to the saved URL with the key in the ${next.authHeader} header, as shown above, saved or not.`;
  }
  // Save remounts the form, which would drop a typed key: Save waits until it is saved or cleared.
  const saveHeldByKey = !!input.typedKey.trim();
  return {
    saveHeldByKey,
    // The remount would also drop the result of a test still running.
    canSave: input.dirty && input.fieldsOk && !input.saving && !input.testing && !saveHeldByKey,
    // Saving a key does not change the settings revision, so a key another app saved, or a check
    // that failed, shows only after Reload asks again. Offered when it loses nothing.
    offerReload: input.stale || (keyReady && (keySaved === false || !!keyError) && !input.dirty && !saveHeldByKey && !busy),
    keyDisabled: input.saving || input.savingKey || !keyReady,
    keyHint,
    keyPlaceholder: keyReady && keySaved ? "••••••••" : "key",
    canSaveKey: !!input.typedKey.trim() && keyReady && !busy && !input.stale,
    canTest: missing === null && !busy,
    testHint,
  };
}

export type TestResult = { message: string; status?: number; stale?: boolean };

// What Send test shows: the daemon's result or, when its answer is lost, an unconfirmed test, since
// the daemon may have posted it first.
export function testOutcome(run: Promise<TestResult>): Promise<TestResult> {
  return run.then(
    (result) => result,
    () => ({ message: "Unconfirmed: the daemon did not answer. The test may still have reached the webhook, and the routine may have been woken; check the bot before you test again." }),
  );
}
