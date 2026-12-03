import type { BridgeSettings } from "../shared/settings";

// Drafts as typed; Message length stays text until it is checked.
export type Edits = Partial<Omit<BridgeSettings, "textMax">> & { textMax?: string };

const defaultPorts: Record<string, string> = { https: "443", http: "80" };

// The origin of a URL as typed, "scheme://host:port" lowercased with the scheme's default port
// filled in; "" when it has none. Parsed by hand: the app's runtime may lack a full URL class.
// A URL with a backslash, which fetch reads as "/", or any character outside printable ASCII has
// no origin here, so the regex can never see another host than fetch would.
function originOf(url: string): string {
  if (/[^\x21-\x7e]|\\/.test(url.trim())) return "";
  const match = /^([a-z][a-z0-9+.-]*):\/\/(?:[^/?#@]*@)?(\[[^\]/?#@]*\]|[^/?#:@]*)(?::(\d*))?(?=[/?#]|$)/i.exec(url.trim());
  if (!match?.[2]) return "";
  const scheme = match[1].toLowerCase();
  return `${scheme}://${match[2].toLowerCase()}:${match[3] || defaultPorts[scheme] || ""}`;
}

// Whether the saved Key and Header still go with the URL: only while its origin (scheme, host,
// port) stays the same, so a credential never reaches an origin it was not typed for. Before any
// URL is saved, a saved credential is meant for the first one.
export function keepsCredentials(savedUrl: string, url: string): boolean {
  if (!savedUrl.trim()) return true;
  const saved = originOf(savedUrl);
  return saved !== "" && saved === originOf(url);
}

// The settings a Save stores. The Key and Header fields never show the saved values, so an empty
// field keeps the saved one, unless Clear was pressed or the URL moved to another origin.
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
