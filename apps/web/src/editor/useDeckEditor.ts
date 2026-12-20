import { useEffect, useMemo, useSyncExternalStore } from 'react';
import type { Deck, DeckConflictDetails } from '@rcs/shared';
import { ApiError } from '../api/client';
import { deckApi } from '../api/endpoints';
import {
  COALESCE_MS, MAX_HISTORY, applySnapshot, isMetaOnly, sameSnapshot, snapshotOf, type DeckSnapshot,
} from './history';

const SAVE_DEBOUNCE = 800;

export interface UpdateDeckOptions {
  history?: boolean;
  /** 临时试排不要进入保存队列。 */
  persist?: boolean;
}

export type UpdateDeck = (updater: (prev: Deck) => Deck, opts?: UpdateDeckOptions) => void;

export interface DeckHistory {
  canUndo: boolean;
  canRedo: boolean;
  undo: () => void;
  redo: () => void;
}

export type SaveState = 'saved' | 'pending' | 'saving' | 'error' | 'conflict';
export interface SaveConflict {
  reason: 'http_409' | 'external_revision';
  expectedVersion?: number;
  currentVersion?: number;
}

interface EditorState {
  deck: Deck;
  saveState: SaveState;
  conflict?: SaveConflict;
  userEditSeq: number;
  canUndo: boolean;
  canRedo: boolean;
}

type Agent = { running: boolean; stop: () => void };

