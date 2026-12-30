/**
 * The key every Cadence wrapper carries so the runtime can unwrap it back to
 * the real Playwright object. A symbol keeps it invisible to application code
 * and to Playwright's own checks.
 */
export const RAW = Symbol.for("@infrasynth-org/cadence.raw");

export function rawOf<T = unknown>(value: unknown): T | undefined {
  if (value && (typeof value === "object" || typeof value === "function") && RAW in value) {
    return (value as Record<symbol, T>)[RAW];
  }
  return undefined;
}

export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
