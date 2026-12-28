import type { LanguageModelMiddleware } from "ai";

export type ReasoningSplitterEvent =
  | { type: "reasoning-delta"; text: string }
  | { type: "text-delta"; text: string }
  | { type: "reclassify-prefix-as-reasoning"; text: string };

export interface TrappedResponseRecovery {
  reasoning: string;
  recoveredText: string;
  promotedAll: boolean;
}

const THINK_TAGS = [
  { open: "<think>", close: "</think>" },
  { open: "<thought>", close: "</thought>" },
] as const;

const ALL_KNOWN_TAGS = ["<think>", "</think>", "<thought>", "</thought>"];
const MAX_TAG_LEN = Math.max(...ALL_KNOWN_TAGS.map((t) => t.length));

/**
 * Returns the length of a trailing partial match against any known tag (case-insensitive)
 * so chunk boundaries never leak `<th` or `</thin` into output.
 */
function findPartialTagSuffixLen(buf: string): number {
  const lower = buf.toLowerCase();
  const searchStart = Math.max(0, lower.length - (MAX_TAG_LEN - 1));
  for (let idx = searchStart; idx < lower.length; idx++) {
    if (lower[idx] !== "<") continue;
    const tail = lower.slice(idx);
    if (ALL_KNOWN_TAGS.some((tag) => tag.startsWith(tail))) {
      return lower.length - idx;
    }
  }
  return 0;
}

function findNextTagMatch(
  buf: string,
  candidates: readonly { tag: string; kind: "open" | "close"; pairIndex: number }[],
): { index: number; tag: string; kind: "open" | "close"; pairIndex: number } | null {
  const lower = buf.toLowerCase();
  let best: { index: number; tag: string; kind: "open" | "close"; pairIndex: number } | null = null;
  for (const c of candidates) {
    const idx = lower.indexOf(c.tag);
    if (idx !== -1 && (best === null || idx < best.index)) {
      best = { index: idx, ...c };
    }
  }
  return best;
}

/**
 * Recover visible assistant prose when a model traps its final response inside
 * unclosed `<think>`/`<thought>` tags or reasoning-only channels (`emittedTextChars === 0`).
 */
