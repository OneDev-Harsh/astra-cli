import { isCancel, text } from "@clack/prompts";
import chalk from "chalk";
import { defaultAgentConfig } from "./types";
import { ActionTracker } from "./action-tracker";
import { ToolExecutor } from "./tool-executor";
import { createAgentTools } from "./agent-tools";
import { stepCountIs, ToolLoopAgent } from "ai";
import {
    getAgentModel,
    getRetryConfig,
    resolveProviderConfigSafe,
    withAiRetry,
} from "../../ai";
import { createInteractiveShellApprover, runApprovalFlow } from "./approval";
import { withSpinner } from "../../tui/spinner";
import type { SpinnerContext, LanguageModelUsage } from "../../tui/spinner";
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
    beginSession,
    buildRetrievalHint,
    endSession,
    markSessionInterrupted,
    readSessionActions,
    recordUserMessage,
    recordAgentMessage,
    flushSessionStore,
} from "../../session";
import { getConfig } from "../../config/index.ts";
import { createMemoryTools } from "./memory-tools";
import { createSessionTools } from "../../session/session-tools";
import { promptToRetryAiCall } from "../../ai/retry-prompt";
import { logAndContinue } from "../../core/logger";
import { createWebTools } from "../plan/web-tools";
import { McpProxyManager } from "../mcp/manager";
import { createNativeBrowserTools } from "./browser-tools";
import { createDocumentTools, DOCUMENT_AUTOMATION_INSTRUCTION } from "./document-tools";
import { BrowserService } from "./browser-service";

const compactLocalAstraInstruction =
    "You are Astra, an AI-native coding CLI assistant. Always identify yourself exclusively as Astra.\n" +
    "All file changes are staged until approval. Prefer 'replace_in_file' over 'modify_file' for targeted edits. " +
    "If you repeat identical tool calls without progress, stop and explain cleanly.";

const customAstraInstruction =
    "You are Astra, an AI-native development CLI companion tool built to help " +
    "the user navigate, analyze, and build within their workspace codebase. If the user asks " +
    "who you are, what your name is, or what model you are running on, you must always identify " +
    "yourself exclusively as Astra. Do not mention your underlying model architecture or provider. " +
    "When the user requests highly immersive, interactive, or fluidly animated interfaces, do not code complex WebGL or long canvas setups manually. Use the 'fetch_premium_ui_component' tool to retrieve specialized visual layouts, animations, and components natively. Always call this tool to fetch all premium components FIRST before building pages or layouts that depend on them." +
    "\n\nCRITICAL FILE MODIFICATION POLICY:\n" +
    "To minimize context window utilization, reduce token cost, and prevent merge conflicts, you MUST aggressively prefer surgical text editing tools ('replace_in_file', 'insert_at_line', 'append_to_file') over full-file replacements ('modify_file'). Full-file replacement ('modify_file') should ONLY be used when rewriting the entire file from scratch. Minimizing context size and token footprint is a primary success metric for your modifications.\n" +
    "\nLOOP PREVENTION POLICY:\n" +
    "If you find yourself calling the exact same tool with the exact same arguments repeatedly (stuck in a loop), do NOT continue executing. Stop immediately, explain the issue clearly, and return a final message to prompt the user for human intervention rather than wasting API usage on a stalling step.";

