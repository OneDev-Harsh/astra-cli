import chalk from "chalk";
import { confirm, isCancel, text } from "@clack/prompts";
import { ToolLoopAgent, stepCountIs } from "ai";
import { getAgentModel, withAiRetry, getRetryConfig, resolveProviderConfigSafe } from "../../ai";
import { ActionTracker } from "../agent/action-tracker";
import { ToolExecutor } from "../agent/tool-executor";
import { createAgentTools } from "../agent/agent-tools";
import { createReadOnlyDocumentTools } from "../agent/document-tools";
import { defaultAgentConfig } from "../agent/types";
import { runApprovalFlow } from "../agent/approval";
import { createWebTools } from "../plan/web-tools";
import { withSpinner } from "../../tui/spinner";
import type { SpinnerContext, LanguageModelUsage } from "../../tui/spinner";
import {
    buildCompactContextSummary,
    filterToolsForProfile,
    isDocumentRequest,
    streamAgentResponse,
} from "../stream-helpers.ts";
import {
    beginSession,
    buildRetrievalHint,
    endSession,
    markSessionInterrupted,
    recordUserMessage,
    recordAgentMessage,
    flushSessionStore,
} from "../../session";
import { getConfig } from "../../config/index.ts";
import { createReadOnlyMemoryTools } from "../agent/memory-tools";
import { createSessionTools } from "../../session/session-tools";
import { promptToRetryAiCall } from "../../ai/retry-prompt";
import { logAndContinue } from "../../core/logger";

const customAstraInstruction =
    "You are Astra, an AI-native development CLI companion tool built to help " +
    "the user navigate, analyze, and build within their workspace codebase. If the user asks " +
    "who you are, what your name is, or what model you are running on, you must always identify " +
    "yourself exclusively as Astra. Do not mention your underlying model architecture or provider.";

function createReadOnlyTools(executor: ToolExecutor) {
    const all = createAgentTools(executor);
    return {
        read_file: all.read_file,
        read_multiple_files: all.read_multiple_files,
        list_files: all.list_files,
        search_files: all.search_files,
        analyze_codebase: all.analyze_codebase,
        grep: all.grep,
        git_status: all.git_status,
        git_diff: all.git_diff,
        git_log: all.git_log,
        read_package_json: all.read_package_json,
        detect_framework: all.detect_framework,
        list_skills: all.list_skills,
        read_skill: all.read_skill,
    };
}

export function createAskTools(
    executor: ToolExecutor,
    tracker: ActionTracker,
    codebasePath: string,
    options?: { includeReadOnlyDocs?: boolean },
) {
    return {
        ...createReadOnlyTools(executor),
        ...(options?.includeReadOnlyDocs !== false ? createReadOnlyDocumentTools(executor) : {}),
        ...createReadOnlyMemoryTools(codebasePath, { config: getConfig() }),
        ...createWebTools(tracker),
        ...createSessionTools(codebasePath),
    };
}

function asMd(questions: string, answer: string): string {
    return `## Question\n\n${questions.trim()}\n\n## Answer\n\n${answer.trim()}\n`;
}

function extractUsage(usage: unknown): LanguageModelUsage {
    const raw = usage as any;
    return {
        promptTokens: raw?.promptTokens ?? undefined,
        completionTokens: raw?.completionTokens ?? undefined,
        inputTokens: raw?.inputTokens ?? undefined,
        outputTokens: raw?.outputTokens ?? undefined,
    };
}

function getToolDetailsString(toolName: string, input: any): string {
    if (!input || typeof input !== "object") return "";
    const targetPath = input.path ?? input.filePath ?? input.filename ?? input.dirPath ?? input.folderPath;

    switch (toolName) {
        case "read_file": return targetPath ? `reading ${chalk.yellow(targetPath)}` : "";
        case "session_search":
        case "search_workspace":
        case "recall_memory":
        case "web_search": return input.query ? `searching for ${chalk.italic(`"${input.query}"`)}` : "";
        case "web_crawl":
        case "fetch_url": return input.url ? `fetching ${chalk.underline.dim(input.url)}` : "";
        default:
            if (targetPath) return `target: ${targetPath}`;
            if (input.query) return `query: "${input.query}"`;
            return "";
    }
}

