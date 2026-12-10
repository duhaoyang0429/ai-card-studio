import type { CardBlockKind, ContentType, CoverVariant } from './deck.js';

/** 对比 aiSnapshot（AI 初稿）与人工精修终稿提取出的结构化修改偏好 */
export interface EditDiffSummary {
  hasAiSnapshot: boolean;
  coverEditedFields: string[];
  removedCount: number;
  addedCount: number;
  modifiedCount: number;
  removedByKind: Partial<Record<CardBlockKind, number>>;
  addedByKind: Partial<Record<CardBlockKind, number>>;
  modifiedByKind: Partial<Record<CardBlockKind, number>>;
  /** 正文字符总量的变化率（负数表示人工精简，正数表示人工扩写） */
  textLengthDeltaRatio: number;
  /** 自动归纳出的可读改稿偏好规则，可直接注入后续生成上下文 */
  preferenceRules: string[];
}

/** 沉淀到飞轮样本库中的精简风格样例 */
export interface StyleSampleExemplar {
  coverTitle: string;
  coverVariant: CoverVariant;
  coverKicker?: string;
  themeId: string;
  accentId: string;
  targetCards: number;
  sampleBlocks: Array<{ kind: CardBlockKind; summary: string }>;
}

/** 一条持久化的人工精修风格样本 */
export interface StyleSampleItem {
  id: string;
  deckId: string;
  articleId: string;
  title: string;
  contentType: ContentType;
  themeId: string;
  keywords: string[];
  summary: string;
  editDiff: EditDiffSummary;
  exemplar: StyleSampleExemplar;
  embeddingModel?: string | null;
  createdAt: string;
  updatedAt: string;
}

export type FlywheelRetrievalMode = 'vector' | 'lexical-fallback' | 'none';

export interface FinalizeDeckResult {
  sample: StyleSampleItem;
  totalSamples: number;
  embeddingMode: 'vector' | 'lexical-fallback';
}

export interface RetrievedStyleMatch {
  sample: StyleSampleItem;
  score: number;
  vectorScore?: number;
  lexicalScore: number;
}

export interface FlywheelRetrievalResult {
  mode: FlywheelRetrievalMode;
  matches: RetrievedStyleMatch[];
  promptContext: string;
  injectedChars: number;
}
