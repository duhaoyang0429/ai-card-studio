import { useEffect } from 'react';
import type { SaveState, SaveConflict } from '../../editor/useDeckEditor';
import { confirmDialog, toast } from '../../ui/feedback';
import { Icon } from '../../ui/icons';
import { Spinner } from '../../ui/Logo';

export interface SaveStatusProps {
  state: SaveState;
  retry: () => void;
  conflict?: SaveConflict;
  copyLocalDraft: () => Promise<void>;
  reloadLatest: () => Promise<void>;
}

export function SaveStatus({ state, retry, conflict, copyLocalDraft, reloadLatest }: SaveStatusProps) {
  useEffect(() => {
    if (state === 'error') toast.error('自动保存失败，请检查网络后点顶栏的「重试」');
  }, [state]);

  if (state === 'conflict') {
    const reload = async () => {
      const ok = await confirmDialog({
        title: '加载最新稿？',
        body: '这会丢弃当前页面的本地改动和撤销记录。如需保留，请先复制本地备份。',
        confirmText: '放弃本地改动并加载',
      });
      if (ok) await reloadLatest().catch(() => toast.error('重新加载失败，本地稿件仍保留'));
    };
    const copy = () => void copyLocalDraft()
      .then(() => toast.success('本地稿件 JSON 已复制，请粘贴到文件中保存'))
      .catch(() => toast.error('复制失败，请允许访问剪贴板后重试'));
    return (
      <span className="save-status is-error" role="alert">
        <Icon name="warn" size={13} />
        稿件冲突{conflict?.currentVersion ? ' · v' + conflict.currentVersion : ''}，已暂停保存
        <button type="button" className="sb" onClick={copy}>复制本地备份</button>
        <button type="button" className="sb" onClick={reload}>重载最新稿</button>
      </span>
    );
  }
  if (state === 'error') {
    return (
      <button type="button" className="save-status is-error" onClick={retry}>
        <Icon name="warn" size={13} />
        保存失败 · 重试
      </button>
    );
  }
  if (state === 'saved') {
    return (
      <span className="save-status" title="所有改动都已自动保存">
        <Icon name="cloud" size={13} />
        已保存
      </span>
    );
  }
  return (
    <span className="save-status">
      <Spinner size={11} />
      保存中
    </span>
  );
}
