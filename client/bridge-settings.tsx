import { useRpc, useSettings } from "@getpaseo/plugin/client";
import {
  Loading,
  copyText,
  SettingsAction,
  SettingsCard,
  type SettingsInputHandle,
  SettingsInput,
  SettingsRow,
  SettingsSection,
  SettingsSwitch,
} from "@getpaseo/plugin/client/ui";
import { type ReactNode, useEffect, useRef, useState } from "react";
import { protocolVersion, routineTemplate } from "../shared/routine";
import { type BridgeSettings, bridgeSettings, headerNameProblem, keyStatusRpc, setKeyRpc, testRpc, urlProblem } from "../shared/settings";
import { draftValues, type Edits, keyAndTestRows, testOutcome } from "./draft";

export function BridgeSettingsScreen() {
  const settings = useSettings(bridgeSettings);
  // Discard and Reload bump it to remount the form with the saved values.
  const [generation, setGeneration] = useState(0);
  // Held here, not in the form: a Save key or Send test still running keeps the other one off
  // after a remount too.
  const [savingKey, setSavingKey] = useState(false);
  const [testing, setTesting] = useState(false);
  // Reads the settings again: a missed change, a save conflict or a stale revision never leaves the
  // screen stuck. It also clears a save error.
  const reload = () => {
    void settings.reload();
    setGeneration((current) => current + 1);
  };
  const reloadAction = <SettingsAction label="Reload" hint="Reads the saved settings again. Unsaved edits are lost." actionLabel="Reload" onPress={reload} />;

  if (settings.status === "loading") return <Loading />;
  if (settings.status === "error")
    return (
      <SettingsSection title="Grok Bot bridge">
        <SettingsCard>
          <SettingsRow label="Grok Bot bridge settings" error={settings.error} />
          {reloadAction}
        </SettingsCard>
      </SettingsSection>
    );
  if (settings.status === "invalid")
    return (
      <SettingsSection title="Grok Bot bridge">
        <SettingsCard>
          <SettingsRow label="Stored settings are invalid" error={settings.error} />
          <SettingsAction label="Reset" hint="Clears every setting." actionLabel="Reset" error={settings.saveError} disabled={settings.saving} onPress={() => void settings.reset()} />
          {reloadAction}
        </SettingsCard>
      </SettingsSection>
    );

  // The form belongs to one revision: when another save arrives, from this app or another, it
  // remounts with the new values, so it never shows one URL while testing or saving a key for another.
  return (
    <BridgeForm
      key={`${settings.revision}:${generation}`}
      saved={settings.values}
      revision={settings.revision}
      saving={settings.saving}
      saveError={settings.saveError}
      save={(values, revision) => settings.save(values, revision)}
      reload={reload}
      reloadAction={reloadAction}
      savingKey={savingKey}
      setSavingKey={setSavingKey}
      testing={testing}
      setTesting={setTesting}
    />
  );
}

type FormProps = {
  saved: BridgeSettings;
  revision: string;
  saving: boolean;
  saveError: string | null;
  save(values: BridgeSettings, revision: string): Promise<boolean>;
  reload(): void;
  reloadAction: ReactNode;
  savingKey: boolean;
  setSavingKey(value: boolean): void;
  testing: boolean;
  setTesting(value: boolean): void;
};

