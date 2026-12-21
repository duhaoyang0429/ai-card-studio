import { useEffect, useRef, useState } from 'react';
import {
  isCodeSource,
  type Deck,
  type ReviewIssue,
  type ReviewReport,
  type SourceArticle,
} from '@rcs/shared';
import { agentApi } from '../../api/endpoints';
import { explorationKey } from '../../agent/runner';
import type { UseAgentResult } from '../../agent/useAgent';
import type { DeckHistory } from '../../editor/useDeckEditor';
import { errorText } from '../../ui/feedback';
import { Icon } from '../../ui/icons';
import { Spinner } from '../../ui/Logo';
import type { SaveStatusProps } from './SaveStatus';

export interface AssistantPanelProps {
  article: SourceArticle;
  deck: Deck;
  agent: UseAgentResult;
  history: DeckHistory;
  save: SaveStatusProps;
  onJumpToTarget: (target: { pageIndex?: number; blockId?: string }) => void;
}

const SEVERITY_LABEL: Record<ReviewIssue['severity'], string> = {
  critical: '严重',
  major: '重要',
  minor: '提示',
};

function formatSourceLines(lines?: number[]): string {
  if (!lines?.length) return '';
  const sorted = [...new Set(lines)].sort((a, b) => a - b);
  return sorted.length === 1 ? `L${sorted[0]}` : `L${sorted[0]}–L${sorted[sorted.length - 1]}`;
}

function isDefaultChecked(issue: ReviewIssue): boolean {
  return issue.severity === 'critical' || issue.severity === 'major';
}

