import { useCallback } from 'react';
import { useNavigate } from 'react-router-dom';
import { create } from 'zustand';
import { articleApi, deckApi } from '../api/endpoints';
import { errorText } from '../ui/feedback';

export type CreateMode = 'file' | 'paste' | 'java';

export const MARKDOWN_EXT = /\.(md|markdown|txt)$/i;
export const JAVA_EXT = /\.java$/i;
export const MIN_LENGTH = 50;

interface CreateState {
  dialog: CreateMode | null;
  busy: boolean;
  error: string;
  open: (mode: CreateMode) => void;
  close: () => void;
  fail: (error: string) => void;
}

/** 新建入口散在侧边栏、首页和整页拖放上，状态放一处，忙碌遮罩和报错才不会各显示各的 */
export const useCreate = create<CreateState>((set, get) => ({
  dialog: null,
  busy: false,
  error: '',
  open: (dialog) => set({ dialog, error: '' }),
  close: () => {
    if (!get().busy) set({ dialog: null, error: '' });
  },
  fail: (error) => set({ error }),
}));

export async function readMarkdownFile(file: File): Promise<{ text: string; title?: string }> {
  if (!MARKDOWN_EXT.test(file.name)) throw new Error('请选择 .md、.markdown 或 .txt 文件');
  const text = (await file.text()).replace(/^\uFEFF/, '');
  if (text.trim().length < MIN_LENGTH) throw new Error('文件内容太短，看起来不是一篇长图文');
  const title = file.name.replace(MARKDOWN_EXT, '').trim();
  return { text, title: title || undefined };
}

export async function readJavaFile(file: File): Promise<{ text: string; fileName: string }> {
  if (!JAVA_EXT.test(file.name)) throw new Error('请选择 .java 源码文件');
  const text = (await file.text()).replace(/^\uFEFF/, '');
  if (!text.trim()) throw new Error('源码文件为空');
  return { text, fileName: file.name.trim() || 'Source.java' };
}

/** 建文章、建稿子、进编辑台并自动开写初稿 */
export function useCreateArticle() {
  const navigate = useNavigate();

  const openDeck = useCallback(
    async (request: () => ReturnType<typeof articleApi.create>) => {
      if (useCreate.getState().busy) return;
      useCreate.setState({ busy: true, error: '' });
      try {
        const article = await request();
        const deck = await deckApi.create(article.id);
        useCreate.setState({ busy: false, dialog: null });
        navigate(`/decks/${deck.id}`, { state: { autostart: true } });
      } catch (err) {
        useCreate.setState({ busy: false, error: errorText(err, '创建失败，请重试') });
      }
    },
    [navigate],
  );

  const fromText = useCallback(
    (markdown: string, title?: string) => openDeck(() => articleApi.create(markdown, title)),
    [openDeck],
  );

  const fromFile = useCallback(
    async (file: File | undefined) => {
      if (!file) return;
      try {
        const { text, title } = await readMarkdownFile(file);
        await fromText(text, title);
      } catch (err) {
        useCreate.setState({ dialog: useCreate.getState().dialog ?? 'file', error: errorText(err) });
      }
    },
    [fromText],
  );

  const fromJava = useCallback(
    (code: string, fileName = 'Source.java', instruction?: string) =>
      openDeck(() => articleApi.create(code, undefined, {
        sourceKind: 'code',
        fileName: fileName.trim() || 'Source.java',
        language: 'java',
        ...(instruction?.trim() ? { instruction: instruction.trim() } : {}),
      })),
    [openDeck],
  );

  const fromJavaFile = useCallback(
    async (file: File | undefined, instruction?: string) => {
      if (!file) return;
      try {
        const { text, fileName } = await readJavaFile(file);
        await fromJava(text, fileName, instruction);
      } catch (err) {
        useCreate.setState({ dialog: useCreate.getState().dialog ?? 'java', error: errorText(err) });
      }
    },
    [fromJava],
  );

  return { fromText, fromFile, fromJava, fromJavaFile };
}
