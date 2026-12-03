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