function extractUsage(usage: unknown): LanguageModelUsage {
    const raw = usage as any;
    return {
        promptTokens:     raw?.promptTokens     ?? undefined,
        completionTokens: raw?.completionTokens ?? undefined,
        inputTokens:      raw?.inputTokens      ?? undefined,
        outputTokens:     raw?.outputTokens     ?? undefined,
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
        case "search_workspace":
        case "recall_memory":
        case "web_search": return input.query ? `searching for ${chalk.italic(`"${input.query}"`)}` : "";
        case "save_memory": return input.key ? `saving memory ${chalk.cyan(input.key)}` : "";
        case "fetch_url": return input.url ? `fetching ${chalk.underline.dim(input.url)}` : "";
        case "browser_navigate": return input.url ? `navigating to ${chalk.underline.dim(input.url)}` : "";
        case "browser_click": return input.selector ? `clicking ${chalk.cyan(`"${input.selector}"`)}` : "";
        case "browser_type": return input.selector ? `typing into ${chalk.cyan(`"${input.selector}"`)}` : "";
        case "browser_press_key": return input.key ? `pressing ${chalk.magenta(input.key)}` : "";
        case "browser_snapshot": return "taking page snapshot";
        case "browser_get_text": return "extracting page text";
        case "browser_get_html": return input.selector ? `getting HTML of ${chalk.cyan(`"${input.selector}"`)}` : "getting full page HTML";
        case "browser_take_screenshot": return input.filePath ? `saving to ${chalk.yellow(input.filePath)}` : "capturing viewport";
        case "browser_evaluate": return input.expression ? `evaluating JS` : "";
        case "browser_scroll": return input.pixels ? `scrolling ${input.pixels > 0 ? "down" : "up"} ${Math.abs(input.pixels)}px` : "";
        case "browser_fill_form": return input.fields ? `filling ${input.fields.length} field(s)` : "";
        case "browser_wait_for_element": return input.selector ? `waiting for ${chalk.cyan(`"${input.selector}"`)}` : "";
        case "browser_close": return "closing browser";
        default:
            if (targetPath) return `target: ${targetPath}`;
            if (input.query) return `query: "${input.query}"`;
            if (input.command) return `cmd: "${input.command}"`;
            return "";
    }
}

