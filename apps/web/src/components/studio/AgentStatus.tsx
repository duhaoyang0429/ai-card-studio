import type { AgentExitStatus, AgentPhase } from '@rcs/shared';
import type { UseAgentResult } from '../../agent/useAgent';
import { Icon } from '../../ui/icons';
import { AgentTelemetryBadge } from './AgentTelemetry';

const PHASE_TEXT: Record<AgentPhase, string> = {
  idle: '',
  drafting: '正在写初稿',
  measuring: '正在测量排版',
  revising: '正在修订',
  awaiting_confirm: '等待确认语义选图',
  done: '已完成',
  failed: '失败',
};

const EXIT_TEXT: Record<AgentExitStatus, string> = {
  completed: '已完成',
  needs_input: '待你处理',
  budget_exhausted: '已达运行上限',
  failed: '修版失败',
  cancelled: '已停止',
};

type AgentNoticeKind = 'too_many' | 'clipped' | 'grounding';

const NOTICE_CODE_KINDS: Record<string, AgentNoticeKind> = {
  TOO_MANY_CARDS: 'too_many',
  CONTENT_CLIPPED: 'clipped',
  CODE_FIDELITY: 'grounding',
  SOURCE_REF_CODE_MISMATCH: 'grounding',
  MISSING_SOURCE_REF: 'grounding',
  INVALID_SOURCE_REF_FILE: 'grounding',
  INVALID_SOURCE_REF_RANGE: 'grounding',
  INVALID_HIGHLIGHT_LINES: 'grounding',
};

const NOTICE_CODE_RE = new RegExp(`\\b(?:${Object.keys(NOTICE_CODE_KINDS).join('|')})\\b`, 'g');
const UNKNOWN_CODE_RE = /\b[A-Z][A-Z0-9]*_[A-Z0-9_]+\b/;

const QUICK_FIX_COMPRESS_DIRECTIVE =
  '请合并零碎章节与偏空页，把总卡片数压缩到 18 张以内，解决超页问题；不要改动已锁定内容。';
const QUICK_FIX_OVERFLOW_DIRECTIVE =
  '请修复内容溢出页面：适当删短或拆页，确保所有页面不再溢出；不要改动已锁定内容。';
const QUICK_FIX_GROUNDING_DIRECTIVE =
  '请修复未通过源码溯源校验的代码块：依据原文真实源码修正 sourceRef、代码内容与高亮行号；不要改动已锁定内容。';
const QUICK_FIX_BOTH_DIRECTIVE =
  '请修复内容溢出与源码溯源问题：适当删短或拆页，确保页面不再溢出；依据原文真实源码修正代码块的 sourceRef、代码内容与高亮行号；不要改动已锁定内容。';

function collectNoticeKinds(note: string): AgentNoticeKind[] {
  const kinds: AgentNoticeKind[] = [];
  for (const match of note.matchAll(NOTICE_CODE_RE)) {
    const kind = NOTICE_CODE_KINDS[match[0]];
    if (kind && !kinds.includes(kind)) kinds.push(kind);
  }
  return kinds;
}

/** 将顶栏中的内部错误码翻译为用户可读的中文提示；普通文案原样返回。 */
export function formatAgentNotice(note: string | undefined, totalCards?: number): string {
  const raw = note?.trim();
  if (!raw) return '';

  const kinds = collectNoticeKinds(raw);
  if (!kinds.length) {
    return UNKNOWN_CODE_RE.test(raw) ? '存在未解决的校验问题，请检查当前稿件' : raw;
  }

  const parts: string[] = [];
  for (const kind of kinds) {
    if (kind === 'too_many') {
      parts.push(totalCards ? `当前共 ${totalCards} 张，超过平台 18 张上限` : '卡片总数超过平台 18 张上限');
    } else if (kind === 'clipped') {
      parts.push('部分页面内容溢出，需要删短或拆页');
    } else {
      parts.push('部分代码块未通过源码溯源校验');
    }
  }
  return parts.join('；');
}

