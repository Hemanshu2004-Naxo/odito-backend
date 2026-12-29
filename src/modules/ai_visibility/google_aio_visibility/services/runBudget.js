/**
 * The money guard of ONE run, shared by its Google and Claude questions. Every paid request RESERVES its worst-case price before it is
 * sent and is settled to what it really cost afterwards, so requests in flight at the same time can never pass the cap together.
 *
 * The same reservation is written to the evidence document (`costHeld`) when the question is claimed: a worker that dies between sending
 * and saving leaves the money counted, and the worker that takes over starts from it. A request whose price the provider never told us
 * (a timeout, a dropped connection) keeps its reservation: it may have been billed.
 */
const round6 = (n) => Math.round(n * 1e6) / 1e6;

export function createRunBudget({ cap, committed = 0 }) {
  let total = committed;
  return {
    /** Synchronous on purpose: check and reserve are one step, so parallel lanes cannot both take the last of the money. */
    tryReserve(amount) {
      if (round6(total + amount) > cap) return false;
      total = round6(total + amount);
      return true;
    },
    settle(reserved, actual) { total = round6(total - reserved + actual); },
    get committed() { return total; },
  };
}

/**
 * What the requests behind one question cost. `attemptLog` has one entry per request sent, `cost` = what the provider reported or null.
 * @returns {{ known: number, unknown: number }} the known total and how many requests have no known price
 */
export function sumAttemptCosts(attemptLog, finalCost = null) {
  const costs = attemptLog?.length ? attemptLog.map((a) => a.cost) : [finalCost];
  const numbers = costs.filter((c) => typeof c === 'number');
  return { known: round6(numbers.reduce((a, b) => a + b, 0)), unknown: costs.length - numbers.length };
}

/** The cost fields of a FAILED question: known only when the provider priced every request behind it. */
export function failedCostFields(error, costUnit) {
  const { known, unknown } = sumAttemptCosts(error?.attemptLog, error?.cost ?? null);
  if (unknown && !known) return { costStatus: 'unknown' };
  return { cost: known, costUnit, costStatus: unknown ? 'unknown' : 'reported' };
}

/** What stays held after a question is saved: requests without a known price, plus any known money the saved `cost` does not carry. */
export function heldAfter({ attemptLog, finalCost, savedCost, reserve }) {
  const { known, unknown } = sumAttemptCosts(attemptLog, finalCost);
  return round6(unknown * reserve + Math.max(0, known - (savedCost ?? 0)));
}

export default { createRunBudget, sumAttemptCosts, failedCostFields, heldAfter };
