import type {
  ContentType,
  FlywheelRetrievalMode,
  FlywheelRetrievalResult,
  RetrievedStyleMatch,
  StyleSampleItem,
} from '@rcs/shared';
import { rankFullText } from './fulltext-ranking';

export interface StyleSampleCandidate {
  sample: StyleSampleItem;
  embedding?: number[] | null;
}

export interface RetrieveStyleOptions {
  queryText: string;
  queryKeywords: string[];
  queryEmbedding?: number[] | null;
  preferredContentType?: ContentType;
  excludeDeckId?: string;
  topK?: number;
  /** 向量混合模式最低相似度阈值（宁缺毋滥，防无关样本污染上下文） */
  vectorMinScore?: number;
  /** 词法降级模式最低相似度阈值 */
  lexicalMinScore?: number;
  /** Replay the keyword-only ranker when comparing retrieval strategies. */
  lexicalRanking?: 'keyword' | 'fulltext';
  /** 注入提示词的严格字符预算上限 */
  maxChars?: number;
}

const DEFAULT_TOP_K = 3;
const DEFAULT_VECTOR_MIN_SCORE = 0.55;
const DEFAULT_LEXICAL_MIN_SCORE = 0.15;
const DEFAULT_MAX_CHARS = 1200;

/** 向量余弦相似度（防御维度不一致与零向量） */
export function cosineSimilarity(a: number[], b: number[]): number {
  if (!a.length || a.length !== b.length) return 0;
  let dot = 0;
  let normA = 0;
  let normB = 0;
  for (let i = 0; i < a.length; i++) {
    const x = a[i] ?? 0;
    const y = b[i] ?? 0;
    dot += x * y;
    normA += x * x;
    normB += y * y;
  }
  if (normA === 0 || normB === 0) return 0;
  return Math.max(0, Math.min(1, dot / (Math.sqrt(normA) * Math.sqrt(normB))));
}

/**
 * 零外部依赖的词法混合相似度（用于无 Embedding Key 时的平滑降级，及向量模式的词法加权）：
 * 结合关键词集合 Dice（缓解查询词与样本词数量不对称）与中英文字符 bigram Dice 相似度。
 */
export function lexicalSimilarity(
  queryText: string,
  queryKeywords: string[],
  candidateText: string,
  candidateKeywords: string[],
): number {
  const kwScore = dice(new Set(queryKeywords.map(norm)), new Set(candidateKeywords.map(norm)));
  const bgScore = dice(bigrams(queryText), bigrams(candidateText));
  if (queryKeywords.length && candidateKeywords.length) {
    return Number((kwScore * 0.75 + bgScore * 0.25).toFixed(4));
  }
  return Number(bgScore.toFixed(4));
}

/**
 * 混合 RAG 样本检索器（Context Data 读闭环核心）：
 * - 当查询向量与候选向量均可用时，启用 0.7*cosine + 0.3*lexical 混合打分；
 * - 无 Embedding Key 或候选无向量时，自动平滑降级为词法+标签混合检索；
 * - 强制执行相似度阈值过滤、Top-K 截断与 Token/字符预算封顶。
 */