export function recoverTrappedResponse(capturedReasoning: string): TrappedResponseRecovery {
  const raw = capturedReasoning.trim();
  if (!raw) {
    return { reasoning: "", recoveredText: "", promotedAll: false };
  }

  // 1. Explicit stray closing tag anywhere inside captured reasoning
  const closeMatch = /<\/(?:think|thought)>/gi;
  let lastCloseEnd = -1;
  let lastCloseStart = -1;
  let m: RegExpExecArray | null;
  while ((m = closeMatch.exec(raw)) !== null) {
    lastCloseStart = m.index;
    lastCloseEnd = m.index + m[0].length;
  }
  if (lastCloseStart !== -1) {
    const before = raw.slice(0, lastCloseStart).trim();
    const after = raw.slice(lastCloseEnd).trim();
    if (after.length > 0) {
      return { reasoning: before, recoveredText: after, promotedAll: false };
    }
  }

  // 2. Explicit answer / final-response delimiter near the end of thought trace
  const delimiterRe = /\n(?:---|===|\*\*\*|Final\s+(?:response|answer|output)\s*:|Answer\s*:|Reply\s*:|Response\s*:|#{1,3}\s+)/gi;
  let splitIdx = -1;
  while ((m = delimiterRe.exec(raw)) !== null) {
    splitIdx = m.index;
  }
  if (splitIdx !== -1) {
    const before = raw.slice(0, splitIdx).trim();
    const after = raw
      .slice(splitIdx)
      .replace(/^\n(?:---|===|\*\*\*|Final\s+(?:response|answer|output)\s*:|Answer\s*:|Reply\s*:|Response\s*:)\s*/i, "")
      .trim();
    if (before.length >= 5 && after.length >= 10) {
      return { reasoning: before, recoveredText: after, promotedAll: false };
    }
  }

  // 3. Otherwise promote the full captured content so the user never receives a blank reply
  return {
    reasoning: "",
    recoveredText: raw,
    promotedAll: true,
  };
}

/**
 * Chunk-boundary-safe streaming state machine for separating reasoning vs visible assistant text.
 * Supports `<think>...</think>`, `<thought>...</thought>`, separate native `reasoning-delta`,
 * Qwen template orphan `</think>`, and strict tool-step isolation.
 */
export interface IncrementalSplitterOptions {
  detectOrphanClosing?: boolean;
}

export class IncrementalReasoningSplitter {
  private readonly detectOrphanClosing: boolean;
  private inThinking = false;
  private activePairIndex = 0;
  private buffer = "";
  private untaggedPrefixText = "";
  private canReclassifyOrphanPrefix: boolean;
  private emittedVisibleCharsInStep = 0;
  private emittedReasoningInStep = "";
  private sawExplicitOpen = false;
  private sawNativeReasoning = false;
  private sawToolCallInTurn = false;

  constructor(options?: IncrementalSplitterOptions) {
    this.detectOrphanClosing = options?.detectOrphanClosing ?? true;
    this.canReclassifyOrphanPrefix = this.detectOrphanClosing;
  }

  get hasEmittedVisibleText(): boolean {
    return this.emittedVisibleCharsInStep > 0;
  }

  get hasSawToolCall(): boolean {
    return this.sawToolCallInTurn;
  }

  get capturedReasoning(): string {
    return this.emittedReasoningInStep;
  }

  get hasUnclosedThinking(): boolean {
    return this.inThinking && this.sawExplicitOpen;
  }

  pushNativeReasoning(delta: string): ReasoningSplitterEvent[] {
    if (!delta) return [];
    this.sawNativeReasoning = true;
    this.canReclassifyOrphanPrefix = false;
    this.emittedReasoningInStep += delta;
    return [{ type: "reasoning-delta", text: delta }];
  }

  pushText(delta: string): ReasoningSplitterEvent[] {
    if (!delta) return [];
    this.buffer += delta;
    return this.drainBuffer(false);
  }

  /**
   * Close active thinking/text buffers cleanly at tool-call boundaries so `inThinking = true`
   * can never leak into subsequent post-tool assistant steps.
   */
  onToolBoundary(): ReasoningSplitterEvent[] {
    const events = this.drainBuffer(true);
    this.sawToolCallInTurn = true;
    this.inThinking = false;
    this.canReclassifyOrphanPrefix = false;
    this.untaggedPrefixText = "";
    this.sawExplicitOpen = false;
    return events;
  }

  /**
   * Flushes any trailing buffered characters at the end of a step/stream.
   */
  flush(): ReasoningSplitterEvent[] {
    return this.drainBuffer(true);
  }

  resetTurn(): void {
    this.inThinking = false;
    this.activePairIndex = 0;
    this.buffer = "";
    this.untaggedPrefixText = "";
    this.canReclassifyOrphanPrefix = this.detectOrphanClosing;
    this.emittedVisibleCharsInStep = 0;
    this.emittedReasoningInStep = "";
    this.sawExplicitOpen = false;
    this.sawNativeReasoning = false;
    this.sawToolCallInTurn = false;
  }

  private emitReasoning(events: ReasoningSplitterEvent[], text: string): void {
    if (!text) return;
    this.emittedReasoningInStep += text;
    events.push({ type: "reasoning-delta", text });
  }

  private emitText(events: ReasoningSplitterEvent[], text: string): void {
    if (!text) return;
    this.emittedVisibleCharsInStep += text.length;
    if (this.canReclassifyOrphanPrefix) {
      this.untaggedPrefixText += text;
      if (this.untaggedPrefixText.length > 24_000) {
        this.canReclassifyOrphanPrefix = false;
        this.untaggedPrefixText = "";
      }
    }
    events.push({ type: "text-delta", text });
  }

  private drainBuffer(isEof: boolean): ReasoningSplitterEvent[] {
    const events: ReasoningSplitterEvent[] = [];

    while (this.buffer.length > 0) {
      if (this.inThinking) {
        const expectedClose = THINK_TAGS[this.activePairIndex]!.close;
        const closeMatch = findNextTagMatch(this.buffer, [
          { tag: expectedClose, kind: "close", pairIndex: this.activePairIndex },
        ]);

        if (closeMatch) {
          const pre = this.buffer.slice(0, closeMatch.index);
          this.emitReasoning(events, pre);
          this.buffer = this.buffer.slice(closeMatch.index + closeMatch.tag.length);
          this.inThinking = false;
          this.canReclassifyOrphanPrefix = false;
          this.untaggedPrefixText = "";
          continue;
        }

        const holdLen = isEof ? 0 : findPartialTagSuffixLen(this.buffer);
        const safeLen = this.buffer.length - holdLen;
        if (safeLen > 0) {
          this.emitReasoning(events, this.buffer.slice(0, safeLen));
          this.buffer = this.buffer.slice(safeLen);
        }
        break;
      }

      // Currently outside <think>
      const candidates = [
        { tag: "<think>", kind: "open" as const, pairIndex: 0 },
        { tag: "<thought>", kind: "open" as const, pairIndex: 1 },
        // Watch for orphan </think> / </thought> (prompt template injected opening tag)
        ...(this.canReclassifyOrphanPrefix && !this.sawNativeReasoning
          ? [
              { tag: "</think>", kind: "close" as const, pairIndex: 0 },
              { tag: "</thought>", kind: "close" as const, pairIndex: 1 },
            ]
          : []),
      ];

      const tagMatch = findNextTagMatch(this.buffer, candidates);
      if (tagMatch) {
        const pre = this.buffer.slice(0, tagMatch.index);
        if (tagMatch.kind === "open") {
          this.emitText(events, pre);
          this.buffer = this.buffer.slice(tagMatch.index + tagMatch.tag.length);
          this.inThinking = true;
          this.sawExplicitOpen = true;
          this.activePairIndex = tagMatch.pairIndex;
          this.canReclassifyOrphanPrefix = false;
          this.untaggedPrefixText = "";
        } else {
          // Orphan closing tag encountered: retroactively reclassify pre-tag text as reasoning
          const reclassified = `${this.untaggedPrefixText}${pre}`;
          if (reclassified.length > 0) {
            this.emittedVisibleCharsInStep = Math.max(
              0,
              this.emittedVisibleCharsInStep - this.untaggedPrefixText.length,
            );
            this.emittedReasoningInStep += reclassified;
            events.push({ type: "reclassify-prefix-as-reasoning", text: reclassified });
          }
          this.buffer = this.buffer.slice(tagMatch.index + tagMatch.tag.length);
          this.canReclassifyOrphanPrefix = false;
          this.untaggedPrefixText = "";
          this.inThinking = false;
        }
        continue;
      }

      const holdLen = isEof ? 0 : findPartialTagSuffixLen(this.buffer);
      const safeLen = this.buffer.length - holdLen;
      if (safeLen > 0) {
        this.emitText(events, this.buffer.slice(0, safeLen));
        this.buffer = this.buffer.slice(safeLen);
      }
      break;
    }

    return events;
  }
}

export function foldSplitterEvents(events: readonly ReasoningSplitterEvent[]): {
  reasoning: string;
  text: string;
} {
  let reasoning = "";
  let text = "";
  for (const ev of events) {
    if (ev.type === "reasoning-delta") {
      reasoning += ev.text;
    } else if (ev.type === "text-delta") {
      text += ev.text;
    } else if (ev.type === "reclassify-prefix-as-reasoning") {
      reasoning += ev.text;
      text = "";
    }
  }
  return { reasoning, text };
}
function splitCompleteGenerateText(rawText: string): {
  reasoning: string;
  text: string;
  recovered: boolean;
} {
  const splitter = new IncrementalReasoningSplitter();
  const events = [...splitter.pushText(rawText), ...splitter.flush()];
  let reasoning = "";
  let text = "";

  for (const ev of events) {
    if (ev.type === "reasoning-delta") {
      reasoning += ev.text;
    } else if (ev.type === "text-delta") {
      text += ev.text;
    } else if (ev.type === "reclassify-prefix-as-reasoning") {
      text = "";
      reasoning = ev.text;
    }
  }

  if (!text.trim() && reasoning.trim()) {
    const rec = recoverTrappedResponse(reasoning);
    if (rec.recoveredText) {
      return {
        reasoning: rec.reasoning,
        text: rec.recoveredText,
        recovered: true,
      };
    }
  }

  return { reasoning: reasoning.trim(), text, recovered: false };
}

/**
 * Bulletproof Vercel AI SDK v6 middleware for local and OpenAI-compatible models:
 * - Chunk-safe `<think>` / `<thought>` extraction without enabling fragile `startWithReasoning: true`
 * - Separate `reasoning-delta` vs `text-delta` handling (zero dual-channel collision)
 * - Clean `flush()` + tool-call step boundary isolation
 * - Zero-blank-response fail-safe when unclosed thinking swallows the only answer
 */
export function createRobustReasoningMiddleware(): LanguageModelMiddleware {
  return {
    specificationVersion: "v3",

    wrapGenerate: async ({ doGenerate }) => {
      const result = await doGenerate();
      const transformed: typeof result.content = [];
      let hasToolCall = false;
      let hasVisibleText = false;
      const reasoningParts: string[] = [];

      for (const part of result.content) {
        if (part.type === "tool-call") {
          hasToolCall = true;
          transformed.push(part);
          continue;
        }
        if (part.type === "reasoning") {
          reasoningParts.push(part.text);
          transformed.push(part);
          continue;
        }
        if (part.type !== "text") {
          transformed.push(part);
          continue;
        }

        const { reasoning, text } = splitCompleteGenerateText(part.text);
        if (reasoning) {
          reasoningParts.push(reasoning);
          transformed.push({ type: "reasoning", text: reasoning });
        }
        if (text) {
          hasVisibleText = true;
          transformed.push({ type: "text", text });
        }
      }

      if (!hasVisibleText && !hasToolCall && reasoningParts.length > 0) {
        const joined = reasoningParts.join("\n").trim();
        const rec = recoverTrappedResponse(joined);
        if (rec.recoveredText) {
          transformed.push({ type: "text", text: rec.recoveredText });
        }
      }

      return { ...result, content: transformed };
    },

    wrapStream: async ({ doStream }) => {
      const { stream, ...rest } = await doStream();
      const splitter = new IncrementalReasoningSplitter({ detectOrphanClosing: false });
      let activeReasoningId: string | null = null;
      let activeTextId: string | null = null;
      let reasoningCounter = 0;
      let textCounter = 0;
      let pendingTextChunkId = "text-0";

      const ensureTextStarted = (controller: TransformStreamDefaultController<any>) => {
        if (activeReasoningId) {
          controller.enqueue({ type: "reasoning-end", id: activeReasoningId });
          activeReasoningId = null;
        }
        if (!activeTextId) {
          activeTextId = pendingTextChunkId || `text-${textCounter++}`;
          controller.enqueue({ type: "text-start", id: activeTextId });
        }
      };

      const ensureReasoningStarted = (controller: TransformStreamDefaultController<any>) => {
        if (activeTextId) {
          controller.enqueue({ type: "text-end", id: activeTextId });
          activeTextId = null;
        }
        if (!activeReasoningId) {
          activeReasoningId = `reasoning-${reasoningCounter++}`;
          controller.enqueue({ type: "reasoning-start", id: activeReasoningId });
        }
      };

      const closeOpenBlocks = (controller: TransformStreamDefaultController<any>) => {
        if (activeReasoningId) {
          controller.enqueue({ type: "reasoning-end", id: activeReasoningId });
          activeReasoningId = null;
        }
        if (activeTextId) {
          controller.enqueue({ type: "text-end", id: activeTextId });
          activeTextId = null;
        }
      };

      const emitEvents = (
        events: ReasoningSplitterEvent[],
        controller: TransformStreamDefaultController<any>,
      ) => {
        for (const ev of events) {
          if (ev.type === "reasoning-delta") {
            ensureReasoningStarted(controller);
            controller.enqueue({ type: "reasoning-delta", id: activeReasoningId!, delta: ev.text });
          } else if (ev.type === "text-delta") {
            ensureTextStarted(controller);
            controller.enqueue({ type: "text-delta", id: activeTextId!, delta: ev.text });
          }
          // Note: orphan closing tags that occurred after partial untagged text had already
          // crossed the transform boundary are additionally normalized by `streamAgentResponse()`.
        }
      };

      return {
        ...rest,
        stream: stream.pipeThrough(
          new TransformStream({
            transform: (chunk, controller) => {
              if (chunk.type === "text-start") {
                pendingTextChunkId = chunk.id || pendingTextChunkId;
                return;
              }
              if (chunk.type === "text-end") {
                emitEvents(splitter.flush(), controller);
                if (activeTextId) {
                  controller.enqueue({ type: "text-end", id: activeTextId });
                  activeTextId = null;
                }
                return;
              }
              if (chunk.type === "reasoning-start") {
                return;
              }
              if (chunk.type === "reasoning-end") {
                if (activeReasoningId) {
                  controller.enqueue({ type: "reasoning-end", id: activeReasoningId });
                  activeReasoningId = null;
                }
                return;
              }
              if (chunk.type === "reasoning-delta") {
                emitEvents(splitter.pushNativeReasoning(chunk.delta ?? ""), controller);
                return;
              }
              if (chunk.type === "text-delta") {
                emitEvents(splitter.pushText(chunk.delta ?? ""), controller);
                return;
              }
              if (chunk.type === "tool-call" || chunk.type === "tool-input-start") {
                emitEvents(splitter.onToolBoundary(), controller);
                closeOpenBlocks(controller);
                controller.enqueue(chunk);
                return;
              }
              if (chunk.type === "finish") {
                emitEvents(splitter.flush(), controller);
                const finishReason =
                  typeof chunk.finishReason === "string"
                    ? chunk.finishReason
                    : chunk.finishReason?.unified;
                if (
                  finishReason !== "tool-calls" &&
                  !splitter.hasSawToolCall &&
                  !splitter.hasEmittedVisibleText &&
                  splitter.capturedReasoning.trim().length > 0
                ) {
                  const rec = recoverTrappedResponse(splitter.capturedReasoning);
                  if (rec.recoveredText) {
                    ensureTextStarted(controller);
                    controller.enqueue({
                      type: "text-delta",
                      id: activeTextId!,
                      delta: rec.recoveredText,
                    });
                  }
                }
                closeOpenBlocks(controller);
                controller.enqueue(chunk);
                return;
              }
              controller.enqueue(chunk);
            },
            flush: (controller) => {
              emitEvents(splitter.flush(), controller);
              closeOpenBlocks(controller);
            },
          }),
        ),
      };
    },
  };
}
