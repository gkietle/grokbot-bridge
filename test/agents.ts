export const t0 = Date.parse("2026-12-16T10:00:00.000Z");
export const iso = (ms: number) => new Date(ms).toISOString();

// A Paseo agent snapshot with the fields the watcher reads: idle, prompted once, no labels.
export function snapshot(id: string, fields: Record<string, unknown> = {}) {
  return { id, status: "idle", createdAt: iso(t0), updatedAt: iso(t0), lastUserMessageAt: iso(t0), labels: {}, pendingPermissions: [], ...fields };
}
