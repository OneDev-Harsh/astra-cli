import { asSchema, type ToolCallRepairFunction, type ToolSet } from "ai";
import chalk from "chalk";
import {
  LocalProviderError,
  IncrementalReasoningSplitter,
  findLocalProviderError,
  isLocalProvider,
  recoverTrappedResponse,
  type ResolvedProviderConfig,
} from "../ai/index.ts";
import type { DocumentFormat } from "../core/documents/types.ts";
import type { ChatTurnMessage } from "../session/conversation-memory.ts";
import type { SpinnerContext } from "../tui/spinner.ts";
import type { UiAdapter } from "../tui/ui-adapter.ts";

export type { DocumentFormat };

const CORE_CODING_TOOL_NAMES = new Set([
  "read_file",
  "create_file",
  "replace_in_file",
  "modify_file",
  "delete_file",
  "list_files",
  "search_files",
  "grep",
  "run_command",
  "git_status",
  "list_skills",
  "read_skill",
  "search_workspace",
  "recall_memory",
  "save_memory",
  "manage_goals",
  "web_search",
  "fetch_url",
]);

const CORE_UI_TOOL_NAMES = new Set([
  "query_global_design_system",
  "fetch_premium_ui_component",
]);

const CORE_BROWSER_TOOL_NAMES = new Set([
  "browser_navigate",
  "browser_snapshot",
  "browser_get_text",
  "browser_click",
  "browser_type",
  "browser_press_key",
  "browser_scroll",
  "browser_wait_for_element",
  "browser_take_screenshot",
  "browser_close",
]);

export const DOCUMENT_TOOL_NAMES = new Set([
  "inspect_document",
  "read_document",
  "create_word_doc",
  "edit_word_doc",
  "create_excel_workbook",
  "edit_excel_workbook",
  "create_presentation",
  "edit_presentation",
  "create_pdf_doc",
  "edit_pdf_doc",
]);

export const DOCUMENT_TOOLS_BY_FORMAT: Record<DocumentFormat, readonly [string, string]> = {
  docx: ["create_word_doc", "edit_word_doc"],
  xlsx: ["create_excel_workbook", "edit_excel_workbook"],
  pptx: ["create_presentation", "edit_presentation"],
  pdf: ["create_pdf_doc", "edit_pdf_doc"],
};

const FORMAT_LABELS: Record<DocumentFormat, string> = {
  docx: "Word (.docx)",
  xlsx: "Excel (.xlsx)",
  pptx: "PowerPoint (.pptx)",
  pdf: "PDF (.pdf)",
};

export { CORE_BROWSER_TOOL_NAMES };

export const BROWSER_AUTOMATION_INSTRUCTION =
  "BROWSER AUTOMATION ENABLED: You have live Playwright browser tools " +
  "('browser_navigate', 'browser_snapshot', 'browser_click', 'browser_type', " +
  "'browser_press_key', 'browser_get_text', etc.). When the user asks to open a site, " +
  "automate browser actions, inspect rendered pages, fill forms, or play media in a browser, " +
  "call these tools directly (start with 'browser_navigate', then 'browser_snapshot') " +
  "instead of saying you lack browser capabilities.";

/**
 * Detect whether a prompt requests browser automation or interactive web page actions
 * (without matching source filenames like `browser-tools.ts`).
 */
