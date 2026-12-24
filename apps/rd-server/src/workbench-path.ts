import { isWorkbenchBasePath } from '@starmeta-ai/contracts/rd';

/** The deployment owns this prefix. Never derive it from a request or a forwarded header. */
export function workbenchPath(value = ''): string {
  if (!isWorkbenchBasePath(value)) {
    throw new Error('p1_auth_config_invalid:STARMATE_P1_BASE_PATH');
  }
  return value;
}
