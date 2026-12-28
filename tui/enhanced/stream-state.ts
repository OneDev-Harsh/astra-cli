export interface ThinkingBlockEntry {
  kind: "reasoning";
  id: string;
  stepIndex: number;
  text: string;
  startedAtMs: number;
  endedAtMs: number | null;
  expanded: boolean;
  timestamp: number;
}

/**
 * Computes live (while `endedAtMs === null`) or finalized thinking duration in milliseconds.
 */
export function getThinkingDurationMs(
  entry: Pick<ThinkingBlockEntry, "startedAtMs" | "endedAtMs">,
  nowMs: number = performance.now(),
): number {
  const end = entry.endedAtMs ?? nowMs;
  return Math.max(0, end - entry.startedAtMs);
}

/**
 * Formats thinking elapsed time as seconds (`0.4s`, `2.7s`, `12.3s`) without any hardcoded 0.2s stub.
 */
export function formatThinkingDurationSec(durationMs: number): string {
  const secs = Math.max(0.1, durationMs / 1000);
  return `${secs.toFixed(1)}s`;
}
