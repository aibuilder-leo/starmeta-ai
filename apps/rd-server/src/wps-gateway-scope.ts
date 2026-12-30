import { P1IntegrationId, requestHash, type WpsPilot, type WpsSharedApp } from '@starmeta-ai/contracts/rd';

// Only the transport changes. Rotating the RPC scope must not invalidate stored personal grants.
export function wpsGatewayScopes(companyId: string, pilot: WpsPilot, role: WpsSharedApp | undefined,
  expectedAppId: string | undefined, web?: { origin: string; appId: string }) {
  const parts: unknown[] = [companyId, pilot];
  if (expectedAppId !== undefined) {
    const id = P1IntegrationId.parse(expectedAppId);
    if (web && web.appId !== id) throw new Error('wps_web_app_mismatch');
    parts.push({ appId: id, role: role ?? 'standalone' });
  }
  return {
    scope: requestHash(parts),
    loginScope: web && requestHash([...parts, web.origin, web.appId]),
  };
}
