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

/** 顶栏上的一行进度 */
export function AgentStatus({ agent }: { agent: UseAgentResult }) {
  const { phase, round, maxRounds, note, error, telemetry, exitStatus } = agent.state;
  if (phase === 'idle') return <div className="st-status" />;

  const incomplete = exitStatus && exitStatus !== 'completed';
  const tone = exitStatus === 'failed' ? 'failed' : incomplete ? 'stopped' : phase;
  const text = error || note || (exitStatus ? EXIT_TEXT[exitStatus] : PHASE_TEXT[phase]);
  return (
    <div className={`st-status is-${tone}`}>
      <i />
      <span role="status" title={text}>{text}</span>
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
