// Mark strict same-state retries separately from consecutive ineffective actions.
// Each step already contains rounded scores returned by the production runner.
export function markFailedRetries(steps) {
  const seen = new Set();
  let repeated = 0;
  let previousFailedOperation;
  for (const step of steps) {
    // A retry requires the same state, normalized effective action, and an earlier unsuccessful attempt.
    const key = JSON.stringify([
      step.state.fontSize,
      Object.entries(step.state.hints).sort(),
      step.tool,
      step.args,
      step.invalid ? step.answer : null,
    ]);
    step.repeat = step.tool !== 'finish' && seen.has(key);
    if (step.repeat) repeated++;
    const failed =
      step.tool !== 'finish' && (step.after >= step.before || step.skipped.length > 0 || step.invalid);
    const operation = JSON.stringify([step.tool, step.args, step.invalid ? step.answer : null]);
    step.consecutiveFailedRetry = failed && previousFailedOperation === operation;
    previousFailedOperation = failed ? operation : undefined;
    if (failed) seen.add(key);
  }
  return repeated;
}
