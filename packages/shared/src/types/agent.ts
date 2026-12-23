import type { CardBlock, CardBlockKind, ContentType, CoverSpec, BreakHint, DeckSettings, PageOverlay } from './deck.js';
import type { LayoutReport } from './layout.js';
import type { SemanticImageSelectionDiff } from '../semantic-confirm.js';

/** 迭代轮次上限。Agent 每轮都是一次完整的模型往返，不设上限会把等待和成本拖垮 */
export const MAX_AGENT_ROUNDS = 5;

export type AgentMode = 'legacy' | 'explore';
export type AgentStepPhase = 'work' | 'commit_only';
export type CodeFidelity = 'excerpt_allowed' | 'verbatim_full';
export type AgentExitStatus = 'completed' | 'needs_input' | 'budget_exhausted' | 'failed' | 'cancelled';
export type SourceToolName = 'outline_source' | 'read_source';

export interface ObservationPage {
  sourceVersion?: string;
  text: string;
  offset: number;
  hasMore: boolean;
  nextOffset?: number;
  unitId?: string;
}

export type ReadObservation =
  | { ok: true; data: ObservationPage }
  | { ok: false; error: string };

/** 探索模式 read_source 参数：Markdown 按 unitId，源码模式按 symbolId / startLine+endLine / query。 */
export interface ReadSourceArgs {
  unitId?: string;
  offset?: number;
  symbolId?: string;
  startLine?: number;
  endLine?: number;
  query?: string;
  contextLines?: number;
}

export interface AgentTokenUsage {
  promptTokens: number;
  completionTokens: number;
  /** 供应商可选的推理用量，已包含在 completionTokens 中。 */
  reasoningTokens?: number;
}

/** 初稿生成阶段的运行指标（含补章追问汇总） */
export interface DraftMetrics {
  latencyMs: number;
  usage?: AgentTokenUsage;
  model?: string;
  gapRetries: number;
  /** Context Data 数据飞轮检索命中信息（无命中或未启用时可省略） */
  flywheel?: {
    mode: 'vector' | 'lexical-fallback' | 'none';
    matchedSamples: number;
    injectedChars: number;
    sampleIds?: string[];
  };
}

/** 热启动的产出：一次调用拿到可直接渲染的完整初稿 */
export interface DraftProposal {
  sourceVersion?: string;
  contentType: ContentType;
  targetCards: number;
  /** 为什么判成这个类型、为什么定这个张数，展示给用户看 */
  rationale: string;
  blocks: CardBlock[];
  cover: CoverSpec;
  themeId?: string;
  accentId?: string;
  /** 页眉的话题和页脚的系列名，每篇不同 */
  topic?: string;
  series?: string;
  overlays?: PageOverlay[];
  /** 运行耗时与 Token 可观测性指标 */
  metrics?: DraftMetrics;
}

/**
 * 外部 Agent（比如 Cursor 里的任意模型）写初稿要的材料：和内置 AI 拿到的是同一套规则、同一份原文和输出格式。
 * 外部 Agent 自己按这些写出初稿 JSON 再交回来，不经过工具配置的大模型
 */
export interface DraftBrief {
  deckVersion: number;
  deckId: string;
  articleId: string;
  title: string;
  /** 写作规则全集 */
  rules: string;
  /** 压成行式文本的原文，带章节号、配图 id 和章节清单 */
  article: string;
  /** 初稿 JSON 的结构说明 */
  outputSpec: string;
  /** Context Data 飞轮检索出的历史精修偏好与相似风格样本（无命中时省略） */
  flywheelContext?: string;
}

/** 外部初稿或补章落库后的对账结果 */
export interface DraftImportResult {
  deckVersion: number;
  deckId: string;
  /** 编辑台地址，打开就能看到排好的卡片 */
  editorUrl: string;
  contentType: ContentType;
  themeId: string;
  blockCount: number;
  chapterCount: number;
  imageCount: number;
  /** 原文里没被任何 h2 认领的核心节，要再补写一次 */
  missing: Array<{ id: string; title: string }>;
  /** 有漏节时的补写要求，和内置 AI 追问补写用的是同一段话 */
  gapBrief?: string;
}

/**
 * 对块流的增量修改。用补丁而不是全量替换，
 * 是因为迭代轮次里重传整份块流会让每轮输出都很长，既慢又容易被截断。
 *
 * 字段刻意做成扁平结构而不是可辨识联合：部分厂商对 JSON Schema 的 oneOf
 * 支持很差，扁平结构在各家模型上都能稳定产出。
 */
export interface BlockPatch {
  op: 'replace' | 'remove' | 'insert' | 'setBreak';
  /** insert 时表示插入位置的锚点，内容插在这一块之后；留空表示插到最前面 */
  blockId: string;
  block?: Partial<CardBlock>;
  hint?: BreakHint | null;
}

export type AgentToolName =
  | SourceToolName
  | 'delegate_review'
  | 'inspect_deck'
  | 'preview_variants'
  | 'checkpoint'
  | 'split_code'
  | 'measure_layout'
  | 'revise_blocks'
  | 'revise_cover'
  | 'adjust_settings'
  | 'finish';

