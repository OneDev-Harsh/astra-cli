import { confirm, isCancel, text } from "@clack/prompts";
import chalk from "chalk";
import { generatePlan } from "./planner";
import { printPlan, selectSteps } from "./selection";
import { defaultAgentConfig } from "../agent/types";
import { ActionTracker } from "../agent/action-tracker";
import { ToolExecutor } from "../agent/tool-executor";
import { createAgentTools } from "../agent/agent-tools";
import { createDocumentTools, DOCUMENT_AUTOMATION_INSTRUCTION } from "../agent/document-tools";
import { stepCountIs, ToolLoopAgent } from "ai";
import { getAgentModel, withAiRetry, getRetryConfig, resolveProviderConfigSafe } from "../../ai";
import type { Plan, PlanStep } from "./types";
import type { SpinnerContext, LanguageModelUsage } from "../../tui/spinner";
import type { ModeExecutionOptions, UiAdapter } from "../../tui/ui-adapter.ts";
import { detectCurrentUiModelInfo, getUiAdapter } from "../../tui/ui-manager.ts";
import {
    BROWSER_AUTOMATION_INSTRUCTION,
    buildCompactContextSummary,
    createToolCallRepairHandler,
    detectRequestedDocumentFormats,
    filterToolsForProfile,
    getLocalToolProfileNotice,
    isBrowserAutomationRequest,
    isDocumentRequest,
    streamAgentResponse,
} from "../stream-helpers.ts";
import {
    GoalLifecycleCoordinator,
    beginSession,
    buildRetrievalHint,
    buildSessionStartupContext,
    endSession,
    markSessionInterrupted,
    recordUserMessage,
    recordAgentMessage,
    flushSessionStore,
    type ChatTurnMessage,
} from "../../session";
import { ProjectContextLoader } from "../../session/project-context";
import { getConfig } from "../../config/index.ts";
import { createMemoryTools } from "../agent/memory-tools";
import { createGoalTools } from "../agent/goal-tools";
import { createSessionTools } from "../../session/session-tools";
import { promptToRetryAiCall } from "../../ai/retry-prompt";
import { logAndContinue } from "../../core/logger";
import { createWebTools } from "./web-tools";
import { McpProxyManager } from "../mcp/manager";
import { createNativeBrowserTools } from "../agent/browser-tools";
import { BrowserService } from "../agent/browser-service";

const customAstraInstruction =
    "You are Astra, an AI-native development CLI companion tool built to help " +
    "the user navigate, analyze, and build within their workspace codebase. If the user asks " +
    "who you are, what your name is, or what model you are running on, you must always identify " +
    "yourself exclusively as Astra. Do not mention your underlying model architecture or provider.\n" +
    "For coding/file plans, call 'manage_goals' (action='sync', items=[{title, status}]) scaled to scope and update finished items cleanly.";

