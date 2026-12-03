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
import { useEffect, useRef, useState } from "react";
import { protocolVersion, routineTemplate } from "../shared/routine";
import { type BridgeSettings, bridgeSettings, headerNameProblem, keyStatusRpc, setKeyRpc, testRpc, urlProblem } from "../shared/settings";
import { draftValues, type Edits } from "./draft";

export function BridgeSettingsScreen() {
  const settings = useSettings(bridgeSettings);
  // Discard bumps it to remount the form with the saved values.
  const [generation, setGeneration] = useState(0);

  if (settings.status === "loading") return <Loading />;
  if (settings.status === "error") return <SettingsRow label="Grok Bot bridge settings" error={settings.error} />;
  if (settings.status === "invalid")
    return (
      <SettingsSection title="Grok Bot bridge">
        <SettingsCard>
          <SettingsRow label="Stored settings are invalid" error={settings.error} />
          <SettingsAction label="Reset" hint="Clears every setting." actionLabel="Reset" onPress={() => void settings.reset()} />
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
      onDiscard={() => setGeneration((current) => current + 1)}
    />
  );
}

type FormProps = {
  saved: BridgeSettings;
  revision: string;
  saving: boolean;
  saveError: string | null;
  save(values: BridgeSettings, revision: string): Promise<boolean>;
  onDiscard(): void;
};

function BridgeForm({ saved, revision, saving, saveError, save, onDiscard }: FormProps) {
  const runTest = useRpc(testRpc);
  const storeKey = useRpc(setKeyRpc);
  const keyStatus = useRpc(keyStatusRpc);
  const [edits, setEdits] = useState<Edits>({});
  const keyInput = useRef<SettingsInputHandle>(null);
  const [key, setKey] = useState("");
  // Whether a key is stored for the saved URL; undefined until the daemon says.
  const [keySaved, setKeySaved] = useState<boolean>();
  const [keyNote, setKeyNote] = useState<string | null>(null);
  const [savingKey, setSavingKey] = useState(false);
  const [test, setTest] = useState<string | null>(null);
  const [testing, setTesting] = useState(false);
  const [copied, setCopied] = useState<string | null>(null);

  const checkKey = () =>
    keyStatus({}).then(
      (status) => {
        if (status.revision === revision) setKeySaved(status.saved);
      },
      () => setKeyNote("Could not ask the daemon whether a key is saved."),
    );
  useEffect(() => void checkKey(), []);

  const edit = (patch: Edits) => {
    setEdits((current) => ({ ...current, ...patch }));
    // A test result describes the fields as they were.
    setTest(null);
  };
  const next = draftValues(saved, edits);
  const urlError = next.url ? urlProblem(next.url) : null;
  const headerError = headerNameProblem(next.authHeader);
  const lengthError = !Number.isInteger(next.textMax) || next.textMax < 200 || next.textMax > 100_000 ? "A whole number from 200 to 100000." : null;
  const dirty = (Object.keys(next) as (keyof BridgeSettings)[]).some((name) => next[name] !== saved[name]);
  const urlUnchanged = next.url === saved.url;
  const savedUrlOk = !!saved.url && !urlProblem(saved.url);
  const canTest = saved.enabled && savedUrlOk && keySaved === true && urlUnchanged && !headerError;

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
          disabled={saving || savingKey}
          label="Key"
          hint={
            !savedUrlOk
              ? "Save an https webhook URL first. A key is stored for that URL only."
              : !urlUnchanged
                ? "Save the new URL first. A key is stored for one URL; a new URL needs its key again."
                : keySaved === true
                  ? "A key is saved for this URL. No app can read it back; type a new one to replace it."
                  : keySaved === false
                    ? "No key is saved for this URL."
                    : (keyNote ?? "Checking for a saved key…")
          }
          placeholder={keySaved ? "••••••••" : "key"}
          secureTextEntry
          ref={keyInput}
          onChangeText={setKey}
        />
        <SettingsAction
          label="Save key"
          hint={keyNote ?? "Stores the key for the saved URL on the daemon host, in a file only the daemon's user can read."}
          actionLabel={savingKey ? "Saving…" : "Save key"}
          disabled={!key.trim() || !urlUnchanged || !savedUrlOk || savingKey || saving}
          onPress={() => {
            setSavingKey(true);
            storeKey({ revision, url: saved.url, key })
              .then(
                (result) => {
                  setKeyNote(result.message);
                  if (!result.ok) return;
                  keyInput.current?.replaceText("");
                  setKey("");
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
          hint={saveError ?? "Applies to the next send. A new bot name reaches an agent when it next opens. A new URL needs its key saved again."}
          actionLabel={saving ? "Saving…" : "Save"}
          disabled={!dirty || !!urlError || !!headerError || !!lengthError || saving}
          onPress={() => void save(next, revision)}
        />
        <SettingsAction
          label="Discard changes"
          hint="Puts every field back to the saved settings."
          actionLabel="Discard"
          disabled={!dirty || saving}
          onPress={onDiscard}
        />
        <SettingsAction
          label="Send test"
          hint={
            test ??
            (canTest
              ? `Sends one test message to the saved URL with the key in the ${next.authHeader} header, as shown above, saved or not.`
              : "Save with Enabled on and an https URL, then save a key for it.")
          }
          actionLabel={testing ? "Sending…" : "Send test"}
          disabled={!canTest || testing}
          onPress={() => {
            setTesting(true);
            runTest({ revision, authHeader: next.authHeader })
              .then(
                (result) =>
                  setTest(
                    !result.ok && /HTTP 40[13]\b/.test(result.message)
                      ? `${result.message} If the routine checks another header, change Auth header and test again.`
                      : result.message,
                  ),
                () => setTest("Not delivered: the daemon did not answer."),
              )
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
