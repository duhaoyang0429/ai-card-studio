import { useCallback, useEffect, useRef, useState } from 'react';
import { create } from 'zustand';
import {
  MAX_AGENT_ROUNDS,
  metricsKeyOfSettings as metricsKeyOf,
  adoptAiCover,
  adoptAiEdits,
  applyDraft,
  applyPatches,
  clampSettings,
  takeAiSnapshot,
  type AgentMode,
  type AgentRunState,
  type AiSnapshot,
  type ArticleIndex,
  type CardBlock,
  type CoverSpec,
  type Deck,
  type DeckSettings,
  type DraftProposal,
  type LayoutSnapshot,
  type ReviewReport,
  type ReviseBlocksArgs,
  type SemanticConfirmDecision,
  type SemanticConfirmProposal,
} from '@rcs/shared';
import type { UpdateDeck } from '../editor/useDeckEditor';
import { paginate } from '../layout/paginate';
import { buildSnapshot, imageUsage } from '../layout/report';
import type { DeckLayout } from '../layout/useDeckLayout';
import type { Measurements } from '../render/Measurer';
import type { PreviewFont } from './font-recovery';
import { checkpointKey } from './repair-memory';
import { explorationKey, runAgent, type AgentContext, type DeckCheckpoint, type PreviewPatches, type RunnerApi, type RunOptions } from './runner';

/** 测高卡住时不能让整个循环无限等下去 */
const MEASURE_TIMEOUT = 15000;

const IDLE: AgentRunState = { phase: 'idle', round: 0, maxRounds: MAX_AGENT_ROUNDS };

// 新建和编辑台共用本机偏好。仅在启动时读取，切换模式不会触发 autostart。
const MODE_KEY = 'rcs.agentMode';
export const useAgentMode = create<{ mode: AgentMode; setMode: (mode: AgentMode) => void }>((set) => {
  let mode: AgentMode = 'legacy';
  try {
    if (localStorage.getItem(MODE_KEY) === 'explore') mode = 'explore';
  } catch {
    // 禁用存储时仍可在本次会话内切换。
  }
  return {
    mode,
    setMode(next) {
      set({ mode: next });
      try {
        localStorage.setItem(MODE_KEY, next);
      } catch {
        // 本地存储不可写时保留内存中的选择。
      }
    },
  };
});

export interface TrialMeasureRequest {
  id: number;
  blocks: CardBlock[];
  settings: DeckSettings;
  onMeasure: (m: Measurements, blocks: CardBlock[]) => void;
}

export interface UseAgentOptions extends Pick<RunOptions, 'maxTotalTokens' | 'maxRevisionTokens' |
  'injectProblemBlocks' | 'reserveFinalCommitRound' | 'enableDynamicBudget' | 'enablePreviewVariants' |
  'enableDelegateReview' | 'codeFidelity'> {
  /** 启用独立离屏试排通道（需由调用方渲染 agent.trial 对应的 Measurer） */
  isolatedTrial?: boolean;
  userEditSeq?: () => number;
  /** 仅用于测试注入，默认走真实后端 agentApi */
  api?: RunnerApi;
  /** 仅用于测试覆盖测量超时毫秒数 */
  measureTimeoutMs?: number;
  /** 可选隔离字号试排器 */
  previewFont?: PreviewFont;
  /** 是否启用语义选图确认卡（默认 true，fail-closed） */
  enableSemanticConfirm?: boolean;
}

export interface AgentDecisionEntry {
  round: number;
  tool: string;
  status: 'executed' | 'blocked';
  changed: boolean;
  reason?: string;
}