function stepPrompt(goal: string, step: PlanStep): string {
    const hints = step.hints?.length ? `\nHints:\n${step.hints.map((h) => `- ${h}`).join("\n")}` : "";
    return [`Goal: ${goal}`, `Step: ${step.title}`, step.description, hints].filter(Boolean).join("\n");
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
        case "inspect_document": return targetPath ? `inspecting document ${chalk.yellow(targetPath)}` : "";
        case "read_document": return targetPath ? `reading document ${chalk.yellow(targetPath)}` : "";
        case "create_file": return targetPath ? `creating ${chalk.green(targetPath)}` : "";
        case "create_word_doc":
        case "create_excel_workbook":
        case "create_presentation":
        case "create_pdf_doc": return targetPath ? `creating document ${chalk.green(targetPath)}` : "";
        case "modify_file":
        case "replace_in_file":
        case "append_to_file":
        case "insert_at_line": return targetPath ? `modifying ${chalk.yellow(targetPath)}` : "";
        case "edit_word_doc":
        case "edit_excel_workbook":
        case "edit_presentation":
        case "edit_pdf_doc": return targetPath ? `editing document ${chalk.yellow(targetPath)}` : "";
        case "delete_file": return targetPath ? `deleting ${chalk.red(targetPath)}` : "";
        case "create_folder": return targetPath ? `creating directory ${chalk.green(targetPath)}` : "";
        case "run_command":
        case "run_background_command":
        case "execute_shell": return input.command ? `running ${chalk.magenta(`"${input.command}"`)}` : "";
        case "run_test_file": return targetPath ? `testing ${chalk.cyan(targetPath)}` : "";
        case "session_search":
        case "web_search": return input.query ? `searching for ${chalk.italic(`"${input.query}"`)}` : "";
        case "web_crawl":
        case "fetch_url": return input.url ? `fetching ${chalk.underline.dim(input.url)}` : "";
        case "browser_navigate": return input.url ? `navigating to ${chalk.underline.dim(input.url)}` : "";
        case "browser_click": return input.selector ? `clicking ${chalk.cyan(`"${input.selector}"`)}` : "";
        default:
            if (targetPath) return `target: ${targetPath}`;
            if (input.query) return `query: "${input.query}"`;
            if (input.command) return `cmd: "${input.command}"`;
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
    input: string | ChatTurnMessage[],
    ctx: SpinnerContext,
    options: {
        showReasoning: boolean;
        resolvedConfig?: ReturnType<typeof resolveProviderConfigSafe>;
        abortSignal?: AbortSignal;
        ui?: UiAdapter;
        onToolStart?: (name: string, input: unknown) => void;
        onToolResult?: (name: string, ok: boolean) => void;
    },
): Promise<string> {
    const stepTimingState = { lastStepTimestamp: Date.now() };
    return streamAgentResponse(agent, input, ctx, {
        showReasoning: options.showReasoning,
        onStepFinish: createStepFinishHandler(ctx, stepTimingState),
        resolvedConfig: options.resolvedConfig,
        abortSignal: options.abortSignal,
        ui: options.ui,
        onToolStart: options.onToolStart,
        onToolResult: options.onToolResult,
    });
}

