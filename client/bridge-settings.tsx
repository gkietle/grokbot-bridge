import { useRpc, useSettings } from "@getpaseo/plugin/client";
import { Loading, copyText, SettingsAction, SettingsCard, SettingsInput, SettingsRow, SettingsSection, SettingsSwitch } from "@getpaseo/plugin/client/ui";
import { useState } from "react";
import { protocolVersion, routineTemplate } from "../shared/routine";
import { type BridgeSettings, bridgeSettings, parseHeader, testRpc } from "../shared/settings";

// Drafts as typed; Message length stays text until it is checked.
type Edits = Partial<Omit<BridgeSettings, "textMax">> & { textMax?: string };

export function BridgeSettingsScreen() {
  const settings = useSettings(bridgeSettings);
  const runTest = useRpc(testRpc);
  const [edits, setEdits] = useState<Edits>({});
  const [test, setTest] = useState<string | null>(null);
  const [testing, setTesting] = useState(false);
  // The secret fields (Key, Header) start empty and never show the saved value, so an empty field
  // keeps it; Clear marks both to be removed on Save.
  const [clear, setClear] = useState({ key: false, header: false });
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
  const textMax = edits.textMax === undefined ? saved.textMax : Number(edits.textMax);
  const next: BridgeSettings = {
    enabled: edits.enabled ?? saved.enabled,
    url: (edits.url ?? saved.url).trim(),
    key: edits.key?.trim() || (clear.key ? "" : saved.key),
    header: edits.header?.trim() || (clear.header ? "" : saved.header),
    botName: (edits.botName ?? saved.botName).trim() || "Grok Bot",
    textMax,
  };
  const urlError = next.url && !/^https:\/\/\S+$/.test(next.url) ? "Use the https URL of the bot's webhook." : null;
  const parsedHeader = edits.header?.trim() ? parseHeader(edits.header.trim()) : null;
  const headerError = parsedHeader && "error" in parsedHeader ? `Header ${parsedHeader.error}.` : null;
  const lengthError = !Number.isInteger(textMax) || textMax < 200 || textMax > 100_000 ? "A whole number from 200 to 100000." : null;
  const dirty = JSON.stringify(next) !== JSON.stringify(saved);
  const ready = saved.enabled && !!saved.url && !!(saved.key || saved.header);

  return (
    <SettingsSection title="Grok Bot bridge">
      <SettingsCard>
        <SettingsSwitch
          label="Enabled"
          hint="Off: agents opened from now on get no grokbot_send, and sends are refused. The URL and key stay saved."
          value={next.enabled}
          disabled={settings.saving}
          onValueChange={(enabled) => setEdits({ ...edits, enabled })}
        />
        <SettingsInput
          disabled={settings.saving}
          label="Webhook URL"
          hint="The POST URL of the bot routine that receives the messages."
          initialValue={saved.url}
          placeholder="https://…"
          error={urlError}
          onChangeText={(url) => setEdits({ ...edits, url })}
        />
        <SettingsInput
          disabled={settings.saving}
          label="Key"
          hint={saved.key ? "A key is saved. Type a new one to replace it." : "Sent as Authorization: Bearer <key> and X-Automation-Key: <key>."}
          placeholder={saved.key ? "••••••••" : "key"}
          secureTextEntry
          onChangeText={(key) => setEdits({ ...edits, key })}
        />
        <SettingsInput
          disabled={settings.saving}
          label="Header"
          hint={saved.header ? "A header is saved. Type a new one to replace it." : 'A whole header line, "Name: value", sent as is. Replaces a header of the same name.'}
          placeholder={saved.header ? "••••••••" : "Authorization: Bearer …"}
          secureTextEntry
          error={headerError}
          onChangeText={(header) => setEdits({ ...edits, header })}
        />
        <SettingsAction
          label="Clear saved Key and Header"
          hint={clear.key || clear.header ? "Both are removed when you press Save." : "Removes the saved Key and Header on the next Save."}
          actionLabel="Clear"
          disabled={(!saved.key && !saved.header) || settings.saving}
          onPress={() => setClear({ key: true, header: true })}
        />
        <SettingsInput
          disabled={settings.saving}
          label="Bot name"
          hint="How agents see the bot in the tool and its instructions."
          initialValue={saved.botName}
          placeholder="Grok Bot"
          onChangeText={(botName) => setEdits({ ...edits, botName })}
        />
        <SettingsInput
          disabled={settings.saving}
          label="Message length"
          hint="The most characters one message may carry."
          initialValue={String(saved.textMax)}
          placeholder="8000"
          error={lengthError}
          onChangeText={(value) => setEdits({ ...edits, textMax: value })}
        />
        <SettingsAction
          label="Save"
          hint={settings.saveError ?? "Applies to the next send. A new bot name reaches an agent when it next opens. A new URL keeps the saved Key and Header: clear or replace them for another endpoint."}
          actionLabel={settings.saving ? "Saving…" : "Save"}
          disabled={!dirty || !!urlError || !!headerError || !!lengthError || settings.saving}
          onPress={() =>
            void settings.save(next, settings.revision).then((ok) => {
              if (ok) {
                setEdits({});
                setClear({ key: false, header: false });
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