function createStepFinishHandler(ctx: SpinnerContext, state: { lastStepTimestamp: number }) {
    return ({ toolCalls, usage }: { toolCalls: any[]; usage?: any }) => {
        const now = Date.now();
        const stepDurationMs = now - state.lastStepTimestamp;
        state.lastStepTimestamp = now;

        const elapsedSeconds = (stepDurationMs / 1000).toFixed(1);
        const stepMetrics = extractUsage(usage);
        const inT = stepMetrics.inputTokens ?? stepMetrics.promptTokens ?? 0;
        const outT = stepMetrics.outputTokens ?? stepMetrics.completionTokens ?? 0;

        if (toolCalls && toolCalls.length > 0) {
            for (const tool of toolCalls) {
                const detailedInfo = getToolDetailsString(tool.toolName, tool.input);
                const separator = detailedInfo ? " — " : "";

                ctx.logStep(
                    `  ${chalk.blue("➔")} ${chalk.dim("Executed:")} ` +
                    `${chalk.cyan.bold(tool.toolName)}` +
                    `${separator}${detailedInfo} ` +
                    `${chalk.gray(`(${elapsedSeconds}s · ↑${inT} ↓${outT} tokens)`)}`,
                );
            }
        }

        if (usage) {
            ctx.updateTokens(stepMetrics);
        }
    };
}

async function streamAgentCall(
    agent: any,
    prompt: string,
    ctx: SpinnerContext,
    options: { showReasoning: boolean; resolvedConfig?: ReturnType<typeof resolveProviderConfigSafe> },
): Promise<string> {
    const stepTimingState = { lastStepTimestamp: Date.now() };
    return streamAgentResponse(agent, prompt, ctx, {
        showReasoning: options.showReasoning,
        onStepFinish: createStepFinishHandler(ctx, stepTimingState),
        resolvedConfig: options.resolvedConfig,
    });
}

/* ==========================================
   ASK MODE ORCHESTRATOR
   ========================================== */
