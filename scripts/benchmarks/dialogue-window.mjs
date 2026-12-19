import { buildTrajectoryWindow } from '../../packages/shared/dist/index.js';

const anchor = [
  {
    role: 'system',
    content:
      'Track the customer’s currently requested restaurant constraints. Return JSON with keys food, area, price range. Use lowercase English, "dontcare" for explicitly any value, null for unspecified. Distinguish requests from restaurant attributes suggested by staff.',
  },
];

const messages = (t) => ({
  role: 'user',
  content: 'Staff: ' + t.system_transcript + '\nCustomer: ' + t.transcript,
});

const ledger = (rounds) => rounds.map((t) => t.transcript).join('\n');

// Independent control: keep customer utterances and concatenate them directly.
export function customerHistoryPrompt(history, current) {
  const text = history.map((turn) => turn.transcript).join('\n');
  return [...anchor, ...(text ? [{ role: 'user', content: text }] : []), messages(current)];
}

// Allocate half the historical word budget to the beginning, half to the end.
// Preserve speaker labels and paragraph boundaries within both excerpts.
function headTail(history) {
  const budget = ledger(history).match(/\S+/gu)?.length ?? 0;
  if (!budget) return '';
  const text = history
    .flatMap((turn) => [
      ...(turn.system_transcript ? ['Staff: ' + turn.system_transcript] : []),
      'Customer: ' + turn.transcript,
    ])
    .join('\n');
  const words = Array.from(text.matchAll(/\S+/gu));
  if (words.length <= budget) return text;
  const head = words[Math.ceil(budget / 2) - 1];
  const prefix = text.slice(0, head.index + head[0].length);
  const tailSize = Math.floor(budget / 2);
  return tailSize ? prefix + '\n' + text.slice(words[words.length - tailSize].index) : prefix;
}

// A short reply ("any", "yes", etc.) often only makes sense with its antecedent.
// Retain that utterance verbatim without inferring slot names or consulting labels.
export function dialoguePrompt(history, current, arm) {
  if (arm === 'C0' || arm === 'C1') {
    return [...anchor, ...(arm === 'C1' ? history.slice(-1) : history).map(messages), messages(current)];
  }
  if (arm === 'C2') return buildTrajectoryWindow(anchor, history, ledger, [messages(current)]);
  if (arm === 'head-tail') return buildTrajectoryWindow(anchor, history, headTail, [messages(current)]);
  if (arm !== 'C3') throw Error('Unknown dialogue arm');
  const pairedLedger = (rounds) =>
    rounds
      .map((t) =>
        t.system_transcript && t.transcript.trim().split(/\s+/u).length <= 6
          ? messages(t).content
          : t.transcript,
      )
      .join('\n');
  return buildTrajectoryWindow(anchor, history, pairedLedger, [messages(current)]);
}
