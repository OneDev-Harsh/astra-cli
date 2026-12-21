import chalk from "chalk";
import { select, isCancel } from "@clack/prompts";
import { runAgentMode } from "./agent/orchestrator";
import { runAskMode } from "./ask/orchestrator";
import { runPlanMode } from "./plan/orchestrator";
import { runMultiAgentMode } from "./multi/orchestrator";
import { runAutoMode } from "./auto";

export async function runCliMode() {
    while (true) {
        const mode = await select({
            message: "Choose CLI mode:",
            options: [
                { value: "auto", label: "Auto Mode", hint: "Smart intent routing" },
                { value: "agent", label: "Agent Mode", hint: "Autonomous coding & browser" },
                { value: "plan", label: "Plan Mode", hint: "Step-by-step plan & execute" },
                { value: "ask", label: "Ask Mode", hint: "Read-only codebase Q&A" },
                { value: "multi", label: "Multi-Agent Mode", hint: "Coordinated agent team" },
                { value: "back", label: " ⬅ Back to main menu" },
            ],
        });
        if (isCancel(mode) || mode === "back") return;

        if (mode === "auto") {
            await runAutoMode();
        } else if (mode === "agent") {
            await runAgentMode();
        } else if (mode === "plan") {
            await runPlanMode();
        } else if (mode === "ask") {
            await runAskMode();
        } else if (mode === "multi") {
            await runMultiAgentMode();
        } else {
            console.log(chalk.yellow("\n This mode is not implemented yet. \n"));
        }
    }
}
