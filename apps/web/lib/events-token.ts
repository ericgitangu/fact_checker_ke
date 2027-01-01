/**
 * Holds the per-submission SSE capability token (`eventsToken` in the 202)
 * across the client-side navigation from /submit to /submissions/:id.
 * sessionStorage is per tab: a tracker opened elsewhere has no token and
 * falls back to polling. Storage can be absent or throw (private mode,
 * blocked site data), which must never break a submit.
 */
const key = (submissionId: string): string => `fck_events_token_${submissionId}`;

export function storeEventsToken(submissionId: string, token: string | undefined): void {
  if (!token) return;
  try {
    sessionStorage.setItem(key(submissionId), token);
  } catch {
    // Live updates degrade to polling; the submission itself succeeded.
  }
}

export function readEventsToken(submissionId: string): string | undefined {
  try {
    return sessionStorage.getItem(key(submissionId)) ?? undefined;
  } catch {
    return undefined;
  }
}