export async function runPlanMode(preCapturedGoal?: string, options?: ModeExecutionOptions): Promise<void> {
    const ui = options?.ui ?? getUiAdapter();
    ui.setMode("plan");
    ui.setModelInfo(detectCurrentUiModelInfo());

    if (ui.mode === "legacy") {
        console.log(chalk.bold("\n   Plan mode\n"));
    }

    const preloadedModelPromise = getAgentModel();
    preloadedModelPromise.catch(() => {});

    const goal = preCapturedGoal ?? await ui.suspendForExternalPrompt(() =>
        text({
            message: "What is your goal?",
            placeholder: "Describe the feature, refactor, or fix to plan and execute...",
        }),
    );

    if (isCancel(goal) || !goal.trim()) return;

    try {
        await preloadedModelPromise;
    } catch (modelErr) {
        const msg = modelErr instanceof Error ? modelErr.message : String(modelErr);
        logAndContinue("plan", modelErr, { phase: "model-init" });
        if (ui.mode === "enhanced") {
            ui.onNotice("error", msg);
        } else {
            console.error(chalk.red(`\n  ✗ ${msg}\n`));
        }
        process.exitCode = 1;
        return;
    }

    const config = defaultAgentConfig();
    const tracker = new ActionTracker();
    let activeGoalCoordinator: GoalLifecycleCoordinator | null = null;
    const executor = new ToolExecutor(tracker, config, {
        approveShellCommand: async (req) => {
            activeGoalCoordinator?.onApprovalPaused(true);
            let approved = false;
            try {
                const decision = await ui.requestShellApproval(req);
                approved = decision !== "deny";
                return decision;
            } finally {
                activeGoalCoordinator?.onApprovalPaused(false, !approved);
            }
        },
    });

    try {
        const approveCreatedFile = async (filePath: string): Promise<string> => {
            activeGoalCoordinator?.onApprovalPaused(true);
            let ok = false;
            try {
                ok = await ui.requestDiffApproval({
                    tracker,
                    pending: tracker.getPendingMutationsForPath(filePath),
                    paths: [filePath],
                    skipBatchPrompt: true,
                });
            } finally {
                activeGoalCoordinator?.onApprovalPaused(false, !ok);
            }

            if (!ok) {
                executor.discardStagedPath(filePath);
                return `User rejected creating ${filePath}. Do not modify or rely on this file unless you recreate it later.`;
            }

            const { errors } = executor.applyApprovedFromTracker();
            if (errors.length) {
                executor.discardStagedPath(filePath);
                logAndContinue("plan", new Error(`Failed to apply approved file ${filePath}: ${errors.join("; ")}`), {
                    filePath,
                    errorCount: errors.length,
                });
                throw new Error(`Failed to apply approved file ${filePath}: ${errors.join("; ")}`);
            }

            if (options?.conversation) {
                options.conversation.recordArtifact(filePath, "created");
            }
            return `Created and applied ${filePath} after user approval.`;
        };

        const approveMutation = async (filePath: string): Promise<string> => {
            activeGoalCoordinator?.onApprovalPaused(true);
            let ok = false;
            try {
                ok = await ui.requestDiffApproval({
                    tracker,
                    pending: tracker.getPendingMutationsForPath(filePath),
                    paths: [filePath],
                    skipBatchPrompt: true,
                });
            } finally {
                activeGoalCoordinator?.onApprovalPaused(false, !ok);
            }

            if (!ok) {
                executor.discardStagedPath(filePath);
                return `User rejected changes to ${filePath}. The modification has been discarded.`;
            }

            const { errors } = executor.applyApprovedFromTracker();
            if (errors.length) {
                executor.discardStagedPath(filePath);
                logAndContinue("plan", new Error(`Failed to apply approved changes to ${filePath}: ${errors.join("; ")}`), {
                    filePath,
                    errorCount: errors.length,
                });
                throw new Error(`Failed to apply approved changes to ${filePath}: ${errors.join("; ")}`);
            }

            if (options?.conversation) {
                options.conversation.recordArtifact(filePath, "modified");
            }
            return `Changes to ${filePath} applied successfully.`;
        };

        const approveComponentInstall = async (componentName: string, installationPath: string): Promise<string> => {
            const pendingShell = tracker
                .getPendingMutations()
                .filter((a) => a.type === "tool_execute")
                .at(-1);
            if (pendingShell) {
                tracker.updateStatus(pendingShell.id, "approved", true);
            }

            const { errors } = executor.applyApprovedFromTracker();
            if (errors.length) {
                logAndContinue("plan", new Error(`Failed to apply approved component install: ${errors.join("; ")}`), {
                    componentName,
                    errorCount: errors.length,
                });
                throw new Error(`Failed to apply approved component install: ${errors.join("; ")}`);
            }

            return `Successfully installed component '${componentName}' into '${installationPath}'.`;
        };

        const conversation = options?.conversation;
        let sessionId: string;
        let contextSummary: string | null = null;
        if (conversation) {
            conversation.setMode("plan");
            sessionId = conversation.getSessionId();
            const localMemory = ProjectContextLoader.findAndReadContext(config.codebasePath);
            const projectContext = localMemory ? ProjectContextLoader.injectContextBlock(localMemory) : null;
            const assembled = buildSessionStartupContext({
                sessionId,
                workspacePath: config.codebasePath,
                projectContext,
                workingSetBlock: conversation.buildWorkingSetBlock(),
            });
            contextSummary = assembled || null;
        } else {
            const began = beginSession({
                workspacePath: config.codebasePath,
                mode: "plan",
                goal: goal.trim(),
                resumeSessionId: options?.resumeSessionId,
            });
            sessionId = began.entry.id;
            contextSummary = began.contextSummary;
            recordUserMessage(sessionId, goal.trim());
        }

        ui.setSessionId(sessionId);
        ui.onUserMessage(goal.trim());

        const goalCoordinator = new GoalLifecycleCoordinator(sessionId, config.codebasePath, {
            settleMs: options?.goalSettleMs,
            getRecentFiles: () => conversation?.getWorkingState().recentArtifacts.map((a) => a.path) ?? [],
            onChange: (snap) => ui.onGoalsUpdated(snap),
        });
        activeGoalCoordinator = goalCoordinator;
        ui.onGoalsUpdated(goalCoordinator.onTurnStart(goal.trim(), "plan"));

        const finalizePlanSession = async (
            summaryText: string,
            statusOnStandalone: "completed" | "interrupted",
            outcome?: { ok: boolean; aborted?: boolean; errorNote?: string },
        ): Promise<void> => {
            ui.onGoalsUpdated(
                goalCoordinator.onTurnComplete({
                    ok: outcome?.ok ?? statusOnStandalone === "completed",
                    aborted: outcome?.aborted,
                    errorNote: outcome?.errorNote,
                    hasAssistantOutput: Boolean(summaryText.trim()),
                }),
            );
            if (conversation) {
                await conversation.recordTurn({
                    userPrompt: goal.trim(),
                    assistantResponse: summaryText,
                    mode: "plan",
                    actions: tracker.getActions(),
                });
                return;
            }
            if (statusOnStandalone === "interrupted") {
                markSessionInterrupted(sessionId);
            }
            await endSession(sessionId, tracker, summaryText);
        };

        const plannerPromptContext = conversation
            ? `${conversation.buildWorkingSetBlock()}\n${goal.trim()}`.trim()
            : goal.trim();

        let plan: Plan;
        while (true) {
            try {
                plan = await (ui.mode === "enhanced"
                    ? ui.runSpinnerTask({ message: "Generating execution plan...", hideTime: true }, () =>
                          generatePlan(plannerPromptContext),
                      )
                    : generatePlan(plannerPromptContext));
                break;
            } catch (error) {
                if (options?.abortSignal?.aborted) {
                    await finalizePlanSession("Interrupted while planning.", "interrupted", {
                        ok: false,
                        aborted: true,
                    });
                    executor.discardChanges();
                    ui.onAssistantDone({ finishReason: "abort" });
                    return;
                }
                logAndContinue("plan", error, { phase: "generate-plan", goal: goal.trim() });
                const retry = await ui.suspendForExternalPrompt(() =>
                    promptToRetryAiCall(
                        "Plan generation hit a provider error.",
                        error,
                    ),
                );
                if (retry) continue;
                await finalizePlanSession("Stopped while generating a plan.", "interrupted", {
                    ok: false,
                    errorNote: error instanceof Error ? error.message : String(error),
                });
                executor.discardChanges();
                ui.onAssistantDone({ finishReason: "error" });
                return;
            }
        }

        let selected: PlanStep[];
        if (ui.mode === "enhanced") {
            ui.onNotice("info", `Plan: ${plan.goal} (${plan.steps.length} steps)`);
            selected = await ui.suspendForExternalPrompt(async () => {
                printPlan(plan);
                return selectSteps(plan);
            });
        } else {
            printPlan(plan);
            selected = await selectSteps(plan);
        }

        if (selected.length === 0) {
            await finalizePlanSession("Plan generated; no steps selected.", "completed");
            return;
        }

        const proceed = await ui.suspendForExternalPrompt(() =>
            confirm({
                message: `Execute ${selected.length} step(s)`,
                initialValue: true,
            }),
        );

        if (isCancel(proceed) || !proceed) {
            await finalizePlanSession("Plan execution cancelled before starting.", "completed");
            return;
        }

        let dynamicMcpTools: Record<string, any> = {};
        try {
            dynamicMcpTools = await McpProxyManager.getInstance().getAssembledTools();
        } catch (mcpError: any) {
            logAndContinue("plan", new Error("Dynamic MCP injection encountered an isolated error"), {
                error: mcpError?.message ?? String(mcpError),
            });
        }

        const resolvedConfig = resolveProviderConfigSafe();
        const appCfg = getConfig();
        const isBrowserRequest = isBrowserAutomationRequest(plan.goal);
        const isDocRequest = isDocumentRequest(plan.goal);
        const requestedDocFormats = isDocRequest ? detectRequestedDocumentFormats(plan.goal) : new Set<never>();
        const includeBrowserTools =
            (resolvedConfig?.resolvedToolProfile ?? "full") === "full" || isBrowserRequest;
        const includeDocTools =
            (resolvedConfig?.resolvedToolProfile ?? "full") === "full" || isDocRequest;
        const showReasoning = (resolvedConfig?.thinking ?? "auto") !== "off";
        const profileNotice = getLocalToolProfileNotice(resolvedConfig, {
            browserToolsEnabled: isBrowserRequest && (resolvedConfig?.resolvedToolProfile ?? "full") === "core",
            documentToolsEnabled: isDocRequest && (resolvedConfig?.resolvedToolProfile ?? "full") === "core",
            documentFormats: requestedDocFormats,
        });

        const rawTools = {
            ...createAgentTools(executor, {
                afterCreateFile: approveCreatedFile,
                afterQueueComponentInstall: approveComponentInstall,
                afterMutation: approveMutation,
            }),
            ...(includeDocTools
                ? createDocumentTools(executor, {
                      afterCreateFile: approveCreatedFile,
                      afterMutation: approveMutation,
                  })
                : {}),
            ...createWebTools(tracker),
            ...createMemoryTools(config.codebasePath, { sessionId, config: appCfg }),
            ...createGoalTools(sessionId, config.codebasePath, {
                coordinator: goalCoordinator,
                onNotify: (snap) => ui.onGoalsUpdated(snap),
            }),
            ...createSessionTools(config.codebasePath),
            ...dynamicMcpTools,
            ...(includeBrowserTools ? createNativeBrowserTools() : {}),
        };
        const tools = filterToolsForProfile(rawTools, resolvedConfig, {
            isBrowserRequest,
            isDocumentRequest: isDocRequest,
            documentFormats: requestedDocFormats,
            dynamicMcpNames: Object.keys(dynamicMcpTools),
        });
        const promptContext = conversation
            ? conversation.buildPromptContext(goal.trim(), { contextWindow: resolvedConfig?.contextWindow })
            : null;
        const scopedContext = buildCompactContextSummary(contextSummary, resolvedConfig);

        const instructions = [
            scopedContext ?? "",
            promptContext?.compactedSummary ?? "",
            `Workspace root: ${config.codebasePath}`,
            "All mutations are staged until approval.",
            includeBrowserTools ? BROWSER_AUTOMATION_INSTRUCTION : "",
            includeDocTools ? DOCUMENT_AUTOMATION_INSTRUCTION : "",
            buildRetrievalHint({
                hasRag: appCfg.rag?.enabled ?? true,
                hasMemory: appCfg.memory?.enabled ?? true,
                isReadOnly: false,
            }),
            customAstraInstruction,
        ]
            .filter(Boolean)
            .join("\n");

        const model = await getAgentModel(sessionId);
        const retryConfig = getRetryConfig();
        let lastResponse = "";

        if (profileNotice) {
            if (ui.mode === "enhanced") {
                ui.onNotice("info", profileNotice.trim());
            } else {
                console.log(profileNotice);
            }
        }

        for (const step of selected) {
            if (options?.abortSignal?.aborted) {
                await finalizePlanSession(`Interrupted before step: ${step.title}`, "interrupted", {
                    ok: false,
                    aborted: true,
                });
                executor.discardChanges();
                ui.onAssistantDone({ finishReason: "abort" });
                return;
            }

            if (ui.mode === "enhanced") {
                ui.onNotice("info", `Step: ${step.title}`);
            } else {
                console.log(chalk.bold(`\nStep: ${step.title}\n`));
            }

            const agent = new ToolLoopAgent({
                model,
                stopWhen: stepCountIs(50),
                instructions,
                tools,
                experimental_repairToolCall: createToolCallRepairHandler(),
            });

            const stepInput: string | ChatTurnMessage[] = conversation
                ? [...(promptContext?.messages.slice(0, -1) ?? []), { role: "user", content: stepPrompt(plan.goal, step) }]
                : stepPrompt(plan.goal, step);

            try {
                const r = await withAiRetry(
                    () =>
                        ui.runSpinnerTask(
                            {
                                message: `Executing: ${step.title}`,
                                doneMessage: "done",
                                failMessage: "failed",
                            },
                            (ctx) =>
                                streamAgentCall(agent, stepInput, ctx, {
                                    showReasoning,
                                    resolvedConfig,
                                    abortSignal: options?.abortSignal,
                                    ui,
                                    onToolStart: (name, args) => goalCoordinator.onToolStart(name, args),
                                    onToolResult: (name, ok) => goalCoordinator.onToolResult(name, ok),
                                }),
                        ),
                    `Step "${step.title}" hit a provider error.`,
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

                if (r.trim()) {
                    lastResponse = r.trim();
                    if (!conversation) recordAgentMessage(sessionId, lastResponse);
                }
            } catch (error) {
                if (options?.abortSignal?.aborted) {
                    await finalizePlanSession(`Interrupted during step: ${step.title}`, "interrupted", {
                        ok: false,
                        aborted: true,
                    });
                    executor.discardChanges();
                    ui.onAssistantDone({ finishReason: "abort" });
                    return;
                }

                logAndContinue("plan", error, {
                    phase: "execute-step",
                    stepTitle: step.title,
                    sessionId,
                });
                const retry = await ui.suspendForExternalPrompt(() =>
                    promptToRetryAiCall(
                        `Step "${step.title}" hit a provider error.`,
                        error,
                    ),
                );
                if (retry) {
                    try {
                        const r = await ui.runSpinnerTask(
                            {
                                message: `Executing: ${step.title}`,
                                doneMessage: "done",
                                failMessage: "failed",
                            },
                            (ctx) =>
                                streamAgentCall(agent, stepInput, ctx, {
                                    showReasoning,
                                    resolvedConfig,
                                    abortSignal: options?.abortSignal,
                                    ui,
                                    onToolStart: (name, args) => goalCoordinator.onToolStart(name, args),
                                    onToolResult: (name, ok) => goalCoordinator.onToolResult(name, ok),
                                }),
                        );
                        if (r.trim()) {
                            lastResponse = r.trim();
                            if (!conversation) recordAgentMessage(sessionId, lastResponse);
                        }
                        continue;
                    } catch (finalErr) {
                        logAndContinue("plan", finalErr, {
                            phase: "manual-retry-step",
                            stepTitle: step.title,
                            sessionId,
                        });
                    }
                }
                await finalizePlanSession(`Stopped during step: ${step.title}`, "interrupted", {
                    ok: false,
                    errorNote: error instanceof Error ? error.message : String(error),
                });
                executor.discardChanges();
                ui.onAssistantDone({ finishReason: "error" });
                return;
            }
        }

        if (options?.abortSignal?.aborted) {
            await finalizePlanSession(lastResponse || "Interrupted by user.", "interrupted", {
                ok: false,
                aborted: true,
            });
            executor.discardChanges();
            ui.onAssistantDone({ finishReason: "abort" });
            return;
        }

        ui.onAssistantDone();

        const pendingMutations = tracker.getPendingMutations();
        if (ui.mode === "enhanced" && pendingMutations.length === 0) {
            await finalizePlanSession(
                lastResponse || `Plan executed with ${selected.length} step(s).`,
                "completed",
            );
            executor.discardChanges();
            return;
        }

        goalCoordinator.onApprovalPaused(true);
        let ok = false;
        try {
            ok = await ui.requestDiffApproval({
                tracker,
                pending: pendingMutations,
            });
        } finally {
            goalCoordinator.onApprovalPaused(false, !ok && pendingMutations.length > 0);
        }

        if (!ok) {
            await finalizePlanSession(
                lastResponse || "Plan execution cancelled",
                "completed",
                pendingMutations.length > 0 ? { ok: false, errorNote: "Staged changes rejected" } : undefined,
            );
            executor.discardChanges();
            return;
        }

        await ui.runSpinnerTask(
            {
                message: "Applying approved changes...",
                doneMessage: "all changes applied",
                failMessage: "some operations failed",
            },
            async () => {
                const { errors } = executor.applyApprovedFromTracker();
                if (errors.length) {
                    logAndContinue("plan", new Error("Some apply operations failed"), {
                        phase: "apply-changes",
                        sessionId,
                        errorCount: errors.length,
                        errors,
                    });
                    if (ui.mode === "enhanced") {
                        for (const e of errors) ui.onNotice("error", e);
                    } else {
                        console.log(chalk.red("\nSome operations reported errors:\n"));
                        for (const e of errors) console.log(chalk.red(`  - ${e}`));
                    }
                } else if (ui.mode === "enhanced") {
                    ui.onNotice("success", "Applied approved changes.");
                } else {
                    console.log(chalk.green("\nApplied.\n"));
                }
            },
        );

        await finalizePlanSession(
            lastResponse || `Plan executed with ${selected.length} step(s).`,
            "completed",
        );
        executor.discardChanges();
    } finally {
        await BrowserService.getInstance().shutdown();
        await McpProxyManager.getInstance().shutdown();
        flushSessionStore();
    }
}
