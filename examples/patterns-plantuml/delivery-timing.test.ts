import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// ADR-012. A deterministic example of the acceptance criterion, not a
// measurement of a deployed storefront. The 500 ms budget is illustrative.
const budgetMs = 500;
const carrierDelayMs = 30_000;

type ShowEstimate = (reply: Promise<string>) => Promise<string>;

async function observePage(show: ShowEstimate, delayMs?: number) {
  let replied = false;
  const reply = new Promise<string>((resolve) => {
    if (delayMs === undefined) return; // Carrier outage.
    setTimeout(() => {
      replied = true;
      resolve("Friday");
    }, delayMs);
  });
  let visibleBeforeReply: string | undefined;
  void show(reply).then((estimate) => {
    if (!replied) visibleBeforeReply = estimate;
  });
  await vi.advanceTimersByTimeAsync(budgetMs);
  return visibleBeforeReply;
}

describe("ADR-012: time until the customer sees an estimate", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it.each([undefined, carrierDelayMs])(
    "can show a local estimate with carrier delay %s",
    async (delay) => {
      const local = () => Promise.resolve("Thursday");
      expect(await observePage(local, delay)).toBe("Thursday");
    },
  );

  it("detects waiting for a reply even if the request was delivered immediately", async () => {
    const waitForReply: ShowEstimate = (reply) => reply;
    expect(await observePage(waitForReply, carrierDelayMs)).toBeUndefined();
    // Even a quick reply masks the dependency if we only measure latency.
    expect(await observePage(waitForReply, 50)).toBeUndefined();
  });

  it("rejects a local result that misses the page budget", async () => {
    const slow = () =>
      new Promise<string>((resolve) => {
        setTimeout(() => resolve("Thursday"), budgetMs + 1);
      });
    expect(await observePage(slow, carrierDelayMs)).toBeUndefined();
  });
});