export function retrieveStyleSamples(
  candidates: StyleSampleCandidate[],
  opts: RetrieveStyleOptions,
): FlywheelRetrievalResult {
  const topK = opts.topK ?? DEFAULT_TOP_K;
  const maxChars = opts.maxChars ?? DEFAULT_MAX_CHARS;
  const vectorMinScore = opts.vectorMinScore ?? DEFAULT_VECTOR_MIN_SCORE;
  const lexicalMinScore = opts.lexicalMinScore ?? DEFAULT_LEXICAL_MIN_SCORE;

  const filtered = candidates.filter((c) => !opts.excludeDeckId || c.sample.deckId !== opts.excludeDeckId);
  if (!filtered.length) {
    return { mode: 'none', matches: [], promptContext: '', injectedChars: 0 };
  }

  const hasQueryVector = Array.isArray(opts.queryEmbedding) && opts.queryEmbedding.length > 0;
  const canUseVector =
    hasQueryVector &&
    filtered.some((c) => Array.isArray(c.embedding) && c.embedding.length === opts.queryEmbedding!.length);
  const mode: FlywheelRetrievalMode = canUseVector ? 'vector' : 'lexical-fallback';

  let scored: RetrievedStyleMatch[] = [];
  let usedFullText = false;
  for (const c of filtered) {
    const lexicalScore = lexicalSimilarity(
      opts.queryText,
      opts.queryKeywords,
      `${c.sample.title} ${c.sample.summary}`,
      c.sample.keywords,
    );

    const typeBonus =
      opts.preferredContentType && c.sample.contentType === opts.preferredContentType ? 0.05 : 0;

    if (canUseVector && Array.isArray(c.embedding) && c.embedding.length === opts.queryEmbedding!.length) {
      const vectorScore = cosineSimilarity(opts.queryEmbedding!, c.embedding);
      const hybrid = Math.min(1, vectorScore * 0.7 + lexicalScore * 0.3 + typeBonus);
      if (hybrid >= vectorMinScore) {
        scored.push({
          sample: c.sample,
          score: Number(hybrid.toFixed(4)),
          vectorScore: Number(vectorScore.toFixed(4)),
          lexicalScore,
        });
      }
    } else {
      const score = Math.min(1, lexicalScore + typeBonus);
      if (score >= lexicalMinScore) {
        // The first accepted candidate opens the query gate. Full-text ranking
        // then checks every eligible deck on its own evidence, including those
        // that top-16 keyword screening would have removed.
        if (!canUseVector && !scored.length && opts.lexicalRanking !== 'keyword') {
          const fullText = rankFullText(filtered, opts, lexicalMinScore);
          if (fullText.length) {
            scored = fullText;
            usedFullText = true;
            break;
          }
        }
        scored.push({
          sample: c.sample,
          score: Number(score.toFixed(4)),
          lexicalScore,
        });
      }
    }
  }

  if (!canUseVector && !usedFullText) rerankLexicalMatches(scored, opts.queryKeywords);
  scored.sort((a, b) => b.score - a.score || b.sample.updatedAt.localeCompare(a.sample.updatedAt));
  const topMatches = scored.slice(0, topK);

  if (!topMatches.length) {
    return { mode, matches: [], promptContext: '', injectedChars: 0 };
  }

  const promptContext = formatFlywheelPrompt(topMatches, maxChars);
  return {
    mode,
    matches: topMatches,
    promptContext,
    injectedChars: promptContext.length,
  };
}

/** Only rank candidates that passed the original gate. Use document frequency
 * in this eligible pool to discount generic overlaps. Keep lexicalScore raw. */
function rerankLexicalMatches(matches: RetrievedStyleMatch[], queryKeywords: string[]): void {
  if (matches.length < 2 || !queryKeywords.length) return;
  const normalize = (term: string) => term.trim().toLowerCase().replace(/\.+$/, '');
  const query = [...new Set(queryKeywords.map(normalize).filter(Boolean))];
  const df = new Map<string, number>();
  const overlaps = matches.map(({ sample }) => {
    const words = new Set(sample.keywords.map(normalize));
    // Also consider words that fell outside the stored top-16 keywords.
    const text = sample.title + ' ' + sample.summary;
    for (const word of text.match(/[a-z][a-z0-9]*(?:[.\-][a-z0-9]+)*(?:\+\+)?/gi) ?? []) {
      words.add(word.toLowerCase());
    }
    const found = query.filter(term => words.has(term) || (/[\u4e00-\u9fff]/u.test(term) && text.includes(term)));
    for (const term of found) df.set(term, (df.get(term) ?? 0) + 1);
    return found;
  });
  const weights = new Map(query.map(term => [term, Math.log((1 + matches.length) / (1 + (df.get(term) ?? 0)))]));
  const total = [...weights.values()].reduce((a, b) => a + b, 0);
  if (!total) return;
  matches.forEach((match, i) => {
    const coverage = overlaps[i]!.reduce((s, term) => s + weights.get(term)!, 0) / total;
    match.score = Number((match.score + (1 - match.score) * coverage * 0.5).toFixed(4));
  });
}

