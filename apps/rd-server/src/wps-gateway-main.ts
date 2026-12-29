import { meetingConfig } from './wps-meeting-config';
import { readFileSync } from 'node:fs';
import { WpsSharedApp, WpsPilot } from '@starmeta-ai/contracts/rd';
import { launchWpsGateway } from './wps-gateway';

function required(name: string): string {
  const value = process.env['STARMATE_WPS_' + name]?.trim();
  if (!value) throw new Error('wps.gateway_configuration_missing');
  return value;
}

try {
  const pilot = WpsPilot.parse(JSON.parse(required('PILOT')));
  const personal = process.env.STARMATE_WPS_PERSONAL_APP_ID !== undefined ||
    process.env.STARMATE_WPS_PERSONAL_APP_SECRET_FILE !== undefined;
  const gateway = await launchWpsGateway({
    ...(personal ? { personalApp: {
      appId: required('PERSONAL_APP_ID'),
      appSecret: readFileSync(required('PERSONAL_APP_SECRET_FILE'), 'utf8').trimEnd(),
    } } : {}),
    host: process.env.STARMATE_WPS_GATEWAY_HOST?.trim() || '127.0.0.1',
    port: Number(process.env.STARMATE_WPS_GATEWAY_PORT ?? '8443'),
    tlsDir: required('TLS_DIR'), dataDir: required('DATA_DIR'), pilot,
    appId: required('APP_ID'), companyId: required('COMPANY_ID'),
    syncPrivate: process.env.STARMATE_WPS_PRIVATE_SYNC === '1',
    syncGroups: process.env.STARMATE_WPS_GROUP_SYNC ? JSON.parse(process.env.STARMATE_WPS_GROUP_SYNC) : undefined,
    sharedApp: WpsSharedApp.optional().parse(process.env.STARMATE_WPS_SHARED_APP),
    ...meetingConfig(process.env, pilot),
    cliPath: process.env.STARMATE_WPS_CLI_PATH,
    webOrigin: process.env.STARMATE_WPS_WEB_ORIGIN,
    httpProxy: process.env.STARMATE_WPS_HTTP_PROXY?.trim(),
    proxyServerName: process.env.STARMATE_WPS_PROXY_SERVER_NAME?.trim(),
    proxyTlsDir: process.env.STARMATE_WPS_PROXY_TLS_DIR?.trim(),
    appSecret: readFileSync(required('APP_SECRET_FILE'), 'utf8').trimEnd(),
  });
  const stop = () => { void gateway.close(); };
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
} catch {
  console.error('WPS 网关启动失败，请核对证书、试点配置、企业授权以及数据目录。');
  process.exitCode = 1;
}