export interface UseAgentResult {
  state: AgentRunState;
  running: boolean;
  start: (model?: string) => void;
  /** 对话式局部改稿：强制 explore + skipDraft，整轮多步改动画成 1 条撤销快照 */
  instruct: (directive: string, opts?: { model?: string; reviewReport?: ReviewReport }) => void;
  stop: () => void;
  /** 当前/最近一次运行的工具执行轨迹（新运行开始时清空） */
  decisions: AgentDecisionEntry[];
  /** 最近一次 instruct() 是否实际修改了画布 */
  lastRunChanged: boolean;
  /** 隔离试排队首的测量请求，不触碰正式稿、自动保存与历史 */
  trial: TrialMeasureRequest | null;
  /** 语义选图待确认卡（phase === 'awaiting_confirm' 时非空，确认前零副作用） */
  pendingConfirmation: SemanticConfirmProposal | null;
  /** 用户确认应用当前语义选图提议 */
  confirmProposal: () => void;
  /** 用户拒绝当前语义选图提议并停止（零写入） */
  rejectProposal: () => void;
}

interface MeasureWaiter {
  runId: number;
  resolve: (s: LayoutSnapshot) => void;
  reject: (err: Error) => void;
  timer: ReturnType<typeof setTimeout>;
  cleanupAbort: () => void;
}

interface TrialJob {
  request: TrialMeasureRequest;
  signal?: AbortSignal;
  onAbort: () => void;
  timer?: ReturnType<typeof setTimeout>;
  resolve: (m: Measurements | null) => void;
  reject: (err: Error) => void;
}

/** 每次运行独占一个队列。只将队首交给离屏 Measurer，等待期间不占用测高超时额度。 */
export class TrialQueue {
  private static serial = 0;
  private readonly jobs: TrialJob[] = [];

  constructor(
    private readonly render: (request: TrialMeasureRequest | null) => void,
    private readonly timeoutMs = MEASURE_TIMEOUT,
    private readonly runSignal?: AbortSignal,
  ) {}

  enqueue(blocks: CardBlock[], settings: DeckSettings, signal?: AbortSignal): Promise<Measurements | null> {
    if (!blocks.length || this.runSignal?.aborted || signal?.aborted) return Promise.resolve(null);
    return new Promise((resolve, reject) => {
      const job: TrialJob = {
        resolve, reject, signal,
        onAbort: () => this.finish(job, null),
        request: {
          id: ++TrialQueue.serial, blocks, settings,
          onMeasure: (m, measured) => {
            if (this.jobs[0] !== job || measured !== blocks) return;
            const valid = blocks.every(b => Number.isFinite(m.heights[b.id]));
            this.finish(job, valid ? m : null);
          },
        },
      };
      this.jobs.push(job);
      if (this.jobs.length === 1) this.runSignal?.addEventListener('abort', this.clear, { once: true });
      signal?.addEventListener('abort', job.onAbort, { once: true });
      if (this.jobs.length === 1) this.showNext();
    });
  }

  clear = () => {
    if (!this.jobs.length) return;
    for (const job of this.jobs.splice(0)) {
      this.cleanup(job);
      job.resolve(null);
    }
    this.showNext();
  };

  private cleanup(job: TrialJob) {
    clearTimeout(job.timer);
    job.signal?.removeEventListener('abort', job.onAbort);
  }

  private finish(job: TrialJob, measurements: Measurements | null, error?: Error) {
    const index = this.jobs.indexOf(job);
    if (index < 0) return;
    this.jobs.splice(index, 1);
    this.cleanup(job);
    if (error) job.reject(error);
    else job.resolve(measurements);
    if (index === 0) this.showNext();
  }

  private showNext(): void {
    const job = this.jobs[0];
    if (!job) {
      this.runSignal?.removeEventListener('abort', this.clear);
      this.render(null);
      return;
    }
    if (job.signal?.aborted || this.runSignal?.aborted) return this.finish(job, null);
    job.timer = setTimeout(() => {
      this.finish(job, null, new Error('排版测量超时，尚未确认本次试排的效果，请稍后重试'));
    }, this.timeoutMs);
    this.render(job.request);
  }
}

interface TentativeState {
  runId: number;
  beforeDeck: Deck;
  beforeKey: string;
  afterKey: string;
}

interface ConfirmWaiter {
  runId: number;
  proposalId: string;
  resolve: (decision: SemanticConfirmDecision) => void;
  cleanupAbort: () => void;
}

