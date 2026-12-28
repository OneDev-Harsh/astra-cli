import { describe, expect, test } from "bun:test";
import { streamText, generateText, wrapLanguageModel, type LanguageModel } from "ai";
import {
  IncrementalReasoningSplitter,
  createRobustReasoningMiddleware,
  foldSplitterEvents,
  recoverTrappedResponse,
} from "./reasoning-parser.ts";
import { streamAgentResponse } from "../../modes/stream-helpers.ts";

type V3Model = Extract<LanguageModel, { specificationVersion: "v3" }>;

function makeMockStreamModel(chunks: Array<Record<string, any>>): V3Model {
  return {
    specificationVersion: "v3",
    provider: "mock",
    modelId: "mock-qwen",
    supportedUrls: {},
    doGenerate: async () => ({
      content: [{ type: "text", text: "ok" }],
      finishReason: { unified: "stop", raw: "stop" },
      usage: { inputTokens: { total: 5, noCache: 5, cacheRead: 0, cacheWrite: 0 }, outputTokens: { total: 2, text: 2, reasoning: 0 } },
      warnings: [],
    }),
    doStream: async () => ({
      stream: new ReadableStream({
        start(controller) {
          for (const c of chunks) controller.enqueue(c);
          controller.close();
        },
      }),
    }),
  } as unknown as V3Model;
}