function BridgeForm({ saved, revision, saving, saveError, save, reload, reloadAction, savingKey, setSavingKey, testing, setTesting }: FormProps) {
  const runTest = useRpc(testRpc);
  const storeKey = useRpc(setKeyRpc);
  const keyStatus = useRpc(keyStatusRpc);
  const [edits, setEdits] = useState<Edits>({});
  const keyInput = useRef<SettingsInputHandle>(null);
  const [key, setKey] = useState("");
  // Whether a key is stored for the saved URL; undefined until the daemon says.
  const [keySaved, setKeySaved] = useState<boolean>();
  // Why the daemon could not say whether a key is saved.
  const [keyError, setKeyError] = useState<string | null>(null);
  // The result of the last Save key.
  const [keyNote, setKeyNote] = useState<string | null>(null);
  const [test, setTest] = useState<{ message: string; status?: number } | null>(null);
  // The daemon holds newer settings than this form shows: only Reload helps.
  const [stale, setStale] = useState(false);
  const [copied, setCopied] = useState<string | null>(null);

  const checkKey = () =>
    keyStatus({}).then(
      (status) => {
        if (status.revision !== revision) {
          setStale(true);
          return;
        }
        setKeySaved(status.saved);
        setKeyError(status.error ? `${status.error}.` : null);
      },
      () => setKeyError("Could not ask the daemon whether a key is saved."),
    );
  useEffect(() => void checkKey(), []);

  const edit = (patch: Edits) => {
    setEdits((current) => ({ ...current, ...patch }));
    // A key belongs to the saved URL: a typed key is cleared in view, never dropped unseen by a Save.
    if (patch.url !== undefined && key) {
      keyInput.current?.replaceText("");
      setKey("");
      setKeyNote("The typed key was cleared: a key is stored for the saved URL. Save the new URL, then type its key.");
    }
    // A test result describes the fields as they were.
    setTest(null);
  };
  const next = draftValues(saved, edits);
  const urlError = next.url ? urlProblem(next.url) : null;
  const headerError = headerNameProblem(next.authHeader);
  const lengthError = !Number.isInteger(next.textMax) || next.textMax < 200 || next.textMax > 100_000 ? "A whole number from 200 to 100000." : null;
  const dirty = (Object.keys(next) as (keyof BridgeSettings)[]).some((name) => next[name] !== saved[name]);
  const rows = keyAndTestRows({
    saved,
    next,
    savedUrlOk: !!saved.url && !urlProblem(saved.url),
    headerOk: !headerError,
    keySaved,
    keyError,
    typedKey: key,
    saving,
    savingKey,
    testing,
    test,
    stale,
    dirty,
    fieldsOk: !urlError && !headerError && !lengthError,
  });

  return (
    <SettingsSection title="Grok Bot bridge">
      <SettingsCard>
        <SettingsSwitch
          label="Enabled"
          hint="Off: agents opened from now on get no grokbot_send, and sends are refused. On: an agent gets the tool when it next opens, once an https URL and a key for it are saved."
          value={next.enabled}
          disabled={saving}
          onValueChange={(enabled) => edit({ enabled })}
        />
        <SettingsInput
          // A test result describes the URL shown: no edits while it runs.
          disabled={saving || testing}
          label="Webhook URL"
          hint="The POST URL of the bot routine that receives the messages."
          initialValue={saved.url}
          placeholder="https://…"
          error={urlError}
          onChangeText={(url) => edit({ url })}
        />
        <SettingsInput
          // A test result names the header it used: no edits while it runs.
          disabled={saving || testing}
          label="Auth header"
          hint="The header that carries the key. Authorization sends Authorization: Bearer <key>; any other name, such as X-Automation-Key, sends the key as its whole value."
          initialValue={saved.authHeader}
          placeholder="Authorization"
          error={headerError}
          onChangeText={(authHeader) => edit({ authHeader })}
        />
        <SettingsInput
          disabled={rows.keyDisabled}
          label="Key"
          hint={rows.keyHint}
          placeholder={rows.keyPlaceholder}
          secureTextEntry
          ref={keyInput}
          onChangeText={setKey}
        />
        <SettingsAction
          label="Save key"
          hint={keyNote ?? "Stores the key for the saved URL in a file on the daemon host that no app can read back."}
          actionLabel={savingKey ? "Saving…" : "Save key"}
          disabled={!rows.canSaveKey}
          onPress={() => {
            setSavingKey(true);
            storeKey({ revision, url: saved.url, key })
              .then(
                (result) => {
                  setKeyNote(result.message);
                  if (result.stale) setStale(true);
                  if (!result.ok) return;
                  keyInput.current?.replaceText("");
                  setKey("");
                  // A test result describes the key it used.
                  setTest(null);
                  void checkKey();
                },
                () => setKeyNote("Not saved: the daemon did not answer."),
              )
              .finally(() => setSavingKey(false));
          }}
        />
        <SettingsInput
          disabled={saving}
          label="Bot name"
          hint="How agents see the bot in the tool and its instructions."
          initialValue={saved.botName}
          placeholder="Grok Bot"
          onChangeText={(botName) => edit({ botName })}
        />
        <SettingsInput
          disabled={saving}
          label="Message length"
          hint="The most characters one message may carry."
          initialValue={String(saved.textMax)}
          placeholder="8000"
          error={lengthError}
          onChangeText={(textMax) => edit({ textMax })}
        />
        <SettingsAction
          label="Save"
          hint={
            rows.saveHeldByKey && dirty
              ? "Press Save key first, or clear Key: Save reloads the form, which would drop the typed key."
              : testing && dirty
                ? "Wait for Send test: Save reloads the form, which would drop its result."
                : "Applies to the next send. A new bot name reaches an agent when it next opens. A new URL needs its key saved again."
          }
          error={saveError}
          actionLabel={saving ? "Saving…" : "Save"}
          disabled={!rows.canSave}
          onPress={() => void save(next, revision)}
        />
        <SettingsAction
          label="Discard changes"
          hint="Puts every field back to the saved settings."
          actionLabel="Discard"
          disabled={!dirty || saving || savingKey || testing}
          onPress={reload}
        />
        {(saveError || rows.offerReload) && reloadAction}
        <SettingsAction
          label="Send test"
          hint={rows.testHint}
          actionLabel={testing ? "Sending…" : "Send test"}
          disabled={!rows.canTest}
          onPress={() => {
            setTesting(true);
            testOutcome(runTest({ revision, authHeader: next.authHeader }))
              .then((result) => {
                if (result.stale) setStale(true);
                setTest({ message: result.message, status: result.status });
              })
              .finally(() => setTesting(false));
          }}
        />
        <SettingsAction
          label="Routine prompt"
          hint={copied ?? `Copies the instructions for the bot routine (protocol v${protocolVersion}). Paste them as the routine's instructions, then add your own rules after "Owner additions:".`}
          actionLabel="Copy"
          onPress={() => copyText(routineTemplate).then(() => setCopied("Copied."), (error) => setCopied(`Could not copy: ${String(error)}`))}
        />
      </SettingsCard>
    </SettingsSection>
  );
}