/**
 * 按严格字符预算组装飞轮上下文：
 * 1) 优先注入跨样本聚合的高频人工精修偏好规则；
 * 2) 再按相关性降序注入精选风格样例（仅借鉴风格、主题与组件排布，严禁照抄旧文章事实）。
 */
export function formatFlywheelPrompt(matches: RetrievedStyleMatch[], maxChars = DEFAULT_MAX_CHARS): string {
  if (!matches.length || maxChars <= 0) return '';

  const header = [
    '## 历史人工精修偏好与相似风格参考（Context Data 飞轮注入）',
    '以下内容来自历史高分定稿样本，仅用于对齐表达风格、篇幅节奏与组件选择，严禁照抄历史文章的事实或数字：',
  ].join('\n');

  if (header.length >= maxChars) return header.slice(0, maxChars);

  const sections: string[] = [header];
  let used = header.length;

  // 1. 聚合高频人工精修偏好（按出现次数 + 最高相关性排序）
  const ruleFreq = new Map<string, { count: number; maxScore: number }>();
  for (const m of matches) {
    for (const rule of m.sample.editDiff.preferenceRules ?? []) {
      const prev = ruleFreq.get(rule);
      ruleFreq.set(rule, {
        count: (prev?.count ?? 0) + 1,
        maxScore: Math.max(prev?.maxScore ?? 0, m.score),
      });
    }
  }

  const rankedRules = [...ruleFreq.entries()]
    .sort((a, b) => b[1].count - a[1].count || b[1].maxScore - a[1].maxScore)
    .map(([rule]) => rule);

  if (rankedRules.length) {
    const ruleLines = ['### 高频人工改稿偏好'];
    for (const r of rankedRules) {
      const candidate = `- ${r}`;
      const block = [...ruleLines, candidate].join('\n');
      if (used + 2 + block.length > maxChars) break;
      ruleLines.push(candidate);
    }
    if (ruleLines.length > 1) {
      const text = ruleLines.join('\n');
      sections.push(text);
      used += 2 + text.length;
    }
  }

  // 2. 按相关性降序注入 Top-K 精修样本结构参考
  const sampleLines = ['### 相似历史精修样本'];
  for (const m of matches) {
    const s = m.sample;
    const ex = s.exemplar;
    const blocksDesc = ex.sampleBlocks.map((b) => `[${b.kind}] ${b.summary}`).join(' | ');
    const line =
      `- 《${s.title}》（相关度 ${Math.round(m.score * 100)}%，类型 ${s.contentType}，主题 ${ex.themeId}/${ex.accentId}，目标 ${ex.targetCards} 张）` +
      `；封面：「${ex.coverTitle}」${blocksDesc ? `；代表块：${blocksDesc}` : ''}`;

    const block = [...sampleLines, line].join('\n');
    if (used + 2 + block.length > maxChars) {
      // 若剩余预算足够容纳精简截断行，则截断保留，否则停止追加
      const remaining = maxChars - used - 2 - sampleLines.join('\n').length - 1;
      if (remaining >= 48) {
        sampleLines.push(`${line.slice(0, remaining - 1)}…`);
      }
      break;
    }
    sampleLines.push(line);
  }

  if (sampleLines.length > 1) {
    sections.push(sampleLines.join('\n'));
  }

  const out = sections.join('\n\n');
  return out.length <= maxChars ? out : out.slice(0, maxChars);
}

function norm(s: string): string {
  return s.trim().toLowerCase();
}

function bigrams(text: string): Set<string> {
  const clean = text.toLowerCase().replace(/[^a-z0-9\u4e00-\u9fff]+/g, '');
  const set = new Set<string>();
  if (clean.length < 2) {
    if (clean) set.add(clean);
    return set;
  }
  for (let i = 0; i < clean.length - 1; i++) {
    set.add(clean.slice(i, i + 2));
  }
  return set;
}

function dice(a: Set<string>, b: Set<string>): number {
  if (!a.size || !b.size) return 0;
  let inter = 0;
  for (const x of a) if (b.has(x)) inter++;
  return (2 * inter) / (a.size + b.size);
}