export type ReviewVerdict = 'pass' | 'needs_fix';
export type ReviewSeverity = 'critical' | 'major' | 'minor';

/** 独立技术审查返回的一条结构化建议。仅作建议，不是 Finish Gate 硬错误。 */
export interface ReviewIssue {
  severity: ReviewSeverity;
  category: string;
  pageIndex?: number;
  blockId?: string;
  /** 1-based 源码绝对行号，定位结论依据 */
  sourceLines?: number[];
  claim: string;
  evidence: string;
  suggestion: string;
}

/** 隔离式独立技术审查结果。 */
export interface ReviewReport {
  verdict: ReviewVerdict;
  summary: string;
  issues: ReviewIssue[];
  checkedAtCanvasVersion: number;
  sourceVersion: string;
  usage?: AgentTokenUsage;
}

export interface AgentToolCall {
  id: string;
  name: AgentToolName;
  args: unknown;
  /** 参数不是合法 JSON（多半是太长被截断）时的原因，执行前要先回报给模型 */
  parseError?: string;
}

export interface AgentToolResult {
  id: string;
  ok: boolean;
  data?: unknown;
  error?: string;
}

/** measure_layout 的返回。页面摘要让模型知道每一页在讲什么，否则它无从判断该改哪页 */
export interface LayoutSnapshot {
  report: LayoutReport;
  pages: Array<{
    index: number;
    fill: number;
    overflow: boolean;
    /** 逐块列出 id 和摘要。只给 id 列表时模型对不上号，插入和替换的锚点经常选错；h2 带上它讲的原文节号 */
    blocks: Array<{ id: string; kind: CardBlockKind; text: string; sources?: string[] }>;
    /** 过空页的具体改法，模型光看页码不知道该补多少 */
    advice?: string;
  }>;
  /**
   * 原文里还没用上的截图，小图已经滤掉。补图和填空页都从这里挑，模型自己翻原文常常漏看。
   * source 是它在原文里所属的节，只能放进 sources 含这一节的章节
   */
  unusedImages: Array<{ id: string; source: string }>;
}

/** 编辑台回传的一次测高结果。key 是测量那一版内容的 layoutKey，服务端靠它判断快照是不是过期了 */
export interface LayoutUpload {
  key: string;
  snapshot: LayoutSnapshot;
}

/**
 * 外部 Agent 读到的排版体检。测高只有浏览器能做，所以要编辑台开着、量完当前这版才有结果：
 * fresh 量的就是库里当前这版；stale 编辑台还没量到最新改动；missing 编辑台还没打开过这份稿
 */
export interface ExternalLayout {
  deckVersion: number;
  deckId: string;
  editorUrl: string;
  status: 'fresh' | 'stale' | 'missing';
  snapshot?: LayoutSnapshot;
  /** 逐条点名这一轮要改什么，和内置 AI 每轮拿到的是同一段话 */
  todo?: string;
  /** 有问题的页上每一块的完整内容，replace 时照着改，不用再去猜条目原文 */
  problemBlocks?: CardBlock[];
  /** 修版规则，和内置 AI 迭代时拿到的是同一份 */
  rules?: string;
}

export interface ExternalReviseResult {
  deckVersion: number;
  deckId: string;
  editorUrl: string;
  applied: number;
  /** 没生效的补丁和原因，模型要据此重写，不然它会以为改动已经生效 */
  skipped: string[];
}

export interface DeckConflictDetails {
  code: 'DECK_VERSION_CONFLICT';
  expectedVersion: number;
  currentVersion: number;
}

/** 编辑台轮询用：外部 Agent 最近一次改稿的时间戳，变了就重新加载。服务重启后为空 */
export interface DeckSync {
  deckVersion?: number;
  externalRevision: number | null;
}

export interface ReviseBlocksArgs {
  patches: BlockPatch[];
  reason: string;
}

export interface PreviewVariantsArgs {
  /** 自动结构方案和自定义方案合计最多试排 3 个。 */
  includeSplitMerge?: boolean;
  candidates?: Array<{
    label: string;
    patches?: BlockPatch[];
    settings?: Partial<Pick<DeckSettings, 'fontSize' | 'imageScale' | 'targetCards'>>;
  }>;
  reason: string;
}

/** 模型只接收候选间的差异，完整稿件和保护状态由浏览器保管。 */
export interface VariantSummary {
  variantId: string;
  label: string;
  source: 'split_merge' | 'patches';
  cards: number;
  cardsDelta: number;
  overflowPages: number[];
  thinPages: number[];
  minFill: number;
  avgFill: number;
  fontSize: number;
  layoutHealthy: boolean;
  lockOk: boolean;
  codeOk: boolean;
  blockedReason?: string;
  changeBrief: string;
}

export interface PreviewVariantsResult {
  ok: true;
  variants: VariantSummary[];
}

