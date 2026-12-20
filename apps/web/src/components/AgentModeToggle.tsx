import { useAgentMode } from '../agent/useAgent';

const DESCRIPTION = '整份生成时，AI 可按需读取原文、检查卡片，可能增加模型调用次数。';

export function AgentModeToggle({ compact = false, disabled = false, protectedDraft = false }: { compact?: boolean; disabled?: boolean; protectedDraft?: boolean }) {
  const { mode, setMode } = useAgentMode();
  return (
    <label className="agent-mode" title={protectedDraft ? '带锁稿件始终使用探索修版，解锁后恢复原偏好' : disabled ? '本次生成结束后可切换模式' : DESCRIPTION}>
      <input
        type="checkbox"
        role="switch"
        aria-label="探索修版"
        aria-description={DESCRIPTION}
        checked={protectedDraft || mode === 'explore'}
        disabled={disabled || protectedDraft}
        onChange={(e) => setMode(e.target.checked ? 'explore' : 'legacy')}
      />
      探索修版
      {!compact && <span>{DESCRIPTION}</span>}
    </label>
  );
}
