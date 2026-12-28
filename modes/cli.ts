import chalk from "chalk";
import { select, text, isCancel } from "@clack/prompts";
import { runAgentMode } from "./agent/orchestrator";
import { runAskMode } from "./ask/orchestrator";
import { runPlanMode } from "./plan/orchestrator";
import { runMultiAgentMode } from "./multi/orchestrator";
import { runAutoMode } from "./auto";
import { InteractiveSessionMemory } from "../session/conversation-memory.ts";
import { consumePendingResumeSessionId } from "../session/runtime-flags.ts";
import { executeSlashCommand } from "../tui/commands/registry.ts";
import type { InteractionModeName, UiSessionCarryover } from "../tui/ui-adapter.ts";
import { getUiAdapter } from "../tui/ui-manager.ts";

export async function runCliMode(options?: {
    carryover?: UiSessionCarryover;
}): Promise<"back" | "switch-enhanced"> {
    const ownedLocally = !options?.carryover?.conversation;
    let activeMode: InteractionModeName = options?.carryover?.mode ?? "agent";
    let conversation =
        options?.carryover?.conversation ??
        InteractiveSessionMemory.startOrResume({
            workspacePath: process.cwd(),
            mode: activeMode,
            resumeSessionId: options?.carryover?.sessionId ?? consumePendingResumeSessionId(),
        });
    let sessionId: string = conversation.getSessionId();
    getUiAdapter().setConversation?.(conversation);

    try {
        while (true) {
            const mode = await select({
                message: "Choose CLI mode:",
                options: [
                    { value: "auto", label: "Auto Mode", hint: "Smart intent routing" },
                    { value: "agent", label: "Agent Mode", hint: "Autonomous coding & browser" },
                    { value: "plan", label: "Plan Mode", hint: "Step-by-step plan & execute" },
                    { value: "ask", label: "Ask Mode", hint: "Read-only codebase Q&A" },
                    { value: "multi", label: "Multi-Agent Mode", hint: "Coordinated agent team" },
                    { value: "slash", label: "Slash Command", hint: "/goal, /status, /memory, /ui, /help" },
                    { value: "enhanced", label: "Switch to Enhanced TUI", hint: "Anchored command box + live sidebar" },
                    { value: "back", label: " <- Back to main menu" },
                ],
            });
            if (isCancel(mode) || mode === "back") {
                if (ownedLocally) conversation.finish("completed");
                return "back";
            }

            if (mode === "enhanced") {
                getUiAdapter().setConversation?.(conversation);
                return "switch-enhanced";
            }

            if (mode === "slash") {
                const cmdInput = await text({
                    message: "Enter slash command (or /help):",
                    placeholder: "/help",
                });
                if (isCancel(cmdInput) || !cmdInput.trim()) continue;
                const ui = getUiAdapter();
                let switchRequested = false;
                const res = await executeSlashCommand(cmdInput.trim(), {
                    workspacePath: process.cwd(),
                    sessionId,
                    conversation,
                    onSessionChanged: (next) => {
                        conversation = next;
                        sessionId = next.getSessionId();
                        ui.setConversation?.(next);
                    },
                    mode: activeMode,
                    setMode: (m) => {
                        activeMode = m;
                        conversation.setMode(m);
                    },
                    uiAdapter: ui,
                    switchUi: async (target) => {
                        if (target === "enhanced" || (!target && ui.mode === "legacy")) {
                            switchRequested = true;
                        }
                    },
                    emit: (level, msg) => {
                        if (level === "error") console.log(chalk.red(msg));
                        else if (level === "warn") console.log(chalk.yellow(msg));
                        else if (level === "success") console.log(chalk.green(msg));
                        else console.log(msg);
                    },
                });
                if (res.shouldExit) {
                    if (ownedLocally) conversation.finish("completed");
                    return "back";
                }
                if (switchRequested) {
                    ui.setConversation?.(conversation);
                    return "switch-enhanced";
                }
                continue;
            }

            const runOpts = { resumeSessionId: sessionId, conversation };
            if (mode === "auto") {
                activeMode = "auto";
                await runAutoMode(undefined, runOpts);
            } else if (mode === "agent") {
                activeMode = "agent";
                await runAgentMode(undefined, runOpts);
            } else if (mode === "plan") {
                activeMode = "plan";
                await runPlanMode(undefined, runOpts);
            } else if (mode === "ask") {
                activeMode = "ask";
                await runAskMode(undefined, runOpts);
            } else if (mode === "multi") {
                activeMode = "multi";
                await runMultiAgentMode(undefined, runOpts);
            } else {
                console.log(chalk.yellow("\n This mode is not implemented yet. \n"));
            }

            sessionId = conversation.getSessionId();
            getUiAdapter().setConversation?.(conversation);
        }
    } catch (err) {
        if (ownedLocally) conversation.finish("interrupted");
        throw err;
    }
}
