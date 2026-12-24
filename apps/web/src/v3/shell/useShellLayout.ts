import { useEffect, useState } from 'react';
import type { ShellRoute } from './route';

const query = '(max-width: 900px)';
type Sheet = 'nav' | 'detail';
const focusable = 'button:not([disabled]), input:not([disabled]), textarea, select, [href], [tabindex="0"], summary';

export function useShellLayout(route: ShellRoute, modal: boolean, closeModal: () => void) {
  const [narrow, setNarrow] = useState(() => matchMedia(query).matches);
  const [sheet, show] = useState<Sheet>();
  useEffect(() => {
    const media = matchMedia(query);
    const change = () => { setNarrow(media.matches); show(undefined); };
    const resize = () => {
      const root = document.querySelector<HTMLElement>('.sm-shell');
      if (root) root.style.setProperty('--viewport', (window.visualViewport?.height ?? innerHeight) + 'px');
      if (media.matches && document.activeElement instanceof HTMLTextAreaElement) document.activeElement.scrollIntoView({ block: 'nearest' });
    };
    const details = () => { if (media.matches) show('detail'); };
    media.addEventListener('change', change);
    window.visualViewport?.addEventListener('resize', resize);
    window.addEventListener('sm-focus', details);
    window.addEventListener('sm-open-right', details);
    resize();
    return () => {
      media.removeEventListener('change', change);
      window.visualViewport?.removeEventListener('resize', resize);
      window.removeEventListener('sm-focus', details);
      window.removeEventListener('sm-open-right', details);
    };
  }, []);
  useEffect(() => {
    show(narrow && route.name === 'group' && route.delivery ? 'detail' : undefined);
  }, [route, narrow]);
  useEffect(() => {
    if (!sheet && !modal) return;
    const previous = document.activeElement as HTMLElement | null;
    const panel = () => document.querySelector<HTMLElement>(modal ? '.sm-shell [role="dialog"]'
      : sheet === 'nav' ? '.shell > aside' : '.shell > .pane:last-child');
    const focus = () => {
      const root = panel();
      if (!root) return;
      const first = root.querySelector<HTMLElement>('.delivery-open > .ph button, input:not([disabled]),textarea') ??
        [...root.querySelectorAll<HTMLElement>(focusable)].find(el => el.getClientRects().length);
      first?.focus();
    };
    const watch = new MutationObserver(() => { if (panel() && !panel()?.contains(document.activeElement)) focus(); });
    if (!panel()) watch.observe(document.body, { childList: true, subtree: true });
    else focus();
    const handle = (e: KeyboardEvent) => {
      if (e.key === 'Escape') { e.preventDefault(); if (modal) closeModal(); else show(undefined); return; }
      if (e.key !== 'Tab') return;
      const nodes = [...panel()?.querySelectorAll<HTMLElement>(focusable) ?? []].filter(el => el.getClientRects().length);
      if (!nodes.length) return;
      if (document.activeElement === nodes.at(e.shiftKey ? 0 : -1)) {
        e.preventDefault(); nodes.at(e.shiftKey ? -1 : 0)?.focus();
      }
    };
    document.addEventListener('keydown', handle);
    return () => { watch.disconnect(); document.removeEventListener('keydown', handle); previous?.focus(); };
  }, [sheet, modal, closeModal]);
  return { sheet, narrow, show };
}
