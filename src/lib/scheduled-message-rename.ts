/**
 * A pet / customer was renamed → pending scheduled messages must carry the new name
 * (נדב 1/12/2026: reminders and follow-ups queued before the rename kept the old dog name;
 * moving the appointment "fixed" it only because that rebuilds the messages). Pure.
 *
 * Template params are replaced only on an exact match (the param IS the name); the free-text
 * body only where the old name stands as a whole word (not inside another word).
 */
type Step = { name?: string; params?: unknown[] };

function replaceWord(text: string, oldName: string, newName: string): string {
  const escaped = oldName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return text.replace(new RegExp(`(?<![\\p{L}\\p{N}])${escaped}(?![\\p{L}\\p{N}])`, "gu"), newName);
}

/** The payload with the new name, or null when nothing changed (or the payload is unreadable). */
export function renameInPayload(payloadJson: string | null | undefined, oldName: string, newName: string): string | null {
  const from = (oldName ?? "").trim();
  const to = (newName ?? "").trim();
  if (!payloadJson || !from || !to || from === to) return null;
  let payload: Record<string, unknown>;
  try {
    payload = JSON.parse(payloadJson);
  } catch {
    return null;
  }
  if (!payload || typeof payload !== "object") return null;
  let changed = false;
  const swapParams = (params: unknown) =>
    Array.isArray(params)
      ? params.map((p) => {
          if (typeof p === "string" && p.trim() === from) { changed = true; return to; }
          return p;
        })
      : params;

  if (Array.isArray(payload.templateChain)) {
    payload.templateChain = (payload.templateChain as Step[]).map((s) =>
      s && typeof s === "object" ? { ...s, params: swapParams(s.params) } : s
    );
  }
  if (Array.isArray(payload.metaTemplateParams)) payload.metaTemplateParams = swapParams(payload.metaTemplateParams);
  for (const key of ["body", "message", "text"] as const) {
    const v = payload[key];
    if (typeof v === "string") {
      const next = replaceWord(v, from, to);
      if (next !== v) { payload[key] = next; changed = true; }
    }
  }
  return changed ? JSON.stringify(payload) : null;
}
