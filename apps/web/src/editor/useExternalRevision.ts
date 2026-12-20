import { useEffect, useRef } from 'react';
import { deckApi } from '../api/endpoints';

const POLL_MS = 2000;

/** 串行轮询。失败或服务重启不抹掉已见修订号，首次响应也检查打开稿件后的外部改动。 */
export function useExternalRevision(deckId: string, onChange: (version?: number) => void) {
  const onChangeRef = useRef(onChange);
  onChangeRef.current = onChange;

  useEffect(() => {
    let alive = true;
    let timer: ReturnType<typeof setTimeout>;
    let seen: number | null | undefined;
    const tick = async () => {
      const sync = await deckApi.sync(deckId).catch(() => null);
      if (!alive) return;
      if (sync && sync.externalRevision !== null && sync.externalRevision !== seen) {
        if (seen !== undefined || sync.deckVersion !== undefined) onChangeRef.current(sync.deckVersion);
        seen = sync.externalRevision;
      } else if (sync && seen === undefined) {
        seen = null;
      }
      timer = setTimeout(tick, POLL_MS);
    };
    void tick();
    return () => {
      alive = false;
      clearTimeout(timer);
    };
  }, [deckId]);
}