function hasLocks(deck: Deck) {
  return !!(deck.lockedBlockIds?.length || deck.lockedPages?.length);
}

function abortError(message = '已取消'): Error {
  const err = new Error(message);
  err.name = 'AbortError';
  return err;
}

/**
 * 把 Agent 循环接到 React 状态上。
 * 循环跑在浏览器里，因为它唯一有价值的反馈——真实测高——只有 DOM 能给。
 */
export function useAgent(
  deck: Deck | null,
  updateDeck: UpdateDeck,
  layout: DeckLayout,
  source: ArticleIndex,
  options?: UseAgentOptions,
): UseAgentResult {
  const [state, setState] = useState<AgentRunState>(IDLE);
  const [trial, setTrial] = useState<TrialMeasureRequest | null>(null);
  const [decisions, setDecisions] = useState<AgentDecisionEntry[]>([]);
  const [lastRunChanged, setLastRunChanged] = useState(false);
  const abortRef = useRef<AbortController | null>(null);
  const runSeqRef = useRef(0);
  const activeRunRef = useRef(0);

  const layoutRef = useRef(layout);
  layoutRef.current = layout;
  const sourceRef = useRef(source);
  sourceRef.current = source;
  const optionsRef = useRef(options);
  optionsRef.current = options;

  // renderedDeckRef 跟踪最近一次 React 渲染的 deck；liveDeckRef 同步反映当前批次内的最新稿，
  // 解决 React 19 异步批处理下 applyPatches 同步返回值与连续 checkpoint 读取滞后的问题。
  const renderedDeckRef = useRef<Deck | null>(deck);
  const liveDeckRef = useRef<Deck | null>(deck);
  if (deck !== renderedDeckRef.current) {
    renderedDeckRef.current = deck;
    liveDeckRef.current = deck;
  }

  // staleDeckRef 记录发起布局改动前的已渲染 deck；只有 React 提交新 deck 且 layout.settled 为 true 才放行 measure。
  const staleDeckRef = useRef<Deck | null>(null);
  const waiterRef = useRef<MeasureWaiter | null>(null);
  // useDeckLayout 每次渲染返回新的布局对象。复用正式 Measurer 的回调和实测数据，
  // 同字号搜索不再挂载第二份 DOM，试排通道的测量结果也不会进入正式缓存。
  const measuredRef = useRef<{
    blocks: CardBlock[]; key: string | null; sourceVersion?: string; measurements: Measurements;
  } | null>(null);
  const onMeasure = layout.onMeasure;
  const key = deck && metricsKeyOf(deck.settings);
  const sourceVersion = source.sourceVersion;
  layout.onMeasure = useCallback((measurements: Measurements, blocks: CardBlock[]) => {
    if (blocks === layoutRef.current.activeBlocks) measuredRef.current = { blocks, key, sourceVersion, measurements };
    onMeasure(measurements, blocks);
  }, [onMeasure, key, sourceVersion]);
  const tentativeRef = useRef<TentativeState | null>(null);
  const confirmWaiterRef = useRef<ConfirmWaiter | null>(null);
  const checkpointSnapshotsRef = useRef(new WeakMap<DeckCheckpoint, AiSnapshot | undefined>());

  const clearMeasureWaiter = useCallback((error?: Error) => {
    const w = waiterRef.current;
    if (!w) return;
    waiterRef.current = null;
    clearTimeout(w.timer);
    w.cleanupAbort();
    if (error) w.reject(error);
  }, []);

  const resolveConfirmWaiter = useCallback((decision: SemanticConfirmDecision, expectedRunId?: number) => {
    const w = confirmWaiterRef.current;
    if (!w) return;
    if (expectedRunId !== undefined && w.runId !== expectedRunId) return;
    confirmWaiterRef.current = null;
    w.cleanupAbort();
    w.resolve(decision);
  }, []);

  const rollbackTentativeIfOwned = useCallback(
    (runId: number) => {
      const t = tentativeRef.current;
      if (!t || t.runId !== runId) return;
      tentativeRef.current = null;
      const cur = liveDeckRef.current;
      if (!cur || checkpointKey(cur) !== t.afterKey) {
        return;
      }
      liveDeckRef.current = { ...cur, blocks: t.beforeDeck.blocks, cover: t.beforeDeck.cover,
        settings: t.beforeDeck.settings, aiSnapshot: t.beforeDeck.aiSnapshot };
      if (t.beforeDeck.blocks !== renderedDeckRef.current?.blocks) {
        staleDeckRef.current = renderedDeckRef.current;
      }
      updateDeck(
        (prev) => {
          if (checkpointKey(prev) !== t.afterKey) {
            return prev;
          }
          return {
            ...prev,
            blocks: t.beforeDeck.blocks,
            cover: t.beforeDeck.cover,
            settings: t.beforeDeck.settings,
            aiSnapshot: t.beforeDeck.aiSnapshot,
          };
        },
        { history: false, persist: false },
      );
    },
    [updateDeck],
  );

  useEffect(() => {
    const w = waiterRef.current;
    if (!w || !layout.settled) return;
    if (staleDeckRef.current && deck === staleDeckRef.current) return;
    waiterRef.current = null;
    staleDeckRef.current = null;
    clearTimeout(w.timer);
    w.cleanupAbort();
    w.resolve(layout.snapshot());
  }, [deck, layout.settled, layout.snapshot]);

  const launch = useCallback(
    (run: { model?: string; instruct?: { directive: string; reviewReport?: ReviewReport } } = {}) => {
      const initialDeck = liveDeckRef.current;
      if (!initialDeck) return;
      if (abortRef.current && !abortRef.current.signal.aborted) return;
      const instruct = run.instruct;
      const instructing = !!instruct;

      const runId = ++runSeqRef.current;
      activeRunRef.current = runId;
      const controller = new AbortController();
      abortRef.current = controller;
      const timeoutMs = optionsRef.current?.measureTimeoutMs ?? MEASURE_TIMEOUT;
      const isCurrent = () => activeRunRef.current === runId && !controller.signal.aborted;
      setDecisions([]);
      setLastRunChanged(false);
      // 仅 instruct 运行在第一次实际落盘写入时记录 1 条撤销快照，后续写入不再追加。
      let historyRecorded = !instructing;
      const markRunChanged = () => {
        if (instructing) {
          historyRecorded = true;
          setLastRunChanged(true);
        }
      };

      const measure = (): Promise<LayoutSnapshot> => {
        if (!isCurrent()) return Promise.reject(abortError());
        if (layoutRef.current.settled && (!staleDeckRef.current || renderedDeckRef.current !== staleDeckRef.current)) {
          staleDeckRef.current = null;
          return Promise.resolve(layoutRef.current.snapshot());
        }
        return new Promise<LayoutSnapshot>((resolve, reject) => {
          clearMeasureWaiter(abortError('被新测量请求替换'));
          const onAbort = () => {
            if (waiterRef.current !== waiter) return;
            clearMeasureWaiter(abortError());
          };
          const timer = setTimeout(() => {
            if (waiterRef.current !== waiter) return;
            waiterRef.current = null;
            waiter.cleanupAbort();
            // 超时没有证据说明新设置已完成排版，旧快照不能拿来判定无效或达标。
            reject(new Error('排版测量超时，尚未确认本次修改的效果，请稍后重试'));
          }, timeoutMs);
          const waiter: MeasureWaiter = {
            runId,
            resolve,
            reject,
            timer,
            cleanupAbort: () => controller.signal.removeEventListener('abort', onAbort),
          };
          waiterRef.current = waiter;
          controller.signal.addEventListener('abort', onAbort, { once: true });
        });
      };

      const trials = new TrialQueue(setTrial, timeoutMs, controller.signal);
      const previewCandidate: NonNullable<AgentContext['previewCandidate']> = async (cp, signal) => {
        if (!isCurrent() || signal?.aborted) return null;
        const cur = liveDeckRef.current;
        if (!cur) return null;
        const input = sourceRef.current;
        const disabled = new Set(cp.disabledBlockIds);
        const activeBlocks = cp.blocks.filter((b) => !disabled.has(b.id));
        const measured = await trials.enqueue(activeBlocks, cp.settings, signal);
        if (!measured || !isCurrent() || signal?.aborted || input.sourceVersion !== sourceRef.current.sourceVersion) return null;
        const pages = paginate(activeBlocks, measured);
        const usage = imageUsage(activeBlocks, input);
        return { snapshot: buildSnapshot(pages, activeBlocks, cur.contentType, cp.settings, usage), pages };
      };
      const previewPatches: PreviewPatches | undefined = optionsRef.current?.isolatedTrial
        ? async (cp, args, signal) => {
            const res = applyPatches(cp.blocks, args.patches ?? [], sourceRef.current);
            if (!res.applied) return null;
            return (await previewCandidate({ ...cp, blocks:res.blocks }, signal))?.snapshot ?? null;
          }
        : undefined;

      const ctx: AgentContext = {
        userEditSeq: () => optionsRef.current?.userEditSeq?.() ?? 0,
        sourceVersion: () => sourceRef.current.sourceVersion,
        currentPages: () => layoutRef.current.settled ? layoutRef.current.pages : [],
        currentMeasurements: () => {
          const cur = liveDeckRef.current;
          const cached = measuredRef.current;
          const current = layoutRef.current;
          if (!isCurrent() || !cur || cur !== renderedDeckRef.current || !current.settled || !cached ||
              cached.blocks !== current.activeBlocks || cached.key !== metricsKeyOf(cur.settings) ||
              cached.sourceVersion !== sourceRef.current.sourceVersion) return undefined;
          return cached.measurements;
        },
        previewCandidate: optionsRef.current?.isolatedTrial ? previewCandidate : async () => null,
        commitCandidate: (base, next) => {
          if (!isCurrent()) return false;
          const { blocks, settings, cover, aiSnapshot } = next;
          let committed = false;
          const useHistory = !historyRecorded && explorationKey(base) !== explorationKey(next);
          // Batch A 的编辑会话同步提交。保留当前版本、锁、隐藏块与用户装饰。
          updateDeck(prev => {
            if (!isCurrent() || explorationKey(prev) !== explorationKey(base)) return prev;
            const updated = { ...prev, blocks, settings, cover, aiSnapshot };
            liveDeckRef.current = updated;
            if (blocks !== prev.blocks || metricsKeyOf(settings) !== metricsKeyOf(prev.settings)) {
              staleDeckRef.current = renderedDeckRef.current;
            }
            committed = true;
            return updated;
          }, useHistory ? { history: true } : { history: false });
          if (committed && useHistory) markRunChanged();
          return committed;
        },
        applyDraft: (proposal: DraftProposal) => {
          if (!isCurrent()) return;
          const base = liveDeckRef.current!;
          if (hasLocks(base)) return;
          const next = applyDraft(base, proposal);
          liveDeckRef.current = next;
          staleDeckRef.current = renderedDeckRef.current;
          tentativeRef.current = null;
          updateDeck(prev => {
            if (hasLocks(prev) || explorationKey(prev) !== explorationKey(base)) {
              liveDeckRef.current = prev;
              return prev;
            }
            return prev === base ? next : applyDraft(prev, proposal);
          });
        },
        checkpoint: () => {
          const cur = liveDeckRef.current!;
          const cp: DeckCheckpoint = { blocks: cur.blocks, cover: cur.cover, settings: cur.settings,
            disabledBlockIds: cur.disabledBlockIds, overlays: cur.overlays, aiSnapshot:cur.aiSnapshot,
            lockedBlockIds:cur.lockedBlockIds, lockedPages:cur.lockedPages, contentType:cur.contentType };
          checkpointSnapshotsRef.current.set(cp, cur.aiSnapshot);
          return cp;
        },
        restore: (cp: DeckCheckpoint, opts) => {
          const isAbortRollback = activeRunRef.current === 0 && controller.signal.aborted;
          if (!isCurrent() && !isAbortRollback) return;
          const base = liveDeckRef.current;
          if (!base) return;
          if (hasLocks(base)) return;
          const expectedTentative = tentativeRef.current?.runId === runId ? tentativeRef.current : null;
          if (isAbortRollback) {
            if (!expectedTentative) return;
            const curKey = checkpointKey(base);
            if (curKey !== expectedTentative.afterKey) return;
          }
          tentativeRef.current = null;
          const savedAiSnapshot = checkpointSnapshotsRef.current.has(cp)
            ? checkpointSnapshotsRef.current.get(cp)
            : takeAiSnapshot(cp.cover, cp.blocks);
          // 隐藏状态与装饰只参与版本比较，回滚不覆盖用户对它们的修改。
          const restored = { cover: cp.cover, blocks: cp.blocks, settings: cp.settings, aiSnapshot: savedAiSnapshot };
          const next: Deck = { ...base, ...restored };
          const layoutChanged =
            next.blocks !== base.blocks || metricsKeyOf(next.settings) !== metricsKeyOf(base.settings);
          liveDeckRef.current = next;
          if (layoutChanged) staleDeckRef.current = renderedDeckRef.current;
          updateDeck(
            (prev) => {
              if (hasLocks(prev)) return prev;
              if (expectedTentative && isAbortRollback) {
                const prevKey = checkpointKey(prev);
                if (prevKey !== expectedTentative.afterKey) return prev;
              }
              return { ...prev, ...restored };
            },
            { history: false, persist: opts?.persist ?? true },
          );
        },
        applyPatches: (args: ReviseBlocksArgs, opts) => {
          if (!isCurrent()) return { applied: 0, skipped: [] };
          const base = liveDeckRef.current!;
          if (hasLocks(base)) return { applied:0, skipped:['已有锁定，停止旧模式写入'] };
          const res = applyPatches(base.blocks, args.patches ?? [], sourceRef.current);
          if (!res.applied) return { applied: res.applied, skipped: res.skipped };
          const tentative = opts?.tentative === true;
          const next: Deck = {
            ...base,
            blocks: res.blocks,
            aiSnapshot: tentative ? base.aiSnapshot : adoptAiEdits(base.aiSnapshot, base.blocks, res.blocks),
          };
          liveDeckRef.current = next;
          staleDeckRef.current = renderedDeckRef.current;
          if (tentative) {
            tentativeRef.current = {
              runId,
              beforeDeck: base,
              beforeKey: checkpointKey(base),
              afterKey: checkpointKey(next),
            };
          } else {
            tentativeRef.current = null;
          }
          const useHistory = !tentative && !historyRecorded && explorationKey(base) !== explorationKey(next);
          updateDeck(
            (prev) => {
              if (hasLocks(prev)) return prev;
              if (prev === base) return next;
              if (tentative) return prev;
              const appliedPrev = applyPatches(prev.blocks, args.patches ?? [], sourceRef.current);
              return {
                ...prev,
                blocks: appliedPrev.blocks,
                aiSnapshot: adoptAiEdits(prev.aiSnapshot, prev.blocks, appliedPrev.blocks),
              };
            },
            useHistory ? { history: true, persist: true } : { history: false, persist: !tentative },
          );
          if (useHistory) markRunChanged();
          return { applied: res.applied, skipped: res.skipped };
        },
        commitTentative: () => {
          if (!isCurrent()) return;
          const t = tentativeRef.current;
          if (!t || t.runId !== runId) return;
          tentativeRef.current = null;
          const base = liveDeckRef.current;
          if (!base) return;
          const curKey = checkpointKey(base);
          if (curKey !== t.afterKey) return;
          const next: Deck = {
            ...base,
            aiSnapshot: adoptAiEdits(base.aiSnapshot, t.beforeDeck.blocks, base.blocks),
          };
          liveDeckRef.current = next;
          updateDeck(
            (prev) => {
              const prevKey = checkpointKey(prev);
              if (prevKey !== t.afterKey) return prev;
              return {
                ...prev,
                aiSnapshot: adoptAiEdits(prev.aiSnapshot, t.beforeDeck.blocks, prev.blocks),
              };
            },
            { history: false, persist: true },
          );
        },
        applyCover: (cover: Partial<CoverSpec>) => {
          if (!isCurrent()) return;
          const base = liveDeckRef.current!;
          if (hasLocks(base)) return;
          const nextCover = { ...base.cover, ...cover };
          const next: Deck = {
            ...base,
            cover: nextCover,
            aiSnapshot: adoptAiCover(base.aiSnapshot, nextCover, base.blocks),
          };
          liveDeckRef.current = next;
          const useHistory = !historyRecorded && explorationKey(base) !== explorationKey(next);
          updateDeck(
            (prev) => {
              if (hasLocks(prev)) return prev;
              const merged = { ...prev.cover, ...cover };
              return { ...prev, cover: merged, aiSnapshot: adoptAiCover(prev.aiSnapshot, merged, prev.blocks) };
            },
            useHistory ? { history: true } : { history: false },
          );
          if (useHistory) markRunChanged();
        },
        applySettings: (settings: Partial<DeckSettings>) => {
          if (!isCurrent()) return;
          const base = liveDeckRef.current!;
          if (hasLocks(base)) return;
          const clamped = clampSettings({ ...base.settings, ...settings });
          const layoutChanged = metricsKeyOf(clamped) !== metricsKeyOf(base.settings);
          const next: Deck = { ...base, settings: clamped };
          liveDeckRef.current = next;
          if (layoutChanged) staleDeckRef.current = renderedDeckRef.current;
          const useHistory = !historyRecorded && explorationKey(base) !== explorationKey(next);
          updateDeck((prev) => hasLocks(prev) ? prev : ({ ...prev, settings: clampSettings({ ...prev.settings, ...settings }) }), {
            ...(useHistory ? { history: true } : { history: false }),
          });
          if (useHistory) markRunChanged();
        },
        measure,
        onState: (nextState) => {
          if (!isCurrent()) return;
          setState(nextState);
        },
      };

      const semanticConfirm =
        optionsRef.current?.enableSemanticConfirm === false
          ? undefined
          : (proposal: SemanticConfirmProposal, signal?: AbortSignal) => {
              if (!isCurrent() || signal?.aborted) return Promise.resolve<SemanticConfirmDecision>('reject');
              return new Promise<SemanticConfirmDecision>((resolve) => {
                resolveConfirmWaiter('reject');
                const onAbort = () => {
                  if (confirmWaiterRef.current?.proposalId !== proposal.id) return;
                  resolveConfirmWaiter('reject', runId);
                };
                confirmWaiterRef.current = {
                  runId,
                  proposalId: proposal.id,
                  resolve,
                  cleanupAbort: () => {
                    controller.signal.removeEventListener('abort', onAbort);
                    signal?.removeEventListener('abort', onAbort);
                  },
                };
                controller.signal.addEventListener('abort', onAbort, { once: true });
                signal?.addEventListener('abort', onAbort, { once: true });
              });
            };

      runAgent(ctx, {
        deckId: initialDeck.id,
        mode: instructing ? 'explore' : hasLocks(initialDeck) ? 'explore' : useAgentMode.getState().mode,
        ...(instructing && { skipDraft: true, userDirective: instruct!.directive }),
        ...(instruct?.reviewReport && { initialReviewReport: instruct.reviewReport }),
        maxTotalTokens: optionsRef.current?.maxTotalTokens,
        maxRevisionTokens: optionsRef.current?.maxRevisionTokens,
        reserveFinalCommitRound: optionsRef.current?.reserveFinalCommitRound,
        enableDynamicBudget: optionsRef.current?.enableDynamicBudget,
        enablePreviewVariants: optionsRef.current?.enablePreviewVariants,
        enableDelegateReview: optionsRef.current?.enableDelegateReview,
        injectProblemBlocks: optionsRef.current?.injectProblemBlocks,
        codeFidelity: optionsRef.current?.codeFidelity,
        model: run.model,
        signal: controller.signal,
        api: optionsRef.current?.api,
        previewFont: optionsRef.current?.previewFont,
        previewPatches,
        source: sourceRef.current,
        semanticConfirm,
        onDecision: (event) => {
          if (!isCurrent()) return;
          setDecisions(prev => [...prev, {
            round: event.round,
            tool: event.tool,
            status: event.status === 'executed' ? 'executed' : 'blocked',
            changed: event.changed ?? false,
            ...(event.reason ? { reason: event.reason } : {}),
          }]);
        },
      })
        .catch((err: Error) => {
          if (activeRunRef.current !== runId) return;
          if (controller.signal.aborted || err.name === 'AbortError' || err.message === '已取消') return;
          setState((prev) => ({ ...prev, phase: 'failed', exitStatus: 'failed', pendingConfirmation: undefined, error: err.message }));
        })
        .finally(() => {
          if (abortRef.current === controller) abortRef.current = null;
          if (waiterRef.current?.runId === runId) clearMeasureWaiter();
          trials.clear();
          if (confirmWaiterRef.current?.runId === runId) resolveConfirmWaiter('reject', runId);
          if (tentativeRef.current?.runId === runId) tentativeRef.current = null;
        });
    },
    [updateDeck, clearMeasureWaiter, resolveConfirmWaiter],
  );

  const start = useCallback((model?: string) => launch({ model }), [launch]);
  const instruct = useCallback((directive: string, opts?: { model?: string; reviewReport?: ReviewReport }) => {
    const trimmed = directive.trim();
    if (!trimmed) return;
    launch({ model: opts?.model, instruct: { directive: trimmed, reviewReport: opts?.reviewReport } });
  }, [launch]);

  const confirmProposal = useCallback(() => {
    const curRun = activeRunRef.current;
    if (!curRun) return;
    resolveConfirmWaiter('confirm', curRun);
  }, [resolveConfirmWaiter]);

  const rejectProposal = useCallback(() => {
    const curRun = activeRunRef.current;
    if (!curRun) return;
    resolveConfirmWaiter('reject', curRun);
  }, [resolveConfirmWaiter]);

  const stop = useCallback(() => {
    const prevRunId = activeRunRef.current;
    activeRunRef.current = 0;
    const controller = abortRef.current;
    abortRef.current = null;
    resolveConfirmWaiter('reject');
    if (prevRunId) rollbackTentativeIfOwned(prevRunId);
    controller?.abort();
    clearMeasureWaiter(abortError('已手动停止'));
    setState((prev) => ({ ...prev, phase: 'done', exitStatus: 'cancelled', pendingConfirmation: undefined, note: '已手动停止' }));
  }, [clearMeasureWaiter, rollbackTentativeIfOwned, resolveConfirmWaiter]);

  useEffect(
    () => () => {
      const prevRunId = activeRunRef.current;
      activeRunRef.current = 0;
      resolveConfirmWaiter('reject');
      if (prevRunId) rollbackTentativeIfOwned(prevRunId);
      abortRef.current?.abort();
      clearMeasureWaiter(abortError('组件已卸载'));
    },
    [clearMeasureWaiter, rollbackTentativeIfOwned, resolveConfirmWaiter],
  );

  return {
    state,
    running: state.phase !== 'idle' && state.phase !== 'done' && state.phase !== 'failed',
    start,
    instruct,
    stop,
    decisions,
    lastRunChanged,
    trial,
    pendingConfirmation: state.phase === 'awaiting_confirm' ? (state.pendingConfirmation ?? null) : null,
    confirmProposal,
    rejectProposal,
  };
}