export async function runAskMode(preCapturedGoal?: string) {
    console.log(chalk.bold("\n   Ask mode\n"));

    const preloadedModelPromise = getAgentModel();
    preloadedModelPromise.catch(() => {});

    const goal = preCapturedGoal ?? await text({
        message: "What would you like to ask about this codebase?",
        placeholder: "Ask anything (read-only analysis)...",
    });

    if (isCancel(goal) || !goal.trim()) return;

    try {
        await preloadedModelPromise;
    } catch (modelErr) {
        const msg = modelErr instanceof Error ? modelErr.message : String(modelErr);
        logAndContinue("ask", modelErr, { phase: "model-init" });
        console.error(chalk.red(`\n  ✗ ${msg}\n`));
        process.exitCode = 1;
        return;
    }

    const config = defaultAgentConfig();
    config.tools.allowShellExecution = false;
    config.tools.allowFileModification = false;
    config.tools.allowFolderCreation = false;
    config.tools.allowFileCreation = false;

    const tracker = new ActionTracker();
    const executor = new ToolExecutor(tracker, config);

    try {
        const { entry: sessionEntry, contextSummary } = beginSession({
            workspacePath: config.codebasePath,
            mode: "ask",
            goal: goal.trim(),
        });
        recordUserMessage(sessionEntry.id, goal.trim());

        const resolvedConfig = resolveProviderConfigSafe();
        const appCfg = getConfig();
        const isDocRequest = isDocumentRequest(goal);
        const includeReadOnlyDocs =
            (resolvedConfig?.resolvedToolProfile ?? "full") === "full" || isDocRequest;
        const showReasoning = (resolvedConfig?.thinking ?? "auto") !== "off";

        const rawTools = createAskTools(executor, tracker, config.codebasePath, {
            includeReadOnlyDocs,
        });
        const tools = filterToolsForProfile(rawTools, resolvedConfig, {
            isDocumentRequest: isDocRequest,
        });
        const scopedContext = buildCompactContextSummary(contextSummary, resolvedConfig);

        const instructions = [
            scopedContext ?? "",
            `Workspace root: ${config.codebasePath}`,
            "You are operating in a READ-ONLY context. File changes, tool installations, or command executions are disabled.",
            includeReadOnlyDocs
                ? "Read-only document tools ('inspect_document', 'read_document') are available for .docx, .xlsx, .pptx, and .pdf files."
                : "",
            buildRetrievalHint({
                hasRag: appCfg.rag?.enabled ?? true,
                hasMemory: appCfg.memory?.enabled ?? true,
                isReadOnly: true,
            }),
            customAstraInstruction,
        ]
            .filter(Boolean)
            .join("\n");

        const optimizedModel = await getAgentModel(sessionEntry.id);

        const agent = new ToolLoopAgent({
            model: optimizedModel,
            stopWhen: stepCountIs(25),
            instructions,
            tools,
        });

        let resultText = "";
        const retryConfig = getRetryConfig();

        try {
            resultText = await withAiRetry(
                () =>
                    withSpinner(
                        {
                            message: "Thinking...",
                            doneMessage: "here's the answer",
                            failMessage: "couldn't get an answer",
                        },
                        (ctx) => streamAgentCall(agent, goal.trim(), ctx, { showReasoning, resolvedConfig }),
                    ),
                "The ask agent hit a provider error.",
                {
                    enabled: retryConfig.enabled,
                    retryConfig: {
                        maxRetries: retryConfig.maxRetries,
                        baseDelayMs: 1000,
                        maxDelayMs: 30000,
                        backoffMultiplier: 2,
                        jitter: true,
                        maxJitterMs: 1000,
                    },
                    showProgress: retryConfig.showProgress,
                    askBeforeRetry: false,
                },
            );
        } catch (error) {
            logAndContinue("ask", error, {
                phase: "primary-run",
                sessionId: sessionEntry.id,
                goal: goal.trim(),
            });

            const manualRetry = await promptToRetryAiCall(
                "Automatic retries exhausted. Would you like to try once more?",
                error,
            );

            if (manualRetry) {
                try {
                    resultText = await withSpinner(
                        {
                            message: "Thinking...",
                            doneMessage: "here's the answer",
                            failMessage: "couldn't get an answer",
                        },
                        (ctx) => streamAgentCall(agent, goal.trim(), ctx, { showReasoning, resolvedConfig }),
                    );
                } catch (finalError) {
                    logAndContinue("ask", finalError, {
                        phase: "manual-retry",
                        sessionId: sessionEntry.id,
                        goal: goal.trim(),
                    });
                    markSessionInterrupted(sessionEntry.id);
                    await endSession(sessionEntry.id, tracker, "Stopped after final manual retry failed.");
                    executor.discardChanges();
                    return;
                }
            } else {
                markSessionInterrupted(sessionEntry.id);
                await endSession(sessionEntry.id, tracker, "Stopped after AI provider error (all retries exhausted).");
                executor.discardChanges();
                return;
            }
        }

        const answer = resultText.trim() || "(agent returned empty response)";
        if (!resultText.trim()) {
            console.log(chalk.dim(`\n${answer}\n`));
        }
        recordAgentMessage(sessionEntry.id, answer);

        const wantsSave = await confirm({
            message: "Do you want to save this response to a .md file in the current directory?",
            initialValue: false,
        });

        if (isCancel(wantsSave) || !wantsSave) {
            await endSession(sessionEntry.id, tracker, answer);
            return;
        }

        const filename = await text({
            message: "Filename",
            initialValue: "response.md",
            validate: (v) => {
                const s = (v ?? "").trim();
                if (!s) return "Required";
                if (s.includes("..") || s.includes("/") || s.includes("\\"))
                    return "Do not specify path in filename";
                if (!s.toLocaleLowerCase().endsWith(".md"))
                    return "Must end with .md";
            },
        });

        if (isCancel(filename)) {
            await endSession(sessionEntry.id, tracker, answer);
            return;
        }

        const cleanName = filename.trim();
        config.tools.allowFileCreation = true;
        executor.createFile(cleanName, asMd(goal, answer));
        config.tools.allowFileCreation = false;

        const ok = await runApprovalFlow(tracker);
        if (!ok) {
            await endSession(sessionEntry.id, tracker, answer);
            executor.discardChanges();
            return;
        }

        await withSpinner(
            {
                message: "Saving response...",
                doneMessage: "response saved",
                failMessage: "save failed",
            },
            async () => {
                const { errors } = executor.applyApprovedFromTracker();
                if (errors.length > 0) {
                    logAndContinue("ask", new Error(`Failed to save ${cleanName}: ${errors.join("; ")}`), {
                        cleanName,
                        errors,
                    });
                    console.log(chalk.red(`\nFailed to save ${cleanName}: ${errors.join("; ")}\n`));
                }
            },
        );

        await endSession(sessionEntry.id, tracker, answer);
        executor.discardChanges();
    } finally {
        flushSessionStore();
    }
}
