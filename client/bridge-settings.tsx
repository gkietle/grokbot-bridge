import { useRpc, useSettings } from "@getpaseo/plugin/client";
import { Loading, copyText, SettingsAction, SettingsCard, SettingsInput, SettingsRow, SettingsSection, SettingsSwitch } from "@getpaseo/plugin/client/ui";
import { useState } from "react";
import { protocolVersion, routineTemplate } from "../shared/routine";
import { bridgeSettings, parseHeader, testRpc } from "../shared/settings";
import { draftValues, type Edits } from "./draft";

export function BridgeSettingsScreen() {
  const settings = useSettings(bridgeSettings);
  const runTest = useRpc(testRpc);
  const [edits, setEdits] = useState<Edits>({});
  // Clear marks the saved Key and Header to be removed on Save.
  const [clear, setClear] = useState(false);
  const [test, setTest] = useState<string | null>(null);
  const [testing, setTesting] = useState(false);
  const [copied, setCopied] = useState<string | null>(null);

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

  const saved = settings.values;
  const edit = (patch: Edits) => setEdits((current) => ({ ...current, ...patch }));
  const next = draftValues(saved, edits, clear);
  const urlError = next.url && !/^https:\/\/\S+$/.test(next.url) ? "Use the https URL of the bot's webhook." : null;
  const parsedHeader = edits.header?.trim() ? parseHeader(edits.header.trim()) : null;
  const headerError = parsedHeader && "error" in parsedHeader ? `Header ${parsedHeader.error}.` : null;
  const lengthError = !Number.isInteger(next.textMax) || next.textMax < 200 || next.textMax > 100_000 ? "A whole number from 200 to 100000." : null;
  const dirty = JSON.stringify(next) !== JSON.stringify(saved);
  const ready = saved.enabled && !!saved.url && !!(saved.key || saved.header);

  return (
    <SettingsSection title="Grok Bot bridge">
      <SettingsCard>
        <SettingsSwitch
          label="Enabled"
          hint="Off: agents opened from now on get no grokbot_send, and sends are refused. The URL and key stay saved. Back on: an agent gets the tool when it next opens."
          value={next.enabled}
          disabled={settings.saving}
          onValueChange={(enabled) => edit({ enabled })}
        />
        <SettingsInput
          disabled={settings.saving}
          label="Webhook URL"
          hint="The POST URL of the bot routine that receives the messages."
          initialValue={saved.url}
          placeholder="https://…"
          error={urlError}
          onChangeText={(url) => edit({ url })}
        />
        <SettingsInput
          disabled={settings.saving}
          label="Key"
          hint={
            !saved.key
              ? "Sent as Authorization: Bearer <key> and X-Automation-Key: <key>."
              : next.key
                ? "A key is saved. Type a new one to replace it."
                : "The saved key is removed on Save. Type one to set a key."
          }
          placeholder={saved.key ? "••••••••" : "key"}
          secureTextEntry
          onChangeText={(key) => edit({ key })}
        />
        <SettingsInput
          disabled={settings.saving}
          label="Header"
          hint={
            !saved.header
              ? 'A whole header line, "Name: value", sent as is. Replaces a header of the same name.'
              : next.header
                ? "A header is saved. Type a new one to replace it."
                : "The saved header is removed on Save. Type one to set a header."
          }
          placeholder={saved.header ? "••••••••" : "Authorization: Bearer …"}
          secureTextEntry
          error={headerError}
          onChangeText={(header) => edit({ header })}
        />
        <SettingsAction
          label="Clear saved Key and Header"
          hint={clear ? "Both are removed when you press Save." : "Removes the saved Key and Header on the next Save."}
          actionLabel="Clear"
          disabled={(!saved.key && !saved.header) || settings.saving}
          onPress={() => setClear(true)}
        />
        <SettingsInput
          disabled={settings.saving}
          label="Bot name"
          hint="How agents see the bot in the tool and its instructions."
          initialValue={saved.botName}
          placeholder="Grok Bot"
          onChangeText={(botName) => edit({ botName })}
        />
        <SettingsInput
          disabled={settings.saving}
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
            settings.saveError ??
            "Applies to the next send. A new bot name reaches an agent when it next opens. A URL on another host removes the saved Key and Header unless you type them again."
          }
          actionLabel={settings.saving ? "Saving…" : "Save"}
          disabled={!dirty || !!urlError || !!headerError || !!lengthError || settings.saving}
          onPress={() =>
            void settings.save(next, settings.revision).then((ok) => {
              if (ok) {
                setEdits({});
                setClear(false);
              }
            })
          }
        />
        <SettingsAction
          label="Send test"
          hint={test ?? (ready ? "Sends one test message with the saved settings." : "Save an enabled URL with a key or header first.")}
          actionLabel={testing ? "Sending…" : "Send test"}
          disabled={!ready || dirty || testing}
          onPress={() => {
            setTesting(true);
            runTest({})
              .then((r) => setTest(r.message), (error) => setTest(String(error)))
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
