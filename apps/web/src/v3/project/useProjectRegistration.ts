import { useCallback, useEffect, useState } from 'react';
import { oidcMode } from '../../rd-transport';
import type { Overview } from '../types';

/** 两套工作台都只按服务端返回的登记权限开放表单，管理现有项目不能代替登记权限。 */
export function useProjectRegistration(overview: Overview | null) {
  const registration = overview?.projectRegistration;
  const available = overview !== null && !overview.preview;
  const administrative = available && (oidcMode
    ? registration?.allowed === true && Boolean(registration.issuer?.trim())
    : registration?.allowed ?? true);
  const personal = available && oidcMode && registration?.issuer?.trim() ? registration.selfService : undefined;
  const allowed = administrative || Boolean(personal);
  const publisher = overview?.publisher ?? overview?.connections?.publisher;
  const defaultPublisher: Overview['publisher'] = publisher === 'fake' || publisher === 'gitlab' || publisher === 'github' ? publisher : undefined;
  const [requested, setRequested] = useState(false);
  const [authorizationError, setAuthorizationError] = useState<string>();
  const close = useCallback(() => { setRequested(false); setAuthorizationError(undefined); }, []);

  useEffect(() => {
    if (!allowed) close();
    if (!available) return;
    const url = new URL(location.href);
    const outcome = url.searchParams.get('repository-connection');
    if (outcome !== 'denied' && outcome !== 'failed') return;
    url.searchParams.delete('repository-connection');
    history.replaceState(history.state, '', url);
    if (!allowed) return;
    setAuthorizationError(outcome === 'denied' ? 'GitHub 授权未完成，请确认当前账号和选中的仓库。' : '接入未完成，请重试或检查仓库权限。');
    setRequested(true);
  }, [allowed, available, close]);

  return {
    allowed, available, open: requested && allowed, show: () => setRequested(true), close,
    props: { personal, administrative, defaultPublisher, ownerIssuer: registration?.issuer, authorizationError },
  };
}
