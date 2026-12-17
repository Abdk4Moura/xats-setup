// An agent's purpose: a short human label ("lifecycle lane", "integrator")
// that says what a session is for, separate from `role`. `role` stays the
// structural marker the bus routes on (__peer_shadow__, __channel_proxy__,
// broadcast_to_role targets); the purpose is only shown and filtered on.
//
// This is the one place a purpose is accepted. Every writer (register over
// REST or MCP, set_purpose, peer shadows) passes through it.

export const PURPOSE_MAX_LENGTH = 80

/**
 * `undefined` keeps whatever the row already has; an empty string clears it;
 * anything else is trimmed, collapsed to one line and bounded. Control
 * characters are rejected, not stripped: a label is shown verbatim in other
 * sessions' context and must not carry terminal escapes or fake lines.
 */
export function normalizePurpose(raw: unknown): { ok: string | null | undefined } | { error: 'invalid_purpose' } {
  if (raw === undefined) return { ok: undefined }
  if (raw === null) return { ok: null }
  if (typeof raw !== 'string') return { error: 'invalid_purpose' }
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u2028\u2029]/.test(raw)) return { error: 'invalid_purpose' }
  const text = raw.replace(/\s+/g, ' ').trim()
  if (text.length === 0) return { ok: null }
  if (text.length > PURPOSE_MAX_LENGTH) return { error: 'invalid_purpose' }
  return { ok: text }
}
