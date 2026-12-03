import type { BridgeSettings } from "../shared/settings";

// Drafts as typed; Message length stays text until it is checked.
export type Edits = Partial<Omit<BridgeSettings, "textMax">> & { textMax?: string };

// The host and port a URL points to, as typed; "" when there is none.
function hostOf(url: string): string {
  return /^[a-z][a-z0-9+.-]*:\/\/([^/?#\s]*)/i.exec(url.trim())?.[1].toLowerCase() ?? "";
}

// Whether the saved Key and Header still go with the URL: not when it now points to another
// host, so a credential never reaches a host it was not typed for. Before any URL is saved, a
// saved credential is meant for the first one.
export function keepsCredentials(savedUrl: string, url: string): boolean {
  return !savedUrl.trim() || hostOf(savedUrl) === hostOf(url);
}

// The settings a Save stores. The Key and Header fields never show the saved values, so an empty
// field keeps the saved one, unless Clear was pressed or the URL moved to another host.
export function draftValues(saved: BridgeSettings, edits: Edits, clear: boolean): BridgeSettings {
  const url = (edits.url ?? saved.url).trim();
  const keep = !clear && keepsCredentials(saved.url, url);
  return {
    enabled: edits.enabled ?? saved.enabled,
    url,
    key: edits.key?.trim() || (keep ? saved.key : ""),
    header: edits.header?.trim() || (keep ? saved.header : ""),
    botName: (edits.botName ?? saved.botName).trim() || "Grok Bot",
    textMax: edits.textMax === undefined ? saved.textMax : Number(edits.textMax),
  };
}
