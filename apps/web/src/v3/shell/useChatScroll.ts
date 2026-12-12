import { useLayoutEffect, useRef, useState } from 'react';

/** Stream into the bottom of a conversation without moving someone reading an earlier turn. */
export function useChatScroll(scope: string | undefined, active: boolean) {
  const ref = useRef<HTMLDivElement>(null);
  const follow = useRef(true);
  const [away, setAway] = useState(false);
  const latest = () => {
    follow.current = true;
    setAway(false);
    if (ref.current) ref.current.scrollTop = ref.current.scrollHeight;
  };
  useLayoutEffect(() => {
    const box = ref.current;
    follow.current = true;
    setAway(false);
    if (!box) return;
    if (!active) { box.scrollTop = 0; return; }
    const onResize = () => { if (follow.current) box.scrollTop = box.scrollHeight; };
    const onScroll = () => {
      follow.current = box.scrollHeight - box.clientHeight - box.scrollTop < 40;
      setAway(!follow.current);
    };
    const size = new ResizeObserver(onResize);
    size.observe(box);
    if (box.firstElementChild) size.observe(box.firstElementChild);
    onResize();
    box.addEventListener('scroll', onScroll);
    return () => { size.disconnect(); box.removeEventListener('scroll', onScroll); };
  }, [scope, active]);
  return { ref, latest, away: active && away };
}