export type CheckpointArgs =
  | { action: 'save'; label?: string }
  | { action: 'restore'; checkpointId: string }
  | { action: 'apply_variant'; variantId: string };

export interface ReviseCoverArgs {
  cover: Partial<CoverSpec>;
  reason: string;
}

export interface AdjustSettingsArgs {
  fontSize?: number;
  imageScale?: number;
  targetCards?: number;
  reason: string;
}

export interface FinishArgs {
  summary: string;
}

export interface RewritePageInput {
  index: number;
  isCover: boolean;
  blockIds: string[];
}

export interface RewritePageGroup {
  removeIds: string[];
  insert: CardBlock[];
}

export interface RewritePagesResult {
  cover?: CoverSpec;
  groups: RewritePageGroup[];
  overlays: PageOverlay[];
  replacedIds: string[];
  coverReplaced: boolean;
}

/** 与具体模型厂商解耦的消息格式，后端负责翻译成各家协议 */
export interface AgentMessage {
  role: 'system' | 'user' | 'assistant' | 'tool';
  content?: string;
  toolCalls?: AgentToolCall[];
  toolCallId?: string;
}

export interface AgentStepRequest {
  mode?: AgentMode;
  stepPhase?: AgentStepPhase;
  enablePreviewVariants?: boolean;
  /** 源码讲解模式默认开启的独立技术审查能力 */
  enableDelegateReview?: boolean;
  /** 修版 Skill 标识（非文件路径），缺省使用产品默认 baseline */
  revisionSkillId?: string;
  deckId: string;
  messages: AgentMessage[];
  model?: string;
}

import type { RevisionSkillTrace } from '../revision-skill.js';

export interface AgentStepResponse {
  sourceVersion?: string;
  message: AgentMessage;
  finishReason: 'stop' | 'tool_calls' | 'length';
  usage?: AgentTokenUsage;
  latencyMs?: number;
  model?: string;
  /** 探索修版实际使用的 Skill 版本追踪信息（仅 explore 模式返回） */
  revisionSkill?: RevisionSkillTrace;
}

export type AgentPhase = 'idle' | 'drafting' | 'measuring' | 'revising' | 'awaiting_confirm' | 'done' | 'failed';

export type SemanticConfirmDecision = 'confirm' | 'reject';

export interface SemanticConfirmProposal {
  id: string;
  deckId: string;
  round: number;
  baseCheckpointKey: string;
  patches: BlockPatch[];
  reason: string;
  diff: SemanticImageSelectionDiff;
  previewReport?: LayoutReport;
  createdAt: number;
}

/** 单轮修版的可观测性记录 */
export interface AgentRoundMetric {
  toolNames?: string[];
  round: number;
  latencyMs: number;
  usage?: AgentTokenUsage;
  scoreBefore: number;
  scoreAfter: number;
  appliedPatches: number;
  skippedPatches: number;
  /** 未压缩追加模式的上下文字符数 */
  rawContextChars: number;
  /** 滑动压缩后实际发送的上下文字符数 */
  compactedContextChars: number;
  /** 本轮压缩节省的字符数 */
  savedContextChars: number;
}

/** 一次完整 Agent 生成与修版循环的运行诊断快照 */
export interface AgentRunTelemetry {
  mode?: AgentMode;
  startedAt: number;
  totalLatencyMs: number;
  draftLatencyMs: number;
  draftGapRetries: number;
  draftUsage?: AgentTokenUsage;
  revisionPromptTokens?: number;
  revisionCompletionTokens?: number;
  /** 存在未报告用量的轮次时，累计值只代表已报告部分。 */
  revisionUsageIncomplete?: boolean;
  totalPromptTokens: number;
  totalCompletionTokens: number;
  /** 初稿及每轮修订后的 layoutScore 轨迹（越小越好） */
  scoreTrajectory: number[];
  rounds: AgentRoundMetric[];
  totalRawContextChars: number;
  totalCompactedContextChars: number;
  totalSavedContextChars: number;
  /** 0~1，上下文压缩节省比例 */
  compactionRatio: number;
  /** 是否因末轮劣化触发 Best-of-N 回退 */
  rolledBackToBest: boolean;
  /** 本次正常收尾时模型给出的纯文本摘要，回退后省略。 */
  finishSummary?: string;
  model?: string;
  flywheel?: DraftMetrics['flywheel'];
  /** 本次探索修版使用的 Skill 版本追踪信息 */
  revisionSkill?: RevisionSkillTrace;
}

export interface AgentRunState {
  exitStatus?: AgentExitStatus;
  phase: AgentPhase;
  round: number;
  maxRounds: number;
  report?: LayoutReport;
  /** 当前在做什么，直接展示给用户 */
  note?: string;
  error?: string;
  /** 语义选图待确认卡（phase === 'awaiting_confirm' 时非空，确认前零副作用） */
  pendingConfirmation?: SemanticConfirmProposal;
  /** 运行耗时、Token、上下文压缩与分数轨迹诊断数据 */
  telemetry?: AgentRunTelemetry;
}
