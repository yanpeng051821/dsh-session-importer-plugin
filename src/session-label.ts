// Match whole labels only. Keep technical titles such as “排查 UUID 冲突”
// and “升级 claude-opus” intact, including tickets with machine-like suffixes.
const opaqueId = /^(?:[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}|[\da-f]{24,})$/i;
const generatedSlug = /^[^\s/]+[-_]\d{13}[-_][\w.:-]+(?:…|\.{3})?$/;

export function readableLabel(value?: string, sessionId?: string) {
  const text = value?.trim();
  return !text || text === sessionId || opaqueId.test(text) || generatedSlug.test(text) ? undefined : text;
}
