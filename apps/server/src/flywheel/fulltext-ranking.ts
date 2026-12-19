import type { RetrievedStyleMatch } from '@rcs/shared';
import type { RetrieveStyleOptions, StyleSampleCandidate } from './retriever';

const K1 = 1.2;
const B = 0.75;

function tokens(text: string): string[] {
  const result: string[] = [];
  for (const [word] of text.toLowerCase().matchAll(/\p{Script=Han}+|[\p{Script=Latin}\p{N}]+(?:\+\+|#)?/gu)) {
    if (!/^\p{Script=Han}/u.test(word)) {
      result.push(word);
    } else {
      const chars = Array.from(word);
      if (chars.length === 1) result.push(word);
      for (let i = 1; i < chars.length; i++) result.push(chars[i - 1]! + chars[i]!);
    }
  }
  return result;
}

/** Normalize BM25 by the query's theoretical maximum, including missing terms.
 * A poor best match does not become confident merely by ranking first. */
export function rankFullText(
  candidates: StyleSampleCandidate[],
  opts: RetrieveStyleOptions,
  minScore: number,
): RetrievedStyleMatch[] {
  const query = new Map<string, number>();
  for (const term of tokens(opts.queryText)) query.set(term, (query.get(term) ?? 0) + 1);
  if (!query.size) return [];

  const df = new Map<string, number>();
  let totalLength = 0;
  const docs = candidates.map(({ sample }) => {
    const terms = tokens(sample.title + ' ' + sample.summary);
    const counts = new Map<string, number>();
    for (const term of terms) {
      if (query.has(term)) counts.set(term, (counts.get(term) ?? 0) + 1);
    }
    for (const term of counts.keys()) df.set(term, (df.get(term) ?? 0) + 1);
    totalLength += terms.length;
    return { sample, counts, length: terms.length };
  });
  if (!totalLength) return [];
  const weights = new Map<string, number>();
  let maximum = 0;
  for (const [term, count] of query) {
    const frequency = df.get(term) ?? 0;
    const weight = count * Math.log1p((docs.length - frequency + 0.5) / (frequency + 0.5));
    weights.set(term, weight);
    maximum += weight * (K1 + 1);
  }
  const averageLength = totalLength / docs.length;
  const matches: RetrievedStyleMatch[] = [];
  for (const { sample, counts, length } of docs) {
    if (!counts.size) continue;
    const norm = K1 * (1 - B + (B * length) / averageLength);
    let raw = 0;
    for (const [term, tf] of counts) raw += (weights.get(term)! * tf * (K1 + 1)) / (tf + norm);
    const lexicalScore = raw / maximum;
    const typeBonus =
      opts.preferredContentType && opts.preferredContentType === sample.contentType ? 0.05 : 0;
    const score = Math.min(1, lexicalScore + typeBonus);
    if (score >= minScore) matches.push({ sample, score, lexicalScore });
  }
  return matches;
}
