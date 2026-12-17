/** The deployment owns this prefix. Never derive it from a request or a forwarded header. */
export function workbenchPath(value = ''): string {
  if (!value) return '';
  if (!/^\/[a-z0-9][a-z0-9_-]{0,62}$/.test(value) || value === '/healthz' || value === '/readyz') {
    throw new Error('p1_auth_config_invalid:STARMATE_P1_BASE_PATH');
  }
  return value;
}
