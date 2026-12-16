/** Check the declared connection only. Keep addresses and credentials out of reports. */
export function inspectKsadkConfiguration(env: NodeJS.ProcessEnv) {
  let validManagerOrigin = false;
  try {
    const url = new URL(env.E2B_API_URL ?? '');
    validManagerOrigin = !/\s/.test(env.E2B_API_URL ?? '') &&
      url.protocol === 'https:' && url.pathname === '/' && !url.username && !url.password && !url.search && !url.hash;
  } catch { /* missing or invalid origin */ }
  const domain = env.E2B_DOMAIN;
  const checks = {
    remoteE2bBackend: (env.KSADK_SANDBOX_BACKEND || 'e2b').trim().toLowerCase() === 'e2b',
    managerOrigin: validManagerOrigin,
    instanceDomainValidIfSet: !domain || /^[a-z\d](?:[a-z\d-]*[a-z\d])?(?:\.[a-z\d](?:[a-z\d-]*[a-z\d])?)*$/i.test(domain),
    managementKey: Boolean(env.E2B_API_KEY?.trim()),
    template: Boolean(env.KSADK_SANDBOX_TEMPLATE_ID?.trim() || env.KSADK_SKILL_RUNTIME_TEMPLATE_ID?.trim()),
    internetDisabled: /^(?:0|false|no|off)$/i.test(
      (env.KSADK_SANDBOX_ALLOW_INTERNET_ACCESS ?? env.KSADK_SKILL_RUNTIME_ALLOW_INTERNET_ACCESS ?? '').trim()),
  };
  return { configurationComplete: Object.values(checks).every(Boolean), checks, scope: 'offline_configuration',
    deliveryVerification: 'requires_admitted_pod' } as const;
}
