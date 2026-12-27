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

/**
 * An origin as it appears in an Origin header: scheme, host, optional port.
 * Besides http(s), accepts `capacitor://host`, which is what Capacitor's iOS
 * shell sends (`capacitor://localhost`); its Android shell uses http(s).
 */
export function isWebOrigin(value: string): boolean {
  try {
    const url = new URL(value);
    if (url.protocol === 'http:' || url.protocol === 'https:') return url.origin === value;
    // A custom scheme has no origin of its own in the URL standard ("null"),
    // so compare against the scheme and host directly.
    return url.protocol === 'capacitor:' && url.host !== ''
      && value === `capacitor://${url.host}` && value === value.toLowerCase();
  } catch {
    return false;
  }
}

/** With ALLOWED_ORIGINS configured, only those exact origins are accepted;
 * otherwise the loopback default applies. Native clients without an Origin
 * header are accepted in development and refused in production. */
export function isAllowedOrigin(
  origin: string | undefined,
  allowed: readonly string[] | null,
  production = false,
): boolean {
  if (origin === undefined) return !production;
  if (allowed === null) return isLocalDevelopmentOrigin(origin);
  return allowed.includes(origin);
}