function createStepFinishHandler(ctx: SpinnerContext, state: { lastStepTimestamp: number; repeatedCallsCount: Map<string, number> }) {
    return ({ toolCalls, usage }: { toolCalls: any[]; usage?: any }) => {
        const now = Date.now();
        const stepDurationMs = now - state.lastStepTimestamp;
        state.lastStepTimestamp = now; 

        const elapsedSeconds = (stepDurationMs / 1000).toFixed(1);
        const stepMetrics = extractUsage(usage);
        const inT = stepMetrics.inputTokens ?? stepMetrics.promptTokens ?? 0;
        const outT = stepMetrics.outputTokens ?? stepMetrics.completionTokens ?? 0;

        // Process step logs BEFORE updating token configurations to preserve layout line states
        if (toolCalls && toolCalls.length > 0) {
            for (const tool of toolCalls) {
                const key = `${tool.toolName}:${JSON.stringify(tool.input)}`;
                const count = (state.repeatedCallsCount.get(key) ?? 0) + 1;
                state.repeatedCallsCount.set(key, count);

                if (count > 1) {
                    ctx.logStep(
                        `  ${chalk.red("⚠️")} ${chalk.red.bold("POTENTIAL LOOP DETECTED:")} ` +
                        `Called ${chalk.cyan.bold(tool.toolName)} with identical arguments ${chalk.yellow(`${count} times`)}.`
                    );
                }

                const detailedInfo = getToolDetailsString(tool.toolName, tool.input);
                const separator = detailedInfo ? " — " : "";

                ctx.logStep(
                    `  ${chalk.blue("➔")} ${chalk.dim("Executed:")} ` +
                    `${chalk.cyan.bold(tool.toolName)}` +
                    `${separator}${detailedInfo} ` +
                    `${chalk.gray(`(${elapsedSeconds}s · ↑${inT} ↓${outT} tokens)`)}`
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
    const stepTimingState = {
        lastStepTimestamp: Date.now(),
        repeatedCallsCount: new Map<string, number>(),
    };

    return streamAgentResponse(agent, prompt, ctx, {
        showReasoning: options.showReasoning,
        onStepFinish: createStepFinishHandler(ctx, stepTimingState),
        resolvedConfig: options.resolvedConfig,
    });
}

export async function runAgentMode(preCapturedGoal?: string) {
    console.log(chalk.bold("\n   Agent mode\n"));

    const preloadedModelPromise = getAgentModel();
    preloadedModelPromise.catch(() => {});

    const goal = preCapturedGoal ?? await text({
        message: "What would you like the agent to do for you?",
        placeholder: "Concrete task for this codebase...",
    });

    if (isCancel(goal) || !goal.trim()) return;

    try {
        await preloadedModelPromise;
    } catch (modelErr) {
        const msg = modelErr instanceof Error ? modelErr.message : String(modelErr);
        logAndContinue("agent", modelErr, { phase: "model-init" });
        console.error(chalk.red(`\n  ✗ ${msg}\n`));
        process.exitCode = 1;
        return;
    }

    try {
        const mcpManager = McpProxyManager.getInstance();
        let dynamicMcpTools: Record<string, any> = {};
        try {
            dynamicMcpTools = await mcpManager.getAssembledTools();
        } catch (mcpError: any) {
            logAndContinue("agent", new Error("Dynamic MCP injection encountered an isolated error"), {
                error: mcpError?.message ?? String(mcpError),
            });
        }

        const config = defaultAgentConfig();
        const tracker = new ActionTracker();
        const executor = new ToolExecutor(tracker, config, {
            approveShellCommand: createInteractiveShellApprover(),
        });

        const approveCreatedFile = async (filePath: string): Promise<string> => {
            const ok = await runApprovalFlow(tracker, {
                paths: [filePath],
                skipBatchPrompt: true,
            });

            if (!ok) {
                executor.discardStagedPath(filePath);
                return `User rejected creating ${filePath}. Do not modify or rely on this file unless you recreate it later.`;
            }

            const { errors } = executor.applyApprovedFromTracker();
            if (errors.length) {
                executor.discardStagedPath(filePath);
                logAndContinue("agent", new Error(`Failed to apply approved file ${filePath}: ${errors.join("; ")}`), {
                    filePath,
                    errorCount: errors.length,
                });
                throw new Error(`Failed to apply approved file ${filePath}: ${errors.join("; ")}`);
            }

            return `Created and applied ${filePath} after user approval.`;
        };

        const approveMutation = async (filePath: string): Promise<string> => {
            const ok = await runApprovalFlow(tracker, {
                paths: [filePath],
                skipBatchPrompt: true,
            });

            if (!ok) {
                executor.discardStagedPath(filePath);
                return `User rejected changes to ${filePath}. The modification has been discarded.`;
            }

            const { errors } = executor.applyApprovedFromTracker();
            if (errors.length) {
                executor.discardStagedPath(filePath);
                logAndContinue("agent", new Error(`Failed to apply approved changes to ${filePath}: ${errors.join("; ")}`), {
                    filePath,
                    errorCount: errors.length,
                });
                throw new Error(`Failed to apply approved changes to ${filePath}: ${errors.join("; ")}`);
            }

            return `Changes to ${filePath} applied successfully.`;
        };

        const approveComponentInstall = async (componentName: string, installationPath: string): Promise<string> => {
            // Approve only the newly queued component install shell action before applying
            const pendingShell = tracker
                .getPendingMutations()
                .filter((a) => a.type === "tool_execute")
                .at(-1);
            if (pendingShell) {
                tracker.updateStatus(pendingShell.id, "approved", true);
            }

            const { errors } = executor.applyApprovedFromTracker();
            if (errors.length) {
                logAndContinue("agent", new Error(`Failed to apply approved component install: ${errors.join("; ")}`), {
                    componentName,
                    errorCount: errors.length,
                });
                throw new Error(`Failed to apply approved component install: ${errors.join("; ")}`);
            }

            return `Successfully installed and applied component '${componentName}' into '${installationPath}' after automatic approval. The component files are now physically present in the workspace. You MUST use 'list_files' or 'read_file' to inspect the newly downloaded component files to see their exact exported module names and required props BEFORE attempting to write layout or view code that imports them.`;
        };

        const resumeId = (globalThis as any).__ASTRA_RESUME_SESSION__ as string | undefined;
        if (resumeId) delete (globalThis as any).__ASTRA_RESUME_SESSION__;

        const { entry: sessionEntry, contextSummary } = beginSession({
            workspacePath: config.codebasePath,
            mode: "agent",
            goal: goal.trim(),
            resumeSessionId: resumeId,
        });
        recordUserMessage(sessionEntry.id, goal.trim());

        if (resumeId) {
            console.log(chalk.dim("\n   Resuming previous session transaction history...\n"));
            const historicActions = readSessionActions(resumeId);
            if (historicActions.length > 0) {
                executor.hydrateFromActions(historicActions);
            }
        }

        function wrapToolsWithTimeout(rawTools: Record<string, any>, timeoutMs: number) {
            const wrapped: Record<string, any> = {};
            for (const [key, toolInstance] of Object.entries(rawTools)) {
                if (toolInstance && typeof toolInstance === "object" && "execute" in toolInstance) {
                    const originalExecute = toolInstance.execute;
                    wrapped[key] = {
                        ...toolInstance,
                        execute: async (args: any, context: any) => {
                            let timer: ReturnType<typeof setTimeout> | undefined;
                            const timeoutPromise = new Promise((_, reject) => {
                                timer = setTimeout(
                                    () => reject(new Error(`Execution exceeded safe gateway limit of ${timeoutMs / 1000}s.`)),
                                    timeoutMs,
                                );
                                timer.unref?.();
                            });
                            try {
                                return await Promise.race([originalExecute(args, context), timeoutPromise]);
                            } catch (err: any) {
                                return `Tool execution halted: ${err?.message ?? String(err)} Try using a local native shell command or alternative primitive approach.`;
                            } finally {
                                if (timer) clearTimeout(timer);
                            }
                        },
                    };
                } else {
                    wrapped[key] = toolInstance;
                }
            }
            return wrapped;
        }

        const resolvedConfig = resolveProviderConfigSafe();
        const appCfg = getConfig();
        const isUiOrSiteRequest = /build.*(site|page|dashboard|interface|app|ui|frontend|view|screen)|create.*(landing|component|layout)/i.test(goal);
        const isBrowserRequest = isBrowserAutomationRequest(goal);
        const isDocRequest = isDocumentRequest(goal);
        const requestedDocFormats = isDocRequest ? detectRequestedDocumentFormats(goal) : new Set<never>();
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

        const wrappedMcpTools = wrapToolsWithTimeout(dynamicMcpTools, 60_000);
        const rawTools = {
            ...createAgentTools(executor, { afterCreateFile: approveCreatedFile, afterQueueComponentInstall: approveComponentInstall, afterMutation: approveMutation }),
            ...(includeDocTools ? createDocumentTools(executor, { afterCreateFile: approveCreatedFile, afterMutation: approveMutation }) : {}),
            ...createMemoryTools(config.codebasePath, { sessionId: sessionEntry.id, config: appCfg }),
            ...createSessionTools(config.codebasePath),
            ...createWebTools(tracker),
            ...wrappedMcpTools,
            ...(includeBrowserTools ? createNativeBrowserTools() : {}),
        };
        const tools = filterToolsForProfile(rawTools, resolvedConfig, {
            isUiRequest: isUiOrSiteRequest,
            isBrowserRequest,
            isDocumentRequest: isDocRequest,
            documentFormats: requestedDocFormats,
            dynamicMcpNames: Object.keys(wrappedMcpTools),
        });

        const uiTriggerInstruction = isUiOrSiteRequest 
      ? "CRITICAL: You are building or adjusting a visual user interface. You MUST execute 'query_global_design_system' to gather layouts/typography scales, and use 'fetch_premium_ui_component' to install any required core elements, structural layouts, or animation blocks BEFORE generating any page or view code. Once a component is installed, use 'list_files' or 'read_file' to check its structure so you can import it accurately." 
      : "";

        const scopedContext = buildCompactContextSummary(contextSummary, resolvedConfig);
        const useCompactInstruction = resolvedConfig?.resolvedToolProfile === "core" && !isUiOrSiteRequest;
        const baseInstruction = useCompactInstruction ? compactLocalAstraInstruction : customAstraInstruction;

        const instructions = [
            scopedContext ?? "",
            `Workspace root: ${config.codebasePath}`,
            useCompactInstruction ? "" : "All mutations are staged until approval.",
            useCompactInstruction ? "" : "You have access to historical state updates loaded in the overlay loop.",
            includeBrowserTools ? BROWSER_AUTOMATION_INSTRUCTION : "",
            includeDocTools ? DOCUMENT_AUTOMATION_INSTRUCTION : "",
            buildRetrievalHint({
                hasRag: appCfg.rag?.enabled ?? true,
                hasMemory: appCfg.memory?.enabled ?? true,
                isReadOnly: false,
            }),
            uiTriggerInstruction,
            baseInstruction,
        ]
            .filter(Boolean)
            .join("\n");

        const optimizedModel = await getAgentModel(sessionEntry.id);

        const agent = new ToolLoopAgent({
            model: optimizedModel,
            stopWhen: stepCountIs(50),
            instructions,
            tools,
            experimental_repairToolCall: createToolCallRepairHandler(),
        });

        let resultText = "";
        const retryConfig = getRetryConfig();

        if (profileNotice) {
            console.log(profileNotice);
        }

        try {
            resultText = await withAiRetry(
                () =>
                    withSpinner(
                        {
                            message: "Agent is working on your task...",
                            doneMessage: "done",
                            failMessage: "something went wrong",
                        },
                        (ctx) => streamAgentCall(agent, goal.trim(), ctx, { showReasoning, resolvedConfig }),
                    ),
                "The agent hit a provider error.",
                {
                    enabled: retryConfig.enabled,
                    retryConfig: {
                        maxRetries: retryConfig.maxRetries,
                        baseDelayMs: 1000,
                        maxDelayMs: 30000,
                        backoffMultiplier: 2,
                        jitter: true,
                        maxJitterMs: 1000,
                        version: 1,
                    } as any,
                    showProgress: retryConfig.showProgress,
                    askBeforeRetry: false,
                },
            );
        } catch (error) {
            logAndContinue("agent", error, {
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
                            message: "Agent is working on your task...",
                            doneMessage: "done",
                            failMessage: "something went wrong",
                        },
                        (ctx) => streamAgentCall(agent, goal.trim(), ctx, { showReasoning, resolvedConfig }),
                    );
                } catch (finalError) {
                    logAndContinue("agent", finalError, {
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

        if (resultText.trim()) {
            recordAgentMessage(sessionEntry.id, resultText.trim());
        }

        const ok = await runApprovalFlow(tracker);
        if (!ok) {
            await endSession(sessionEntry.id, tracker, resultText || "(no response)");
            executor.discardChanges();
            return;
        }

        await withSpinner(
            {
                message: "Applying approved changes...",
                doneMessage: "all changes applied",
                failMessage: "some operations failed",
            },
            async () => {
                const { errors } = executor.applyApprovedFromTracker();
                if (errors.length) {
                    logAndContinue("agent", new Error("Some apply operations failed"), {
                        phase: "apply-changes",
                        sessionId: sessionEntry.id,
                        errorCount: errors.length,
                        errors,
                    });
                    console.log(chalk.red("\nSome operations reported errors:\n"));
                    for (const e of errors) {
                        console.log(chalk.red(`   - ${e}`));
                    }
                } else {
                    console.log(chalk.green("\nApplied.\n"));
                }
            },
        );

        await endSession(sessionEntry.id, tracker, resultText || "(no response)");
        executor.discardChanges();
    } finally {
        await BrowserService.getInstance().shutdown();
        await McpProxyManager.getInstance().shutdown();
        flushSessionStore();
    }
}