/** 顶栏上的一行进度 */
export function AgentStatus({
  agent,
  totalCards,
  disabled = false,
  onQuickFix,
}: {
  agent: UseAgentResult;
  totalCards?: number;
  disabled?: boolean;
  onQuickFix?: (directive: string) => void;
}) {
  const { phase, round, maxRounds, note, error, telemetry, exitStatus } = agent.state;
  if (phase === 'idle') return <div className="st-status" />;

  const incomplete = exitStatus && exitStatus !== 'completed';
  const tone = exitStatus === 'failed' ? 'failed' : incomplete ? 'stopped' : phase;
  const rawText = error || note || (exitStatus ? EXIT_TEXT[exitStatus] : PHASE_TEXT[phase]);
  const text = error ? error : formatAgentNotice(note, totalCards) || (exitStatus ? EXIT_TEXT[exitStatus] : PHASE_TEXT[phase]);

  const noticeKinds = !error && note ? collectNoticeKinds(note) : [];
  const canQuickFix = !agent.running && exitStatus === 'needs_input' && !!onQuickFix && noticeKinds.length > 0;
  const quickFixLabel = noticeKinds.includes('too_many') ? '让 AI 压缩到 18 张内' : '去 AI 助手修复';
  const quickFixDirective = noticeKinds.includes('too_many')
    ? QUICK_FIX_COMPRESS_DIRECTIVE
    : noticeKinds.includes('clipped') && noticeKinds.includes('grounding')
      ? QUICK_FIX_BOTH_DIRECTIVE
      : noticeKinds.includes('clipped')
        ? QUICK_FIX_OVERFLOW_DIRECTIVE
        : QUICK_FIX_GROUNDING_DIRECTIVE;

  return (
    <div className={`st-status is-${tone}`}>
      <i />
      <span role="status" title={rawText}>{text}</span>
      {canQuickFix ? (
        <button
          type="button"
          className="st-status-fix"
          disabled={disabled}
          onClick={() => onQuickFix?.(quickFixDirective)}
          title={disabled ? '请先处理保存冲突' : quickFixLabel}
        >
          <Icon name="generate" size={12} />
          {quickFixLabel}
        </button>
      ) : null}
      {agent.running && round > 0 ? (
        <em>
          {round}/{maxRounds}
        </em>
      ) : null}
      <AgentTelemetryBadge
        telemetry={telemetry}
        exitText={exitStatus && EXIT_TEXT[exitStatus]}
        showSummary={phase === 'done' && !incomplete}
      />
    </div>
  );
}

/**
 * 画布上方的锁定条。Agent 跑着的时候卡片和面板都改不了，
 * 只靠顶栏那行灰字，用户会以为已经能编辑了，点了却没反应
 */
export function AgentLock({ agent }: { agent: UseAgentResult }) {
  if (!agent.running) return null;
  const { phase, round, maxRounds } = agent.state;

  return (
    <div className="st-lock" role="status">
      <i />
      <b>
        {PHASE_TEXT[phase]}
        {round > 0 ? ` · 第 ${round}/${maxRounds} 轮` : ''}
      </b>
      <span>完成前卡片和面板都不能编辑</span>
      <button type="button" onClick={agent.stop}>
        <Icon name="stop" size={14} />
        停止并编辑
      </button>
    </div>
  );
}

/** 语义选图确认卡：确认前零写入，清晰展示选图/图注溯源/遗漏/风险摘要供人工把关 */
export function SemanticConfirmCard({ agent }: { agent: UseAgentResult }) {
  const proposal = agent.pendingConfirmation;
  if (!proposal) return null;
  const { diff } = proposal;

  return (
    <div className="st-confirm" role="dialog" aria-label="语义选图确认卡">
      <div className="st-confirm-head">
        <b>语义选图确认卡（确认前不会改动稿件）</b>
        <span>第 {proposal.round} 轮提议</span>
      </div>
      <ul className="st-confirm-lines">
        {diff.summary_lines.map((line, idx) => (
          <li key={idx}>{line}</li>
        ))}
      </ul>
      {diff.warnings.length > 0 ? (
        <div className="st-confirm-warn" role="alert">
          {diff.warnings.map((w, idx) => (
            <div key={idx}>{w}</div>
          ))}
        </div>
      ) : null}
      <div className="st-confirm-acts">
        <button
          type="button"
          className="btn is-primary"
          disabled={!diff.canConfirm}
          onClick={agent.confirmProposal}
        >
          确认应用
        </button>
        <button type="button" className="btn" onClick={agent.rejectProposal}>
          拒绝并停止
        </button>
      </div>
    </div>
  );
}

/** 面板顶部的同一句提示，面板变灰时告诉用户为什么 */
export function AgentLockNote() {
  return (
    <div className="pane-lock">
      <Icon name="warn" size={14} />
      AI 正在修改这一稿，完成后才能编辑。想现在就改，点画布上方的「停止并编辑」。
    </div>
  );
}