export function isBrowserAutomationRequest(goal: string): boolean {
  const clean = goal.trim();
  if (!clean) return false;

  if (
    /(?<![./_-])\b(?:playwright|chromium|puppeteer)\b(?![./_-])|(?<![./_-])\bbrowser(?:\s+(?:automation|tools?|control|tab|session|window))?\b(?![./_-])/i.test(
      clean,
    )
  ) {
    return true;
  }

  if (
    /\b(?:take\s+(?:a\s+)?screenshot|screenshot\s+(?:of|the)|fill\s+(?:the\s+|out\s+)?form|submit\s+(?:the\s+)?form|click\s+(?:the\s+|on\s+)?(?:button|link|element)|type\s+into|press\s+key|scroll\s+(?:down|up)|switch\s+tab|open\s+(?:a\s+)?new\s+tab|web\s*page)\b/i.test(
      clean,
    )
  ) {
    return true;
  }

  if (
    /\b(?:open|visit|navigate(?:\s+to)?|go\s+to|browse|launch|inspect|automate)\s+(?:https?:\/\/|www\.|localhost(?::\d+)?|127\.0\.0\.1(?::\d+)?|[a-z0-9-]+\.(?:com|org|net|io|dev|ai|app|co|in|uk)\b|youtube|google|github|reddit|wikipedia|website|site)\b/i.test(
      clean,
    )
  ) {
    return true;
  }

  if (/\bplay\s+(?:a\s+|me\s+|some\s+)?(?:song|music|video|track|podcast|playlist|youtube)\b|\bon\s+youtube\b/i.test(clean)) {
    return true;
  }

  return false;
}

/**
 * Detect specific document formats requested in a user prompt without false-triggering
 * on source code filenames like `docx-engine.ts`, `pdf-engine.ts`, or `document-tools.ts`.
 */