describe("ai/providers/reasoning-parser dual-channel & trapped-response guards", () => {
  test("IncrementalReasoningSplitter handles plain text, split <think>/<thought> tags, orphan </think>, and tool boundaries", () => {
    // 1. Plain response without tags -> 100% visible text
    const sPlain = new IncrementalReasoningSplitter();
    const evPlain = [...sPlain.pushText("Here is the bright HTML file."), ...sPlain.flush()];
    expect(evPlain).toEqual([{ type: "text-delta", text: "Here is the bright HTML file." }]);

    // 2. Chunk-split <think> and <thought>
    const sSplit = new IncrementalReasoningSplitter();
    const allEv = [
      ...sSplit.pushText("<th"),
      ...sSplit.pushText("ink>plan step 1</thi"),
      ...sSplit.pushText("nk>Final reply"),
      ...sSplit.flush(),
    ];
    const reasoning = allEv.filter((e) => e.type === "reasoning-delta").map((e) => e.text).join("");
    const visible = allEv.filter((e) => e.type === "text-delta").map((e) => e.text).join("");
    expect(reasoning).toBe("plan step 1");
    expect(visible).toBe("Final reply");

    // 3. Orphan </think> (Qwen prompt prefill) retroactively reclassifies prefix
    const sOrphan = new IncrementalReasoningSplitter();
    const orphanEv = [
      ...sOrphan.pushText("Let me inspect CSS colors first.</th"),
      ...sOrphan.pushText("ink>\nUpdated bright palette cleanly."),
      ...sOrphan.flush(),
    ];
    expect(orphanEv.some((e) => e.type === "reclassify-prefix-as-reasoning")).toBe(true);
    const reclassified = orphanEv.find((e) => e.type === "reclassify-prefix-as-reasoning");
    expect(reclassified?.text).toBe("Let me inspect CSS colors first.");
    const folded = foldSplitterEvents(orphanEv);
    expect(folded.reasoning).toBe("Let me inspect CSS colors first.");
    expect(folded.text.trim()).toBe("Updated bright palette cleanly.");

    // 4. Multi-step tool boundary prevents inThinking leakage
    const sStep = new IncrementalReasoningSplitter();
    sStep.pushText("<think>Checking tool");
    expect(sStep.hasUnclosedThinking).toBe(true);
    sStep.onToolBoundary();
    expect(sStep.hasUnclosedThinking).toBe(false);
    const postTool = [...sStep.pushText("Changed theme to coral and gold."), ...sStep.flush()];
    expect(postTool).toEqual([{ type: "text-delta", text: "Changed theme to coral and gold." }]);
  });

  test("createRobustReasoningMiddleware separates native channels cleanly and rescues unclosed <think> responses", async () => {
    // 1. Separate native reasoning-delta + text-delta never collides or traps normal text
    const nativeModel = wrapLanguageModel({
      model: makeMockStreamModel([
        { type: "reasoning-start", id: "r1" },
        { type: "reasoning-delta", id: "r1", delta: "internal thought" },
        { type: "reasoning-end", id: "r1" },
        { type: "text-start", id: "t1" },
        { type: "text-delta", id: "t1", delta: "Visible answer!" },
        { type: "text-end", id: "t1" },
        {
          type: "finish",
          finishReason: { unified: "stop", raw: "stop" },
          usage: { inputTokens: { total: 4, noCache: 4, cacheRead: 0, cacheWrite: 0 }, outputTokens: { total: 5, text: 3, reasoning: 2 } },
        },
      ]),
      middleware: createRobustReasoningMiddleware(),
    });
    const res1 = streamText({ model: nativeModel, prompt: "hi" });
    expect(await res1.text).toBe("Visible answer!");
    expect(await res1.reasoningText).toBe("internal thought");

    // 2. Unclosed <think> with zero text-delta promotes final response cleanly
    const trappedModel = wrapLanguageModel({
      model: makeMockStreamModel([
        { type: "text-start", id: "t1" },
        { type: "text-delta", id: "t1", delta: "<think>Created bright.html with neon gradients." },
        { type: "text-end", id: "t1" },
        {
          type: "finish",
          finishReason: { unified: "stop", raw: "stop" },
          usage: { inputTokens: { total: 4, noCache: 4, cacheRead: 0, cacheWrite: 0 }, outputTokens: { total: 8, text: 8, reasoning: 0 } },
        },
      ]),
      middleware: createRobustReasoningMiddleware(),
    });
    const res2 = streamText({ model: trappedModel, prompt: "hi" });
    expect(await res2.text).toBe("Created bright.html with neon gradients.");
  });

  test("streamAgentResponse rescues post-tool trapped thinking and reclassifies orphan </think> into UiAdapter", async () => {
    let promoted = "";
    const streamed: string[] = [];
    const reclassified: string[] = [];

    const mockAgentOrphan = {
      stream: async () => ({
        fullStream: (async function* () {
          yield { type: "text-delta", text: "Evaluating options</think>Done updating styles." };
          yield { type: "finish-step", finishReason: "stop" };
          yield { type: "finish", finishReason: "stop" };
        })(),
      }),
    };

    const resultOrphan = await streamAgentResponse(
      mockAgentOrphan,
      "update",
      {
        updateMessage: () => {},
        updateMetric: () => {},
        incrementOutputChunk: () => {},
        writeStreamChunk: (c) => streamed.push(c),
        writeReasoningChunk: () => {},
        updateTokens: () => {},
        logStep: () => {},
      },
      {
        showReasoning: true,
        onStepFinish: () => {},
        ui: {
          mode: "enhanced",
          mount: async () => {},
          unmount: async () => {},
          isMounted: () => true,
          getCarryover: () => ({ mode: "agent", usage: { inputTokens: 0, outputTokens: 0 }, transcript: [] }),
          suspendForExternalPrompt: async (fn) => fn(),
          setMode: () => {},
          setSessionId: () => {},
          setModelInfo: () => {},
          onUserMessage: () => {},
          onReasoningDelta: () => {},
          onTextDelta: () => {},
          onReplaceAssistantWithReasoning: (p) => reclassified.push(p),
          onPromoteReasoningFallback: (t) => {
            promoted = t;
          },
          onAssistantDone: () => {},
          onToolStart: () => {},
          onToolEnd: () => {},
          onUsageUpdate: () => {},
          onNotice: () => {},
          onGoalsUpdated: () => {},
          runSpinnerTask: async (_, w) =>
            w({
              updateMessage: () => {},
              updateMetric: () => {},
              incrementOutputChunk: () => {},
              writeStreamChunk: () => {},
              writeReasoningChunk: () => {},
              updateTokens: () => {},
              logStep: () => {},
            }),
          requestShellApproval: async () => "deny",
          requestDiffApproval: async () => false,
        },
      },
    );

    expect(reclassified).toEqual(["Evaluating options"]);
    expect(resultOrphan).toBe("Done updating styles.");
    expect(streamed.join("")).toContain("Done updating styles.");

    // Also test post-tool unclosed thinking recovery
    const mockAgentPostTool = {
      stream: async () => ({
        fullStream: (async function* () {
          yield { type: "tool-call", toolCallId: "c1", toolName: "create_file" };
          yield { type: "tool-result", toolCallId: "c1", toolName: "create_file" };
          yield { type: "finish-step", finishReason: "tool-calls" };
          yield { type: "reasoning-delta", text: "Need to tell user.\n---\nSuccessfully created index.html!" };
          yield { type: "finish-step", finishReason: "stop" };
          yield { type: "finish", finishReason: "stop" };
        })(),
      }),
    };

    const resultPostTool = await streamAgentResponse(
      mockAgentPostTool,
      "create html",
      {
        updateMessage: () => {},
        updateMetric: () => {},
        incrementOutputChunk: () => {},
        writeStreamChunk: () => {},
        writeReasoningChunk: () => {},
        updateTokens: () => {},
        logStep: () => {},
      },
      {
        showReasoning: true,
        onStepFinish: () => {},
        ui: {
          mode: "enhanced",
          mount: async () => {},
          unmount: async () => {},
          isMounted: () => true,
          getCarryover: () => ({ mode: "agent", usage: { inputTokens: 0, outputTokens: 0 }, transcript: [] }),
          suspendForExternalPrompt: async (fn) => fn(),
          setMode: () => {},
          setSessionId: () => {},
          setModelInfo: () => {},
          onUserMessage: () => {},
          onReasoningDelta: () => {},
          onTextDelta: () => {},
          onPromoteReasoningFallback: (t) => {
            promoted = t;
          },
          onAssistantDone: () => {},
          onToolStart: () => {},
          onToolEnd: () => {},
          onUsageUpdate: () => {},
          onNotice: () => {},
          onGoalsUpdated: () => {},
          runSpinnerTask: async (_, w) => w({
            updateMessage: () => {},
            updateMetric: () => {},
            incrementOutputChunk: () => {},
            writeStreamChunk: () => {},
            writeReasoningChunk: () => {},
            updateTokens: () => {},
            logStep: () => {},
          }),
          requestShellApproval: async () => "deny",
          requestDiffApproval: async () => false,
        },
      },
    );

    expect(promoted).toBe("Successfully created index.html!");
    expect(resultPostTool).toBe("Successfully created index.html!");

    // Direct wrapGenerate check
    const genModel = wrapLanguageModel({
      model: makeMockStreamModel([]),
      middleware: createRobustReasoningMiddleware(),
    });
    const genRes = await generateText({ model: genModel, prompt: "hi" });
    expect(genRes.text).toBe("ok");
    const recCheck = recoverTrappedResponse("Planning steps...\nFinal Answer: All updated.");
    expect(recCheck.recoveredText).toBe("All updated.");
  });
});
