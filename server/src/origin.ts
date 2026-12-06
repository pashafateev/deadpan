/** Browser requests must come from a loopback web origin, not an arbitrary site.
 * Native local clients may omit Origin; browser WebSocket clients cannot. */
export function isLocalDevelopmentOrigin(origin: string | undefined): boolean {
  if (origin === undefined) return true;
  try {
    const url = new URL(origin);
    return (url.protocol === 'http:' || url.protocol === 'https:')
      && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)
      && url.username === '' && url.password === ''
      && url.origin === origin;
  } catch {
    return false;
  }
}

/** A browser origin as it appears in an Origin header: scheme, host, optional port. */
export function isWebOrigin(value: string): boolean {
  try {
    const url = new URL(value);
    return (url.protocol === 'http:' || url.protocol === 'https:') && url.origin === value;
  } catch {
    return false;
  }
}

/** With ALLOWED_ORIGINS configured, only those exact origins (and native clients
 * without an Origin header) are accepted; otherwise the loopback default applies. */
export function isAllowedOrigin(origin: string | undefined, allowed: readonly string[] | null): boolean {
  if (allowed === null) return isLocalDevelopmentOrigin(origin);
  return origin === undefined || allowed.includes(origin);
}