export function detectRequestedDocumentFormats(prompt: string): Set<DocumentFormat> {
  const clean = prompt.trim();
  const formats = new Set<DocumentFormat>();
  if (!clean) return formats;

  if (
    /(?:^|[\s"'`(\[/\\])[a-zA-Z0-9_.\-]+\.docx(?=$|[\s"'`),:;?!\]]|\.(?:$|\s))/i.test(clean) ||
    /(?<![./_-])\b(?:docx|word\s+(?:doc|document|report|file)s?)\b(?![./_-])/i.test(clean)
  ) {
    formats.add("docx");
  }

  if (
    /(?:^|[\s"'`(\[/\\])[a-zA-Z0-9_.\-]+\.xlsx(?=$|[\s"'`),:;?!\]]|\.(?:$|\s))/i.test(clean) ||
    /(?<![./_-])\b(?:xlsx|excel|spreadsheets?|workbooks?)\b(?![./_-])/i.test(clean)
  ) {
    formats.add("xlsx");
  }

  if (
    /(?:^|[\s"'`(\[/\\])[a-zA-Z0-9_.\-]+\.pptx(?=$|[\s"'`),:;?!\]]|\.(?:$|\s))/i.test(clean) ||
    /(?<![./_-])\b(?:pptx?|powerpoint|presentations?|slide\s*decks?|slides)\b(?![./_-])/i.test(clean)
  ) {
    formats.add("pptx");
  }

  if (
    /(?:^|[\s"'`(\[/\\])[a-zA-Z0-9_.\-]+\.pdf(?=$|[\s"'`),:;?!\]]|\.(?:$|\s))/i.test(clean) ||
    /(?<![./_-])\b(?:pdfs?|acroform)\b(?![./_-])/i.test(clean)
  ) {
    formats.add("pdf");
  }

  return formats;
}

/**
 * Resolve the allowed document tool names for local `core` mode.
 * Always attaches `inspect_document` + `read_document`, plus ONLY the
 * requested format pair(s) when detected (falling back to all 10 when unspecified).
 */
export function getAllowedDocumentToolNames(
  formats?: ReadonlySet<DocumentFormat> | null,
): Set<string> {
  if (!formats || formats.size === 0) {
    return DOCUMENT_TOOL_NAMES;
  }
  const allowed = new Set<string>(["inspect_document", "read_document"]);
  for (const fmt of formats) {
    const pair = DOCUMENT_TOOLS_BY_FORMAT[fmt];
    allowed.add(pair[0]);
    allowed.add(pair[1]);
  }
  return allowed;
}

/**
 * Detect whether a prompt involves reading, inspecting, creating, or editing
 * Word (.docx), Excel (.xlsx), PowerPoint (.pptx), or PDF (.pdf) documents
 * without false-triggering on code filenames like `pdf-engine.ts` or `document-tools.ts`.
 */
export function isDocumentRequest(goal: string): boolean {
  const clean = goal.trim();
  if (!clean) return false;

  if (detectRequestedDocumentFormats(clean).size > 0) {
    return true;
  }

  if (
    /(?<![./_-])\bfill\s+(?:out\s+)?(?:the\s+)?form\b(?![./_-])/i.test(clean)
  ) {
    return true;
  }

  return false;
}

/**
 * Distinguish document creation/modification requests from read-only inspection/summarization.
 */
export function isDocumentMutationRequest(goal: string): boolean {
  if (!isDocumentRequest(goal)) return false;
  return /\b(?:create|make|build|generate|write|edit|update|modify|replace|merge|split|extract|delete|remove|reorder|rotate|watermark|fill|flatten|append|insert|add|draft|prepare|design|export|convert|turn\s+into)\b/i.test(
    goal,
  );
}

function getCoreToolOutputLimit(resolved: ResolvedProviderConfig): number {
  const ctx = resolved.contextWindow ?? 4096;
  return ctx <= 8192 ? 4_500 : 10_000;
}

function truncateToolOutput(result: unknown, maxChars: number): unknown {
  if (typeof result === "string") {
    if (result.length <= maxChars) return result;
    const omitted = result.length - maxChars;
    return `${result.slice(0, maxChars)}\n... [truncated ${omitted} chars to fit local context window; narrow query/path or pass --tool-profile full]`;
  }
  if (result && typeof result === "object" && !Array.isArray(result)) {
    const rec = result as Record<string, unknown>;
    if ("stdout" in rec && typeof rec.stdout === "string" && rec.stdout.length > maxChars) {
      return {
        ...rec,
        stdout: truncateToolOutput(rec.stdout, maxChars),
      };
    }
    const serialized = JSON.stringify(result);
    if (serialized.length > maxChars) {
      return truncateToolOutput(serialized, maxChars);
    }
  }
  return result;
}

function wrapCoreToolWithBudget(toolDef: any, maxChars: number): any {
  if (!toolDef || typeof toolDef !== "object" || typeof toolDef.execute !== "function") {
    return toolDef;
  }
  const origExecute = toolDef.execute;
  return {
    ...toolDef,
    execute: async (args: any, execCtx: any) => {
      const out = await origExecute(args, execCtx);
      return truncateToolOutput(out, maxChars);
    },
  };
}

/**
 * Keep the full tool surface on OpenRouter, Sandbox, and `full` local profiles,
 * while narrowing `"core"` local profiles to essential non-redundant coding tools
 * (plus connected dynamic MCP tools and UI tools when requested) and bounding
 * oversized tool results so prompts stay within small local context windows.
 */
export function filterToolsForProfile<T extends Record<string, any>>(
  tools: T,
  resolved?: ResolvedProviderConfig | null,
  options?: {
    isUiRequest?: boolean;
    isBrowserRequest?: boolean;
    isDocumentRequest?: boolean;
    documentFormats?: ReadonlySet<DocumentFormat>;
    dynamicMcpNames?: Iterable<string>;
  },
): T {
  if (!resolved || resolved.resolvedToolProfile !== "core") {
    return tools;
  }

  const dynamicNames = new Set(options?.dynamicMcpNames ?? []);
  const allowedDocNames = options?.isDocumentRequest
    ? getAllowedDocumentToolNames(options.documentFormats)
    : null;
  const maxToolChars = getCoreToolOutputLimit(resolved);
  const filtered: Record<string, any> = {};

  for (const [name, toolDef] of Object.entries(tools)) {
    if (
      CORE_CODING_TOOL_NAMES.has(name) ||
      dynamicNames.has(name) ||
      (options?.isUiRequest && CORE_UI_TOOL_NAMES.has(name)) ||
      (options?.isBrowserRequest && CORE_BROWSER_TOOL_NAMES.has(name)) ||
      (allowedDocNames !== null && allowedDocNames.has(name))
    ) {
      filtered[name] = wrapCoreToolWithBudget(toolDef, maxToolChars);
    }
  }

  return filtered as T;
}

/**
 * Strip heavy decorative framing and cap session/project context in `"core"`
 * local profiles so default 4k-8k context models are never overloaded on turn 1.
 */
export function buildCompactContextSummary(
  contextSummary: string | null | undefined,
  resolved?: ResolvedProviderConfig | null,
  maxChars = 1400,
): string | null {
  if (!contextSummary) return null;
  if (!resolved || resolved.resolvedToolProfile !== "core") {
    return contextSummary;
  }

  const stripped = contextSummary
    .replace(/^[=═╔╚║─]{5,}.*$/gm, "")
    .replace(/\n{3,}/g, "\n\n")
    .trim();

  if (stripped.length <= maxChars) {
    return stripped;
  }

  const budget = Math.max(200, maxChars - 90);
  const slice = stripped.slice(0, budget);
  const lastNewline = slice.lastIndexOf("\n");
  const head = lastNewline > budget * 0.5 ? slice.slice(0, lastNewline) : slice;
  return `${head.trimEnd()}\n... [context trimmed for core local profile; read ASTRA.md for full details]`;
}

/**
 * Shared streaming runner across Agent, Ask, and Plan modes.
 * Streams both reasoning deltas (unless `--no-think` / `thinking === "off"`)
 * and assistant text deltas via `SpinnerContext`, and attaches remediation hints
 * when a local server rejects tool/template calls or overflows context.
 */
export async function streamAgentResponse(
  agent: {
    stream: (
      opts: (
        | { prompt: string; messages?: never }
        | { messages: ChatTurnMessage[]; prompt?: never }
      ) & {
        abortSignal?: AbortSignal;
        onStepFinish?: (step: { toolCalls: any[]; usage?: any }) => void;
        onError?: (event: { error: unknown }) => void;
      },
    ) => Promise<{ fullStream: AsyncIterable<any> }>;
  },
  input: string | ChatTurnMessage[],
  ctx: SpinnerContext,
  options: {
    showReasoning: boolean;
    onStepFinish: (step: { toolCalls: any[]; usage?: any }) => void;
    resolvedConfig?: ResolvedProviderConfig | null;
    abortSignal?: AbortSignal;
    ui?: UiAdapter;
    onToolStart?: (name: string, input: unknown) => void;
    onToolResult?: (name: string, ok: boolean) => void;
  },
): Promise<string> {
  let streamResult: { fullStream: AsyncIterable<any> };
  try {
    const streamPayload = Array.isArray(input)
      ? {
          messages: input,
          abortSignal: options.abortSignal,
          onStepFinish: options.onStepFinish,
          onError: () => {},
        }
      : {
          prompt: input,
          abortSignal: options.abortSignal,
          onStepFinish: options.onStepFinish,
          onError: () => {},
        };
    streamResult = await agent.stream(streamPayload);
  } catch (err) {
    throw decorateLocalToolError(err, options.resolvedConfig);
  }

  let accumulated = "";
  let lastFinishReason: string | undefined;
  const toolStartTimes = new Map<string, { name: string; startedAt: number }>();
  const splitter = new IncrementalReasoningSplitter({ detectOrphanClosing: true });
  let stepTextChars = 0;
  let stepReasoningText = "";
  let sawToolInCurrentStep = false;

  const handleSplitterEvents = (
    events: ReturnType<IncrementalReasoningSplitter["pushText"]>,
  ): void => {
    for (const ev of events) {
      if (ev.type === "reclassify-prefix-as-reasoning") {
        accumulated = "";
        stepTextChars = 0;
        stepReasoningText += ev.text;
        if (options.ui?.onReplaceAssistantWithReasoning) {
          options.ui.onReplaceAssistantWithReasoning(ev.text);
        } else if (options.showReasoning) {
          ctx.writeReasoningChunk(ev.text);
        }
      } else if (ev.type === "reasoning-delta") {
        stepReasoningText += ev.text;
        if (options.showReasoning) {
          ctx.writeReasoningChunk(ev.text);
        }
      } else if (ev.type === "text-delta") {
        accumulated += ev.text;
        stepTextChars += ev.text.length;
        ctx.writeStreamChunk(ev.text);
      }
    }
  };

  try {
    for await (const part of streamResult.fullStream) {
      if (part.type === "error") {
        throw decorateLocalToolError(part.error, options.resolvedConfig);
      }
      if (part.type === "abort") {
        break;
      }
      if (part.type === "tool-call") {
        handleSplitterEvents(splitter.onToolBoundary());
        sawToolInCurrentStep = true;
        stepTextChars = 0;
        stepReasoningText = "";
        const callId = String(part.toolCallId ?? `${part.toolName ?? "tool"}_${toolStartTimes.size}`);
        const toolName = String(part.toolName ?? "tool");
        toolStartTimes.set(callId, { name: toolName, startedAt: Date.now() });
        options.onToolStart?.(toolName, part.input ?? part.args);
        options.ui?.onToolStart({
          id: callId,
          name: toolName,
          label: toolName,
        });
      } else if (part.type === "tool-result") {
        const callId = String(part.toolCallId ?? "");
        const rec = toolStartTimes.get(callId);
        toolStartTimes.delete(callId);
        const durationMs = rec ? Math.max(1, Date.now() - rec.startedAt) : 0;
        const resolvedToolName = String(part.toolName ?? rec?.name ?? "tool");
        options.onToolResult?.(resolvedToolName, true);
        options.ui?.onToolEnd({
          id: callId || resolvedToolName,
          name: resolvedToolName,
          ok: true,
          durationMs,
        });
      } else if (part.type === "tool-error") {
        const callId = String(part.toolCallId ?? "");
        const rec = toolStartTimes.get(callId);
        toolStartTimes.delete(callId);
        const durationMs = rec ? Math.max(1, Date.now() - rec.startedAt) : 0;
        const errMsg =
          part.error instanceof Error ? part.error.message : String(part.error ?? "Invalid tool input");
        const resolvedToolName = String(part.toolName ?? rec?.name ?? "tool");
        options.onToolResult?.(resolvedToolName, false);
        options.ui?.onToolEnd({
          id: callId || resolvedToolName,
          name: resolvedToolName,
          ok: false,
          durationMs,
          summary: errMsg,
        });
        ctx.logStep(
          `  ${chalk.yellow("⚠")} Tool call ${chalk.cyan(String(part.toolName ?? "unknown"))} failed: ${chalk.dim(errMsg)}`,
        );
      } else if (part.type === "finish-step" || part.type === "finish") {
        handleSplitterEvents(splitter.flush());
        if (typeof part.finishReason === "string") {
          lastFinishReason = part.finishReason;
        } else if (part.finishReason && typeof part.finishReason === "object" && typeof part.finishReason.unified === "string") {
          lastFinishReason = part.finishReason.unified;
        }
        const usageObj = part.totalUsage ?? part.usage;
        if (usageObj && typeof usageObj === "object") {
          ctx.updateTokens({
            inputTokens: usageObj.inputTokens ?? usageObj.promptTokens,
            outputTokens: usageObj.outputTokens ?? usageObj.completionTokens,
          });
        }
        if (part.type === "finish-step" && lastFinishReason === "tool-calls") {
          sawToolInCurrentStep = false;
          stepTextChars = 0;
          stepReasoningText = "";
        }
      } else if (part.type === "reasoning-delta" && part.text) {
        handleSplitterEvents(splitter.pushNativeReasoning(part.text));
      } else if (part.type === "text-delta" && part.text) {
        handleSplitterEvents(splitter.pushText(part.text));
      }
    }

    handleSplitterEvents(splitter.flush());

    // Fail-safe: never leave final turn blank/trapped inside collapsed thinking
    if (
      lastFinishReason !== "tool-calls" &&
      !sawToolInCurrentStep &&
      stepTextChars === 0 &&
      stepReasoningText.trim().length > 0
    ) {
      const rec = recoverTrappedResponse(stepReasoningText);
      if (rec.recoveredText) {
        accumulated = accumulated ? `${accumulated}\n${rec.recoveredText}` : rec.recoveredText;
        if (options.ui?.onPromoteReasoningFallback) {
          options.ui.onPromoteReasoningFallback(rec.recoveredText, rec.reasoning);
        } else {
          ctx.writeStreamChunk(rec.recoveredText);
        }
      }
    }
  } catch (err) {
    throw decorateLocalToolError(err, options.resolvedConfig);
  }

  if (accumulated.trim()) {
    ctx.logStep("");
  }

  if (lastFinishReason === "length") {
    const localTip =
      options.resolvedConfig && isLocalProvider(options.resolvedConfig.provider)
        ? " Raise Ollama context length (OLLAMA_CONTEXT_LENGTH=16384) or pass --no-think."
        : " Shorten the prompt or split the task into smaller steps.";
    ctx.logStep(
      chalk.yellow(
        `  ⚠ Stopped early: model reached its context/output limit (finishReason: length).${localTip}`,
      ),
    );
  }

  return accumulated;
}

/**
 * Inform user succinctly when a local model defaults to the core toolset.
 */
export function getLocalToolProfileNotice(
  resolved?: ResolvedProviderConfig | null,
  options?: {
    browserToolsEnabled?: boolean;
    documentToolsEnabled?: boolean;
    documentFormats?: ReadonlySet<DocumentFormat>;
  },
): string | null {
  if (!resolved || !isLocalProvider(resolved.provider)) return null;
  if (resolved.resolvedToolProfile !== "core") return null;
  if (options?.browserToolsEnabled && !options?.documentToolsEnabled) {
    return chalk.dim(
      "  ℹ Using 'core' tool profile with essential browser automation tools enabled (pass --tool-profile full for all tools).",
    );
  }
  const extras: string[] = [];
  if (options?.browserToolsEnabled) extras.push("essential browser automation tools");
  if (options?.documentToolsEnabled) {
    const fmts = options.documentFormats ? [...options.documentFormats] : [];
    if (fmts.length > 0) {
      extras.push(`${fmts.map((f) => FORMAT_LABELS[f]).join(" & ")} document tools`);
    } else {
      extras.push("document tools");
    }
  }
  if (extras.length > 0) {
    return chalk.dim(
      `  ℹ Using 'core' tool profile with ${extras.join(" & ")} enabled (pass --tool-profile full for all tools).`,
    );
  }
  return chalk.dim(
    "  ℹ Using 'core' tool profile for local model (essential coding tools; ask to use browser/docs or pass --tool-profile full for all tools).",
  );
}

const STRINGIFIED_ARRAY_FIELD_NAMES = new Set([
  "blocks",
  "operations",
  "sheets",
  "slides",
  "rows",
  "items",
  "headers",
  "bullets",
  "leftColumn",
  "rightColumn",
  "cells",
  "sourcePaths",
  "pages",
  "slideNumbers",
  "newOrder",
  "keywords",
  "labels",
  "series",
  "values",
  "metrics",
  "elements",
  "columnWidths",
  "merges",
  "validations",
]);

function stripMarkdownCodeFences(raw: string): string {
  const trimmed = raw.trim();
  const match = /^```(?:json|javascript|ts)?\s*([\s\S]*?)\s*```$/i.exec(trimmed);
  return match?.[1] !== undefined ? match[1].trim() : trimmed;
}

function tryParseLenientJson(raw: string): unknown | undefined {
  const clean = stripMarkdownCodeFences(raw);
  try {
    return JSON.parse(clean);
  } catch {
    // Retry after fixing trailing commas (`,}` / `,]`)
    const noTrailingCommas = clean.replace(/,\s*([}\]])/g, "$1");
    try {
      return JSON.parse(noTrailingCommas);
    } catch {
      // Retry once if the model left one extra stray trailing closing bracket/brace
      if (noTrailingCommas.endsWith("}}") || noTrailingCommas.endsWith("]]") || noTrailingCommas.endsWith("]}")) {
        try {
          return JSON.parse(noTrailingCommas.slice(0, -1));
        } catch {
          return undefined;
        }
      }
      return undefined;
    }
  }
}

function repairToolInputValue(val: unknown, keyHint?: string): unknown {
  if (typeof val === "string" && keyHint && STRINGIFIED_ARRAY_FIELD_NAMES.has(keyHint)) {
    const parsed = tryParseLenientJson(val);
    if (Array.isArray(parsed)) {
      return parsed.map((el) => repairToolInputValue(el));
    }
    return val;
  }

  if (Array.isArray(val)) {
    return val.map((el) => repairToolInputValue(el));
  }

  if (val && typeof val === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(val)) {
      out[k] = repairToolInputValue(v, k);
    }
    return out;
  }

  return val;
}

/**
 * AI SDK v6 `experimental_repairToolCall` hook that repairs small-model mistakes:
 *  - Markdown code fences wrapping tool input JSON
 *  - Trailing commas or single extra stray closing delimiter
 *  - Stringified JSON arrays passed for `blocks`, `operations`, `sheets`, `slides`, `rows`, `items`, etc.
 * Re-validates strictly against the target tool's schema before returning, or returns null cleanly.
 */
export function createToolCallRepairHandler<TOOLS extends ToolSet>(): ToolCallRepairFunction<TOOLS> {
  return async ({ toolCall, tools }) => {
    try {
      const targetTool = tools[toolCall.toolName];
      if (!targetTool || typeof targetTool !== "object" || !("inputSchema" in targetTool)) {
        return null;
      }

      const rawParsed = tryParseLenientJson(toolCall.input);
      if (!rawParsed || typeof rawParsed !== "object" || Array.isArray(rawParsed)) {
        return null;
      }

      const repaired = repairToolInputValue(rawParsed);
      const schema = asSchema(targetTool.inputSchema as Parameters<typeof asSchema>[0]);
      if (schema.validate) {
        const validation = await schema.validate(repaired);
        if (!validation.success) {
          return null;
        }
      }

      return {
        ...toolCall,
        input: JSON.stringify(repaired),
      };
    } catch {
      return null;
    }
  };
}

/**
 * Unwrap nested `LocalProviderError` instances and append clear remediation
 * hints when a local OpenAI-compatible runtime rejects tool/template or
 * context-length requests (HTTP 400).
 */
export function decorateLocalToolError(
  err: unknown,
  resolved?: ResolvedProviderConfig | null,
): Error {
  const nestedLocal = findLocalProviderError(err);
  if (nestedLocal) return nestedLocal;

  const baseErr = err instanceof Error ? err : new Error(String(err));
  if (!resolved || !isLocalProvider(resolved.provider)) return baseErr;

  const statusCode =
    "statusCode" in baseErr && typeof baseErr.statusCode === "number"
      ? baseErr.statusCode
      : "status" in baseErr && typeof baseErr.status === "number"
        ? baseErr.status
        : undefined;

  if (
    statusCode === 400 &&
    /context\s*(?:length|size|window)|n_ctx|maximum\s*context|prompt\s*(?:is\s*)?(?:too\s*long|longer\s*than)|too\s*many\s*tokens/i.test(
      baseErr.message,
    )
  ) {
    const hint =
      resolved.backend === "ollama"
        ? "Increase Ollama context length (set OLLAMA_CONTEXT_LENGTH=32768 or Ollama App Settings -> Context Length) or start a fresh prompt."
        : resolved.backend === "llama-cpp"
          ? "Start llama-server with a larger context (-c 32768) or shorten the prompt."
          : "Increase your local server's context window (e.g. 32768 tokens) or shorten the prompt.";
    return new LocalProviderError(baseErr.message, {
      statusCode: 400,
      baseUrl: resolved.baseUrl,
      modelId: resolved.modelId,
      backend: resolved.backend,
      hint,
      cause: baseErr,
    });
  }

  if (
    statusCode === 400 &&
    /tool|template|jinja|function/i.test(baseErr.message) &&
    !/Tip:/i.test(baseErr.message)
  ) {
    return new LocalProviderError(baseErr.message, {
      statusCode: 400,
      baseUrl: resolved.baseUrl,
      modelId: resolved.modelId,
      backend: resolved.backend,
      hint: "Start llama-server with --jinja or switch to a tool-capable model like qwen3.5:9b.",
      cause: baseErr,
    });
  }

  return baseErr;
}
