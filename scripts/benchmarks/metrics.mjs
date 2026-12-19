export function exactRestaurantState(pred, gold, finish) {
  if (finish !== 'stop' || !pred || Array.isArray(pred) || typeof pred !== 'object') return false;
  return ['food', 'area', 'price range'].every(
    (slot) => Object.hasOwn(pred, slot) && (pred[slot] ?? null) === (gold[slot] ?? null),
  );
}

export function irAtK(ids, grades) {
  const relevant = Object.keys(grades).filter((id) => grades[id] > 0);
  if (!relevant.length) throw Error('Missing positive qrel');
  const recall = (k) => ids.slice(0, k).filter((id) => grades[id] > 0).length / relevant.length;
  const rank = ids.slice(0, 10).findIndex((id) => grades[id] > 0);
  const dcg = (scores) => scores.slice(0, 10).reduce((s, g, i) => s + (2 ** g - 1) / Math.log2(i + 2), 0);
  return {
    recall1: recall(1),
    recall3: recall(3),
    mrr10: rank < 0 ? 0 : 1 / (rank + 1),
    ndcg10: dcg(ids.map((id) => grades[id] ?? 0)) / dcg(Object.values(grades).sort((a, b) => b - a)),
  };
}