/** 每个 Workspace 独占一个编辑会话。操作在事件到达时同步入队，避免 React 重放 updater 的副作用。 */
export function createDeckEditor(initial: Deck, onReload: (latest: Deck) => void, getAgent: () => Agent | null) {
  const serverVersionRef = { current: initial.version ?? 1 };
  let state: EditorState = {
    deck: { ...initial, version: serverVersionRef.current,
      lockedBlockIds: initial.lockedBlockIds ?? [], lockedPages: initial.lockedPages ?? [] },
    saveState: 'saved', userEditSeq: 0, canUndo: false, canRedo: false,
  };
  const past: DeckSnapshot[] = [], future: DeckSnapshot[] = [];
  let lastMetaAt: number | undefined;
  const listeners = new Set<() => void>();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let queued: Deck | undefined;
  let sending = false;
  let active = true;
  let reloadSeq = 0;

  function publish(change: Partial<EditorState>) {
    state = { ...state, ...change };
    listeners.forEach(fn => fn());
  }

  function conflict(info: SaveConflict) {
    clearTimeout(timer);
    queued = undefined;
    reloadSeq++;
    publish({ saveState: 'conflict', conflict: info });
    const agent = getAgent();
    if (agent?.running) agent.stop();
  }

  async function flush() {
    if (!active || sending || !queued || state.conflict) return;
    const draft = queued;
    queued = undefined;
    sending = true;
    const expectedVersion = serverVersionRef.current;
    publish({ saveState: 'saving' });
    try {
      const saved = await deckApi.update(draft.id, {
        ...snapshotOf(draft), aiSnapshot: draft.aiSnapshot ?? null, expectedVersion,
      });
      if (!active || state.conflict) return;
      if (saved.version !== expectedVersion + 1) throw new Error('保存返回版本异常');
      serverVersionRef.current = saved.version;
      // 仅接收服务端版本，不用早先发出的稿件覆盖此时的编辑内容。
      publish({ deck: { ...state.deck, version: saved.version }, saveState: queued ? 'pending' : 'saved' });
    } catch (err) {
      if (!active || state.conflict) return;
      if (err instanceof ApiError && err.status === 409) {
        const details = err.details as Partial<DeckConflictDetails> | null;
        conflict({ reason: 'http_409', expectedVersion: details?.expectedVersion ?? expectedVersion,
          currentVersion: details?.currentVersion });
      } else {
        queued ??= draft;
        publish({ saveState: 'error' });
      }
    } finally {
      sending = false;
      if (active && queued && state.saveState === 'pending') void flush();
    }
  }

  function commit(deck: Deck, user: boolean, persist: boolean) {
    let saveState = state.saveState;
    if (persist && !state.conflict) {
      queued = deck;
      saveState = 'pending';
      clearTimeout(timer);
      if (!sending) timer = setTimeout(flush, SAVE_DEBOUNCE);
    }
    publish({ deck, saveState, userEditSeq: state.userEditSeq + Number(user),
      canUndo: !!past.length, canRedo: !!future.length });
  }

  function edit(user: boolean): UpdateDeck {
    return (updater, opts) => {
      if (!active || (!user && state.conflict)) return;
      const prev = state.deck;
      const next = updater(prev);
      if (next === prev || sameSnapshot(prev, next)) return;
      if (opts?.history !== false) {
        const meta = isMetaOnly(prev, next);
        if (!meta || lastMetaAt === undefined || Date.now() - lastMetaAt >= COALESCE_MS || !past.length) {
          past.push(snapshotOf(prev));
          if (past.length > MAX_HISTORY) past.shift();
        }
        lastMetaAt = meta ? Date.now() : undefined;
        future.length = 0;
      }
      commit(next, user, opts?.persist !== false);
    };
  }

  function move(from: DeckSnapshot[], to: DeckSnapshot[]) {
    const snap = from.pop();
    if (!snap) return;
    to.push(snapshotOf(state.deck));
    lastMetaAt = undefined;
    commit(applySnapshot(state.deck, snap), true, true);
  }

  // 重载请求发出后仍可能发生编辑或启动 Agent，响应到达时必须再次检查。
  async function reloadLatest() {
    const seq = ++reloadSeq;
    const before = state;
    try {
      const latest = await deckApi.get(initial.id);
      if (!active || seq !== reloadSeq) return;
      if (state !== before || getAgent()?.running || latest.version < serverVersionRef.current) {
        conflict({ reason: 'external_revision', expectedVersion: serverVersionRef.current, currentVersion: latest.version });
        return;
      }
      onReload(latest);
    } catch (error) {
      if (!active || seq !== reloadSeq) return;
      if (!state.conflict) conflict({ reason: 'external_revision', expectedVersion: serverVersionRef.current });
      throw error;
    }
  }

  function externalRevision(currentVersion?: number) {
    if (!active || state.conflict) return;
    if (currentVersion !== undefined && currentVersion <= serverVersionRef.current) return;
    if (getAgent()?.running || state.saveState !== 'saved') {
      conflict({ reason: 'external_revision', expectedVersion: serverVersionRef.current, currentVersion });
      return;
    }
    return reloadLatest();
  }

  return {
    subscribe(fn: () => void) {
      listeners.add(fn);
      return () => { listeners.delete(fn); };
    },
    snapshot: () => state,
    mount() {
      active = true;
      return () => { active = false; reloadSeq++; clearTimeout(timer); };
    },
    updateDeck: edit(true),
    updateAgentDeck: edit(false),
    undo: () => move(past, future),
    redo: () => move(future, past),
    retrySave: () => { if (state.saveState === 'error') void flush(); },
    copyLocalDraft: async () => navigator.clipboard.writeText(JSON.stringify(state.deck, null, 2)),
    reloadLatest,
    externalRevision,
  };
}

export function useDeckEditor(initial: Deck, onReload: (latest: Deck) => void, getAgent: () => Agent | null) {
  const editor = useMemo(() => createDeckEditor(initial, onReload, getAgent), [initial, onReload, getAgent]);
  const state = useSyncExternalStore(editor.subscribe, editor.snapshot);
  useEffect(editor.mount, [editor]);
  useEffect(() => {
    if (state.saveState === 'saved') return;
    const warn = (e: BeforeUnloadEvent) => e.preventDefault();
    window.addEventListener('beforeunload', warn);
    return () => window.removeEventListener('beforeunload', warn);
  }, [state.saveState]);
  return { ...editor, ...state };
}

export type DeckEditor = ReturnType<typeof useDeckEditor>;
