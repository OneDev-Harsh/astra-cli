import { text } from "@clack/prompts";
import { generateText } from "ai";
import chalk from "chalk";
import { getAgentModel } from "../ai";
import { runAgentMode } from "./agent/orchestrator";
import { runAskMode } from "./ask/orchestrator";
import { runPlanMode } from "./plan/orchestrator";
import { runMultiAgentMode } from "./multi/orchestrator";
import { beginSession, endSession } from "../session";
import { ActionTracker } from "./agent/action-tracker";
import type { ModeExecutionOptions } from "../tui/ui-adapter.ts";
import { detectCurrentUiModelInfo, getUiAdapter } from "../tui/ui-manager.ts";
import { isBrowserAutomationRequest, isDocumentMutationRequest, isDocumentRequest } from "./stream-helpers.ts";

// Speed optimization: Local fast-path keyword evaluation rules
export function getFastPathIntent(goal: string): "agent" | "ask" | "plan" | "multi" | null {
    const clean = goal.toLowerCase().trim();

    if (isDocumentRequest(goal)) {
        return isDocumentMutationRequest(goal) ? "agent" : "ask";
    }

    if (
        isBrowserAutomationRequest(goal) &&
        !/^(what\s+(?:is|are)|how\s+(?:do|does)|explain|why\b)/i.test(clean)
    ) {
        return "agent";
    }

    // Explicit ask indicators (questions, descriptions, explanations)
    if (/^(what|how|why|explain|tell me|who|where|is there|can you explain)/i.test(clean)) return "ask";
    if (clean.endsWith('?')) return "ask";

    // Explicit planning layout/checklist indicators
    if (/^(plan|checklist|architecture|design|layout|steps to|roadmap|structure for)/i.test(clean)) return "plan";

    // Explicit multi-agent swarm configurations
    if (/^(swarm|multi-agent|pipeline|concurrent|workers|agents|team of)/i.test(clean)) return "multi";

    // Explicit execution/file edits
    if (/^(fix|modify|delete|refactor|write|create|run|build|test|add to)/i.test(clean)) return "agent";

    return null; // Fallback to LLM if ambiguous
}

export async function runAutoMode(preCapturedGoal?: string, options?: ModeExecutionOptions) {
    const ui = options?.ui ?? getUiAdapter();
    ui.setMode("auto");
    ui.setModelInfo(detectCurrentUiModelInfo());

    if (ui.mode === "legacy") {
        if (!preCapturedGoal) console.log(chalk.bold("\n  ✨ Auto-Routing Session\n"));
        else console.log();
    }

    const goal = preCapturedGoal ?? await ui.suspendForExternalPrompt(() =>
        text({
            message: "What would you like to do?",
            placeholder: "Type anything (e.g., 'fix the bug in store.ts' or 'explain how this app works')...",
        }),
    );

    if (!goal || typeof goal !== "string" || !goal.trim()) return;

    const trimmedGoal = goal.trim();

    const conversation = options?.conversation;

    // 1. Initialize and register the "auto" session in standalone mode (interactive reuses conversation)
    const standaloneSession = conversation
        ? null
        : beginSession({
              workspacePath: process.cwd(),
              mode: "auto",
              goal: trimmedGoal,
              resumeSessionId: options?.resumeSessionId,
          });

    const autoTracker = new ActionTracker();
    let routedMode: "agent" | "ask" | "plan" | "multi" = "agent";

    try {
        // Fast-path evaluation execution before displaying spin elements
        const fastIntent = getFastPathIntent(trimmedGoal);

        if (fastIntent) {
            routedMode = fastIntent;
        } else {
            // Only trigger spinner and network call if local regex fails
            routedMode = await ui.runSpinnerTask(
                {
                    message: "Analysing request intent...",
                    hideTime: false,
                },
                async () => {
                    const model = await getAgentModel();
                    const workingContext = conversation?.buildWorkingSetBlock(80) ?? "";
                    const result = await generateText({
                        model,
                        temperature: 0,
                        abortSignal: options?.abortSignal,
                        prompt: [
                            "Classify this developer workflow request into exactly one word: ask, plan, multi, agent.",
                            "- ask: Questions, code explanations, conceptual help (no file edits).",
                            "- plan: Architectural designs, checklists, step-by-step roadmaps.",
                            "- multi: Multi-agent swarms or concurrent pipeline configurations.",
                            "- agent: Modifying/writing files, refactoring code, creating/changing artifacts, follow-up modifications, or terminal actions.",
                            workingContext ? `\nActive Context:\n${workingContext}` : "",
                            `Request: "${trimmedGoal}"`,
                            "Output single word choice only (no punctuation/markdown):"
                        ]
                            .filter(Boolean)
                            .join("\n"),
                    } as any);

                    const rawWord = result.text.trim().toLowerCase();
                    if (["ask", "plan", "multi", "agent"].includes(rawWord)) {
                        return rawWord as "agent" | "ask" | "plan" | "multi";
                    }
                    const tokenMatch = rawWord.match(/\b(ask|plan|multi|agent)\b/);
                    if (tokenMatch) {
                        return tokenMatch[1] as "agent" | "ask" | "plan" | "multi";
                    }
                    return "agent";
                }
            );
        }
    } catch {
        routedMode = "agent";
    }

    // 2. Finalize standalone auto router log
    if (standaloneSession) {
        await endSession(
            standaloneSession.entry.id,
            autoTracker,
            `Auto-router successfully mapped intent to down-stream [${routedMode}] engine.`
        );
    }

    const routedOpts: ModeExecutionOptions = {
        ui,
        abortSignal: options?.abortSignal,
        resumeSessionId: options?.resumeSessionId,
        conversation,
        goalSettleMs: options?.goalSettleMs,
    };

    // 3. Execute the target handler, forwarding the pre-captured prompt input string
    if (routedMode === "agent") {
        await runAgentMode(trimmedGoal, routedOpts);
    } else if (routedMode === "ask") {
        await runAskMode(trimmedGoal, routedOpts);
    } else if (routedMode === "plan") {
        await runPlanMode(trimmedGoal, routedOpts);
    } else if (routedMode === "multi") {
        await runMultiAgentMode(trimmedGoal, routedOpts);
    }
}