export function AssistantPanel({ article, deck, agent, history, save, onJumpToTarget }: AssistantPanelProps) {
  const isCode = isCodeSource(article);
  const conflict = save.state === 'conflict' || !!save.conflict;
  const lockedBlockIds = new Set([
    ...(deck.lockedBlockIds ?? []),
    ...(deck.lockedPages ?? []).flatMap(page => page.blockIds),
  ]);
  const lockedPages = deck.lockedPages?.length ?? 0;
  const busy = agent.running;

  const [focus, setFocus] = useState('');
  const [review, setReview] = useState<ReviewReport | null>(null);
  const [reviewKey, setReviewKey] = useState<string | null>(null);
  const [selected, setSelected] = useState<Set<number>>(new Set());
  const [reviewing, setReviewing] = useState(false);
  const [reviewError, setReviewError] = useState('');
  const [located, setLocated] = useState<number | null>(null);
  const reviewAbortRef = useRef<AbortController | null>(null);

  const [directives, setDirectives] = useState<string[]>([]);
  const [draft, setDraft] = useState('');

  useEffect(() => () => reviewAbortRef.current?.abort(), []);

  const staleReview = review !== null && reviewKey !== null && reviewKey !== explorationKey(deck);

  const runReview = async () => {
    if (conflict || reviewing || busy) return;
    reviewAbortRef.current?.abort();
    const controller = new AbortController();
    reviewAbortRef.current = controller;
    setReviewing(true);
    setReviewError('');
    const key = explorationKey(deck);
    try {
      const report = await agentApi.review(deck.id, {
        cover: deck.cover,
        blocks: deck.blocks,
        disabledBlockIds: deck.disabledBlockIds ?? [],
        canvasVersion: 0,
        ...(focus.trim() ? { focus: focus.trim() } : {}),
      }, controller.signal);
      if (controller.signal.aborted) return;
      setReview(report);
      setReviewKey(key);
      setLocated(null);
      const issues = Array.isArray(report.issues) ? report.issues : [];
      setSelected(new Set(issues.flatMap((issue, index) => (isDefaultChecked(issue) ? [index] : []))));
    } catch (err) {
      if (controller.signal.aborted) return;
      setReviewError(errorText(err, '独立技术审查失败'));
    } finally {
      if (reviewAbortRef.current === controller) {
        reviewAbortRef.current = null;
        setReviewing(false);
      }
    }
  };

  const cancelReview = () => {
    reviewAbortRef.current?.abort();
    reviewAbortRef.current = null;
    setReviewing(false);
  };

  const toggleIssue = (index: number) => {
    setSelected(prev => {
      const next = new Set(prev);
      if (next.has(index)) next.delete(index);
      else next.add(index);
      return next;
    });
  };

  const selectedIssues = review ? review.issues.filter((_, index) => selected.has(index)) : [];

  const reviseSelected = () => {
    if (!review || conflict || busy || reviewing || !selectedIssues.length) return;
    const filtered: ReviewReport = { ...review, issues: selectedIssues, verdict: 'needs_fix' };
    const lines = selectedIssues.map((issue, index) => {
      const where = [issue.blockId ? `块 ${issue.blockId}` : '', formatSourceLines(issue.sourceLines)]
        .filter(Boolean).join(' ');
      const suggestion = issue.suggestion ? `（建议：${issue.suggestion}）` : '';
      return `${index + 1}. [${issue.severity}]${where ? ` ${where}` : ''} ${issue.claim}${suggestion}`;
    });
    const directive = [
      `请按独立技术审查选中的 ${selectedIssues.length} 条意见修订当前稿件：`,
      ...lines,
      '先对照源码修正事实性问题，再检查排版；不要修改已锁定内容。',
    ].join('\n');
    setDirectives(prev => [...prev, directive]);
    agent.instruct(directive, { reviewReport: filtered });
  };

  const sendDirective = (text?: string) => {
    const value = (text ?? draft).trim();
    if (!value || conflict || busy) return;
    setDirectives(prev => [...prev, value]);
    setDraft('');
    agent.instruct(value);
  };

  const quickDirectives = isCode
    ? ['核对本页源码引用', '优化当前页表达', '解决偏空页并保护已锁定页']
    : ['优化当前页表达', '解决偏空页并保护已锁定页', '精简冗余文案并保持原意'];

  const state = agent.state;
  const latestDirectiveIndex = directives.length - 1;
  const runSummary = state.telemetry?.finishSummary;

  return (
    <div className="pane asst">
      <section className="asst-safe" aria-label="安全与撤销">
        <div className="asst-safe-info">
          <Icon name="lock" size={14} />
          <span>
            {lockedBlockIds.size || lockedPages
              ? `已锁定 ${lockedBlockIds.size} 块 · ${lockedPages} 页，AI 自动保护`
              : '未锁定内容，AI 仍受硬校验与锁规则保护'}
          </span>
        </div>
        <button
          type="button"
          className="act asst-undo"
          disabled={busy || !history.canUndo}
          onClick={history.undo}
          title="撤销最近一轮改动"
        >
          <Icon name="undo" size={14} />
          撤销上次改动
        </button>
        {conflict ? (
          <p className="asst-conflict" role="alert">
            <Icon name="warn" size={14} />
            稿件存在保存冲突，请先处理冲突再发起审查或指令。
          </p>
        ) : null}
      </section>

      {isCode ? (
        <section className="pane-sec asst-review" aria-label="独立技术审查">
          <h3>
            独立技术审查
            <span className="asst-tag">源码模式</span>
          </h3>
          <label className="asst-field">
            <span>审查重点（可选）</span>
            <input
              type="text"
              className="asst-focus"
              value={focus}
              placeholder="例如：重点核对异常与重试条件"
              disabled={reviewing || conflict || busy}
              onChange={event => setFocus(event.target.value)}
            />
          </label>
          <div className="pane-acts">
            {reviewing ? (
              <button type="button" className="act asst-review-cancel" onClick={cancelReview}>
                <Icon name="stop" size={14} />
                取消审查
              </button>
            ) : (
              <button
                type="button"
                className="act asst-review-run"
                disabled={conflict || busy}
                onClick={() => void runReview()}
              >
                <Icon name="generate" size={14} />
                运行独立技术审查
              </button>
            )}
            {reviewing ? (
              <span className="asst-progress" role="status">
                <Spinner size={12} />
                正在独立审查…
              </span>
            ) : null}
          </div>
          {reviewError ? (
            <p className="asst-error" role="alert">
              {reviewError}
            </p>
          ) : null}

          {review ? (
            <div className="asst-report">
              <div className="asst-verdict-row">
                <span className={`asst-verdict ${review.verdict === 'pass' ? 'is-pass' : 'is-fix'}`}>
                  {review.verdict === 'pass' ? '审查通过' : `发现 ${review.issues.length} 处待核验`}
                </span>
                {review.usage ? (
                  <span className="asst-usage">
                    {review.usage.promptTokens + review.usage.completionTokens} Token（输入 {review.usage.promptTokens} / 输出 {review.usage.completionTokens}）
                  </span>
                ) : null}
              </div>
              <p className="asst-report-summary">{review.summary}</p>
              {staleReview ? (
                <p className="asst-stale" role="alert">
                  稿件已变更，建议重新审查
                </p>
              ) : null}

              {review.issues.length ? (
                <ul className="asst-issues">
                  {review.issues.map((issue, index) => (
                    <li key={index} className={`asst-issue${located === index ? ' is-located' : ''}`}>
                      <div className="asst-issue-head">
                        <label className="asst-issue-check">
                          <input
                            type="checkbox"
                            checked={selected.has(index)}
                            onChange={() => toggleIssue(index)}
                            aria-label={`勾选意见：${issue.claim}`}
                          />
                          <span className={`asst-sev is-${issue.severity}`}>{SEVERITY_LABEL[issue.severity]}</span>
                        </label>
                        {issue.sourceLines?.length ? (
                          <span className="asst-lines">{formatSourceLines(issue.sourceLines)}</span>
                        ) : null}
                        <button
                          type="button"
                          className="asst-locate"
                          onClick={() => {
                            setLocated(index);
                            onJumpToTarget({
                              ...(issue.blockId ? { blockId: issue.blockId } : {}),
                              ...(issue.pageIndex !== undefined ? { pageIndex: issue.pageIndex } : {}),
                            });
                          }}
                        >
                          定位
                        </button>
                      </div>
                      <p className="asst-claim">{issue.claim}</p>
                      {issue.evidence ? (
                        <p className="asst-evidence">
                          <b>依据</b>
                          {issue.evidence}
                        </p>
                      ) : null}
                      {issue.suggestion ? (
                        <p className="asst-suggest">
                          <b>建议</b>
                          {issue.suggestion}
                        </p>
                      ) : null}
                    </li>
                  ))}
                </ul>
              ) : null}

              <div className="pane-acts">
                <button
                  type="button"
                  className="act asst-fix"
                  disabled={conflict || busy || reviewing || !selectedIssues.length}
                  onClick={reviseSelected}
                >
                  <Icon name="generate" size={14} />
                  按选中意见让 AI 修订（已选 {selectedIssues.length} 条）
                </button>
              </div>
            </div>
          ) : null}
        </section>
      ) : null}

      <section className="pane-sec asst-chat" aria-label="对话式局部改稿">
        <h3>对话式局部改稿</h3>

        {directives.length ? (
          <div className="asst-log" aria-live="polite">
            {directives.map((text, index) => {
              const latest = index === latestDirectiveIndex;
              return (
                <div className="asst-turn" key={index}>
                  <div className="asst-msg is-user">
                    <b>你</b>
                    <p>{text}</p>
                  </div>
                  {latest ? (
                    <div className="asst-msg is-ai" data-run-state={state.phase}>
                      <b>AI</b>
                      {busy ? (
                        <p className="asst-running">
                          <Spinner size={12} />
                          {state.note || '正在处理指令…'}
                        </p>
                      ) : (
                        <>
                          {runSummary ? <p className="asst-summary">{runSummary}</p> : null}
                          {state.error || state.note ? <p className="asst-note">{state.error || state.note}</p> : null}
                          {agent.lastRunChanged ? (
                            <p className="asst-changed">已修改画布，可点上方「撤销上次改动」一键还原。</p>
                          ) : null}
                        </>
                      )}
                      {agent.decisions.length ? (
                        <details className="asst-trace">
                          <summary>执行轨迹（{agent.decisions.length} 步）</summary>
                          <ol>
                            {agent.decisions.map((decision, step) => (
                              <li key={step}>
                                <span>round {decision.round}</span>
                                <code>{decision.tool}</code>
                                <em className={decision.status === 'executed' ? 'is-ok' : 'is-blocked'}>
                                  {decision.status}
                                </em>
                                <span>{`changed: ${String(decision.changed)}`}</span>
                                {decision.reason ? <span className="asst-reason">{decision.reason}</span> : null}
                              </li>
                            ))}
                          </ol>
                        </details>
                      ) : null}
                    </div>
                  ) : null}
                </div>
              );
            })}
          </div>
        ) : (
          <p className="pane-hint">
            用自然语言指挥 AI 局部改稿，例如修改某页文案、处理偏空页；锁定内容会自动保护。
          </p>
        )}

        <div className="asst-capsules">
          {quickDirectives.map(text => (
            <button
              key={text}
              type="button"
              className="asst-capsule"
              disabled={conflict || busy}
              onClick={() => setDraft(text)}
            >
              {text}
            </button>
          ))}
        </div>

        <textarea
          className="asst-input"
          rows={4}
          value={draft}
          aria-label="输入改稿指令"
          placeholder="例如：把第 3 页的例子换成更贴近原文的版本，保留锁定页"
          disabled={conflict || busy}
          onChange={event => setDraft(event.target.value)}
          onKeyDown={event => {
            if ((event.metaKey || event.ctrlKey) && event.key === 'Enter') {
              event.preventDefault();
              sendDirective();
            }
          }}
        />

        <div className="pane-acts asst-send-row">
          {busy ? (
            <button type="button" className="act is-danger asst-stop" onClick={agent.stop}>
              <Icon name="stop" size={14} />
              停止
            </button>
          ) : (
            <button
              type="button"
              className="act asst-send"
              disabled={conflict || !draft.trim()}
              onClick={() => sendDirective()}
            >
              <Icon name="generate" size={14} />
              发送指令
            </button>
          )}
        </div>
        <p className="pane-hint">Ctrl/Cmd + Enter 发送。整轮多步修改只记 1 条撤销快照，可一次还原。</p>
      </section>
    </div>
  );
}
