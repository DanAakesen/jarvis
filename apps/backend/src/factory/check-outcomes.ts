/** A completed check can have a result without having passed. */
export function checkOutcome(run: { status?: unknown; conclusion?: unknown } | null) {
  if (run?.status !== 'completed') {
    return typeof run?.status === 'string' && ['queued', 'in_progress', 'waiting', 'pending', 'requested'].includes(run.status)
      && run.conclusion == null ? 'pending' : 'unknown';
  }
  switch (run.conclusion) {
    case 'success': return 'passed';
    case 'skipped': return 'skipped';
    case 'neutral': return 'neutral';
    case 'failure': case 'timed_out': case 'startup_failure': case 'action_required':
    case 'cancelled': case 'stale': return 'failed';
    default: return 'unknown';
  }
}

export function summarizeChecks<T extends { status?: unknown; conclusion?: unknown }>(checks: readonly T[]) {
  const counts = { passed: 0, skipped: 0, neutral: 0, pending: 0, unknown: 0 };
  const failures: T[] = [];
  for (const check of checks) {
    const outcome = checkOutcome(check);
    if (outcome === 'failed') failures.push(check);
    else counts[outcome]++;
  }
  return {
    total: checks.length, completed: checks.filter(check => check.status === 'completed').length,
    ...counts, failing: failures.length, failures,
    cancelled: failures.filter(check => check.conclusion === 'cancelled').length,
    stale: failures.filter(check => check.conclusion === 'stale').length,
  };
}
