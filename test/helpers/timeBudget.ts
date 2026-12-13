/**
 * Wall-clock budget for "stays linear" tests. Instrumented runs (Stryker
 * sets `AACT_TIME_BUDGET_SCALE` in vitest.mutation.config.ts) are several
 * times slower, so the budget scales; a quadratic blow-up still misses it.
 */
export const timeBudget = (ms: number): number =>
  ms * Number(process.env.AACT_TIME_BUDGET_SCALE ?? 1);
