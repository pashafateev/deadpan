/**
 * What the page knows about the server's password gate. It starts `unknown`:
 * only the server can say, through `GET /api/session` or by refusing a hello.
 */
export type GateKnowledge = 'unknown' | 'open' | 'required';

/** Why the last password attempt did not unlock the table. */
export type AuthFailure = 'wrong-password' | 'rate-limited' | 'unreachable' | 'failed';

export interface GateView {
  gate: GateKnowledge;
  /** The password prompt is showing. */
  authRequired: boolean;
  /** The prompt is showing because the server refused a session this browser had stored. */
  sessionRejected: boolean;
  failure: AuthFailure | null;
}

/** The line under the page title. Nothing until the page knows which kind of server it is talking to. */
export function headerNotice({ gate, authRequired }: GateView): string | null {
  // A prompt on screen means the server refused a hello, whatever the check has said so far.
  if (authRequired || gate === 'required') return 'Private table · Password protected.';
  if (gate === 'open') {
    return 'Local development · Unauthenticated. Both tabs and the server must run on this computer. Not for public play.';
  }
  return null;
}

const FAILURES: Record<AuthFailure, string> = {
  'wrong-password': 'Wrong password. Try again.',
  'rate-limited': 'Too many wrong passwords. Wait a minute, then try again.',
  unreachable: 'Could not reach the table. Check your connection and try again.',
  failed: 'Could not check the password. Try again.',
};

/** The line beside the password field: a plain request, or what went wrong with the last attempt. */
export function passwordPrompt(
  { authRequired, sessionRejected, failure }: GateView,
): { text: string; tone: 'plain' | 'error' } | null {
  if (!authRequired) return null;
  if (failure) return { text: FAILURES[failure], tone: 'error' };
  return {
    text: sessionRejected ? 'Your saved session is no longer valid. Enter the table password again.' : 'Enter the table password.',
    tone: 'plain',
  };
}
