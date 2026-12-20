import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Link, useLocation, useParams } from 'react-router-dom';
import { buildArticleIndex, type Deck, type SourceArticle } from '@rcs/shared';
import { articleApi, deckApi } from '../api/endpoints';
import { useDeckEditor, type DeckHistory } from '../editor/useDeckEditor';
import { useExternalRevision } from '../editor/useExternalRevision';
import { useLayoutUpload } from '../editor/useLayoutUpload';
import { useDeckLayout } from '../layout/useDeckLayout';
import { useAgent } from '../agent/useAgent';
import { Measurer } from '../render/Measurer';
import { CardStudio } from '../components/CardStudio';
import { Empty } from '../ui/Empty';
import { Icon } from '../ui/icons';
import { Spinner } from '../ui/Logo';
import { toast } from '../ui/feedback';

export function EditorPage() {
  const { deckId = '' } = useParams();
  const autostart = Boolean((useLocation().state as { autostart?: boolean } | null)?.autostart);
  const [deck, setDeck] = useState<Deck | null>(null);
  const [article, setArticle] = useState<SourceArticle | null>(null);
  const [error, setError] = useState('');
  /** 外部改稿后整块编辑区重挂：撤销栈、测高缓存都属于旧稿，不能接着用 */
  const [reloads, setReloads] = useState(0);

  const onReload = useCallback((latest: Deck) => {
    setDeck(latest);
    setReloads(n => n + 1);
  }, []);

  useEffect(() => {
    let alive = true;
    void (async () => {
      try {
        const d = await deckApi.get(deckId);
        const a = await articleApi.get(d.articleId);
        if (!alive) return;
        setDeck(d);
        setArticle(a);
      } catch (err) {
        if (alive) setError((err as Error).message);
      }
    })();
    return () => {
      alive = false;
    };
  }, [deckId]);

  if (error) return <EditorFallback error={error} />;
  if (!deck || !article) return <EditorFallback />;

  return (
    <Workspace
      key={`${deck.id}:${reloads}`}
      initial={deck}
      article={article}
      autostart={autostart && reloads === 0}
      onReload={onReload}
      onRetryImages={async () => setArticle(await articleApi.retryImages(article.id))}
      onArticleChange={setArticle}
    />
  );
}

function EditorFallback({ error }: { error?: string }) {
  return (
    <div className="editor-fallback">
      {error ? (
        <Empty icon="warn" title="这份稿子打不开" text={error} />
      ) : (
        <>
          <Spinner size={22} />
          <span>正在打开编辑台…</span>
        </>
      )}
      <Link to="/" className="btn">
        <Icon name="back" />
        返回文章列表
      </Link>
    </div>
  );
}

function Workspace({
  initial,
  onReload,
  article,
  autostart,
  onRetryImages,
  onArticleChange,
}: {
  initial: Deck;
  onReload: (latest: Deck) => void;
  article: SourceArticle;
  autostart: boolean;
  onRetryImages: () => Promise<void>;
  onArticleChange: (article: SourceArticle) => void;
}) {
  const agentRef = useRef<ReturnType<typeof useAgent> | null>(null);
  const getAgent = useCallback(() => agentRef.current, []);
  const editor = useDeckEditor(initial, onReload, getAgent);
  const index = useMemo(() => buildArticleIndex(article), [article]);
  const { images } = index;
  const layout = useDeckLayout(editor.deck, index);
  const agent = useAgent(editor.deck, editor.updateAgentDeck, layout, index, {
    isolatedTrial: true, userEditSeq: () => editor.snapshot().userEditSeq,
  });
  agentRef.current = agent;
  useExternalRevision(initial.id, version => {
    void editor.externalRevision(version)?.catch(() => toast.error('重新加载失败，本地稿件已保留'));
  });
  useLayoutUpload(editor.deck, layout);

  useEffect(() => {
    if (editor.conflict && agent.running) agent.stop();
  }, [agent.stop, agent.running, editor.conflict]);

  useEffect(() => {
    if (!autostart || editor.conflict || editor.deck.blocks.length > 0) return;
    agent.start();
  }, [autostart, agent.start, editor.conflict, editor.deck.blocks.length]);

  const history: DeckHistory = useMemo(
    () => ({
      canUndo: editor.canUndo && !agent.running,
      canRedo: editor.canRedo && !agent.running,
      undo: editor.undo,
      redo: editor.redo,
    }),
    [editor.canUndo, editor.canRedo, editor.undo, editor.redo, agent.running],
  );

  return (
    <>
      <CardStudio
        deck={editor.deck}
        article={article}
        images={images}
        layout={layout}
        updateDeck={editor.updateDeck}
        history={history}
        save={{ state: editor.saveState, retry: editor.retrySave, conflict: editor.conflict,
          copyLocalDraft: editor.copyLocalDraft, reloadLatest: editor.reloadLatest }}
        agent={agent}
        onRetryImages={onRetryImages}
        onArticleChange={onArticleChange}
      />
      {/* 测高容器必须始终挂载，否则分页永远拿不到高度 */}
      <Measurer
        blocks={layout.activeBlocks}
        images={images}
        settings={editor.deck.settings}
        onMeasure={layout.onMeasure}
      />
      {/* 自动补图隔离试排容器：独立离屏测高，不触碰正式稿、自动保存、历史与 AI 快照 */}
      {agent.trial && (
        <Measurer
          key={agent.trial.id}
          blocks={agent.trial.blocks}
          images={images}
          settings={agent.trial.settings}
          onMeasure={agent.trial.onMeasure}
        />
      )}
    </>
  );
}
