import { useState } from 'react';
import type { AgentRunTelemetry } from '@rcs/shared';
import { Icon } from '../../ui/icons';

function formatMs(ms: number): string {
  if (ms < 1000) return `${Math.round(ms)}ms`;
  return `${(ms / 1000).toFixed(1)}s`;
}

function formatTokens(n: number): string {
  if (n >= 1000) return `${(n / 1000).toFixed(1)}k`;
  return String(n);
}

/** 顶栏右侧的轻量「运行诊断」胶囊按钮与展开浮层，展示耗时、Token、滑动压缩与分数轨迹 */
export function AgentTelemetryBadge({
  telemetry,
  exitText,
  showSummary,
}: {
  telemetry?: AgentRunTelemetry;
  exitText?: string;
  showSummary: boolean;
}) {
  const [open, setOpen] = useState(false);

  if (!telemetry) return null;

  const totalTokens = telemetry.totalPromptTokens + telemetry.totalCompletionTokens;
  const savedPct = Math.round(telemetry.compactionRatio * 100);
  const summaryParts = [formatMs(telemetry.totalLatencyMs)];
  if (totalTokens > 0) summaryParts.push(`${formatTokens(totalTokens)} tok`);
  if (savedPct > 0) summaryParts.push(`压缩 -${savedPct}%`);

  return (
    <div className="st-diag-wrap">
      <button
        type="button"
        className={`st-diag-btn${open ? ' is-open' : ''}${telemetry.rolledBackToBest ? ' is-warn' : ''}`}
        onClick={() => setOpen((v) => !v)}
        aria-expanded={open}
        aria-label={`运行诊断 · ${summaryParts.join(' · ')}`}
        title="查看本次 Agent 运行耗时、Token 用量与上下文压缩诊断"
      >
        <Icon name="chart" size={13} />
        <span>{summaryParts.join(' · ')}</span>
      </button>

      {open ? (
        <div className="st-diag-pop" role="dialog" aria-label="Agent 运行诊断">
          <header className="st-diag-head">
            <div>
              <b>运行诊断与时延统计</b>
              {telemetry.model ? <span>{telemetry.model}</span> : null}
            </div>
            <button type="button" className="st-diag-close" onClick={() => setOpen(false)} aria-label="关闭诊断">
              ×
            </button>
          </header>

          <div className="st-diag-kpis">
            <div className="st-diag-kpi">
              <span>总耗时</span>
              <b>{formatMs(telemetry.totalLatencyMs)}</b>
              <em>初稿 {formatMs(telemetry.draftLatencyMs)}{telemetry.draftGapRetries ? ` · 补章 ${telemetry.draftGapRetries} 次` : ''}</em>
            </div>
            <div className="st-diag-kpi">
              <span>累计 Token</span>
              <b>{totalTokens > 0 ? formatTokens(totalTokens) : '—'}</b>
              <em>
                入 {formatTokens(telemetry.totalPromptTokens)} / 出 {formatTokens(telemetry.totalCompletionTokens)}
              </em>
            </div>
            <div className="st-diag-kpi">
              <span>上下文压缩</span>
              <b>{savedPct > 0 ? `-${savedPct}%` : '0%'}</b>
              <em>省 {telemetry.totalSavedContextChars.toLocaleString()} 字符</em>
            </div>
            <div className="st-diag-kpi">
              {telemetry.mode === 'explore' ? (
                <>
                  <span>探索修版</span>
                  <b>{exitText ?? '进行中'}</b>
                </>
              ) : (
                <>
                  <span>Best-of-N 回退</span>
                  <b className={telemetry.rolledBackToBest ? 'is-warn' : ''}>
                    {telemetry.rolledBackToBest ? '已触发回退' : '未触发'}
                  </b>
                </>
              )}
              <em>{telemetry.rounds.length} 轮修订</em>
            </div>
          </div>

          {showSummary && telemetry.finishSummary && !telemetry.rolledBackToBest ? (
            <div className="st-diag-sec">
              <div className="st-diag-label">模型收尾摘要</div>
              <p className="st-diag-summary">{telemetry.finishSummary}</p>
            </div>
          ) : null}

          {telemetry.scoreTrajectory.length > 0 ? (
            <div className="st-diag-sec">
              <div className="st-diag-label">layoutScore 轨迹（越小越好）</div>
              <div className="st-diag-traj">
                {telemetry.scoreTrajectory.map((score, idx) => (
                  <span key={`${idx}-${score}`} className="st-diag-step">
                    {idx > 0 ? <i>→</i> : null}
                    <em className={score === 0 ? 'is-ok' : ''}>{score.toFixed(1)}</em>
                  </span>
                ))}
              </div>
            </div>
          ) : null}

          {telemetry.flywheel && telemetry.flywheel.matchedSamples > 0 ? (
            <div className="st-diag-sec">
              <div className="st-diag-label">Context Data 飞轮注入</div>
              <p className="st-diag-flywheel">
                命中 {telemetry.flywheel.matchedSamples} 条历史精修样本（{telemetry.flywheel.mode === 'vector' ? '向量混合检索' : '关键词降级检索'}），注入 {telemetry.flywheel.injectedChars} 字符偏好上下文
              </p>
            </div>
          ) : null}

          {telemetry.rounds.length > 0 ? (
            <div className="st-diag-sec">
              <div className="st-diag-label">逐轮修版明细</div>
              <table className="st-diag-table">
                <thead>
                  <tr>
                    <th>轮次</th>
                    <th>耗时</th>
                    <th>Token</th>
                    <th>Patch</th>
                    <th>分数</th>
                    <th>省字符</th>
                  </tr>
                </thead>
                <tbody>
                  {telemetry.rounds.map((r) => {
                    const tok = (r.usage?.promptTokens ?? 0) + (r.usage?.completionTokens ?? 0);
                    return (
                      <tr key={r.round}>
                        <td>
                          #{r.round}
                          {r.toolNames?.length ? <code className="st-diag-tools">{r.toolNames.join(' · ')}</code> : null}
                        </td>
                        <td>{formatMs(r.latencyMs)}</td>
                        <td>{tok > 0 ? formatTokens(tok) : '—'}</td>
                        <td>
                          {r.appliedPatches}
                          {r.skippedPatches ? ` / 跳${r.skippedPatches}` : ''}
                        </td>
                        <td>
                          {r.scoreBefore.toFixed(1)}→{r.scoreAfter.toFixed(1)}
                        </td>
                        <td>{r.savedContextChars > 0 ? `-${r.savedContextChars}` : '0'}</td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}
