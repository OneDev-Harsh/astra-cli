import { describe, expect, test } from "bun:test";
import { WorkflowBuilder } from "./workflow-builder";
import { MultiAgentOrchestrator } from "./multi-agent-orchestrator";
import type { MultiAgentWorkflow } from "./types";

describe("Multi-Agent WorkflowBuilder & Orchestrator", () => {
    test("WorkflowBuilder.validateWorkflow preserves strategy and detects DAG cycles", () => {
        const cyclic: MultiAgentWorkflow = {
            id: "wf_cycle",
            goal: "Test cycle detection",
            initialPrompt: "Test",
            createdAt: new Date(),
            updatedAt: new Date(),
            strategy: { type: "dag", config: { failureMode: "fail-fast" } },
            agents: [
                { id: "a", role: "researcher", name: "A", description: "A", maxSteps: 5, tools: ["read_file"], dependsOn: ["b"] },
                { id: "b", role: "implementer", name: "B", description: "B", maxSteps: 5, tools: ["read_file"], dependsOn: ["a"] },
            ],
        };

        const res = WorkflowBuilder.validateWorkflow(cyclic);
        expect(res.isValid).toBe(false);
        expect(res.errors.some((e) => e.includes("cycle"))).toBe(true);
    });

    test("WorkflowBuilder.validateWorkflow enforces hierarchical coordinator requirement", () => {
        const wf: MultiAgentWorkflow = {
            id: "wf_hier",
            goal: "Test hierarchical validation",
            initialPrompt: "Test",
            createdAt: new Date(),
            updatedAt: new Date(),
            strategy: { type: "hierarchical", config: { failureMode: "fail-fast" } },
            agents: [
                { id: "r", role: "researcher", name: "R", description: "R", maxSteps: 5, tools: ["read_file"] },
            ],
        };

        const res = WorkflowBuilder.validateWorkflow(wf);
        expect(res.isValid).toBe(false);
        expect(res.errors.some((e) => e.includes("coordinator"))).toBe(true);
    });

    test("MultiAgentOrchestrator marks failed agents as failed (not retrying) and skips DAG dependents", async () => {
        const wf = new WorkflowBuilder("wf_fail", "Test failure propagation")
            .addResearcher("step_1", "Step 1", "First step", { model: "invalid/model" })
            .addImplementer("step_2", "Step 2", "Dependent step", { dependsOn: ["step_1"], model: "invalid/model" })
            .withDagStrategy(2, 5000, { failureMode: "fail-at-end" })
            .withRetryOnFailure(1)
            .build();

        const orch = new MultiAgentOrchestrator(wf, { quiet: true });
        // Override _getModelForAgent indirectly by passing no API key or stubbing _executeAgent
        (orch as any)._executeAgent = async (cfg: any) => {
            const inst = (orch as any).poolManager.getAgent(cfg.id);
            (orch as any).poolManager.markAgentFailed(cfg.id);
            return {
                agentId: cfg.id,
                success: false,
                output: "",
                executedTools: [],
                messagesReceived: [],
                messagesSent: [],
                context: inst.context,
                error: new Error("simulated boom"),
                durationMs: 1,
                attemptNumber: 2,
            };
        };

        const state = await orch.execute();
        expect(state.status).toBe("failed");
        expect(state.pool.agents.get("step_1")?.status).toBe("failed");
        expect(state.pool.agents.get("step_2")?.status).toBe("skipped");
    });

    test("MultiAgentOrchestrator emits numeric duration on workflow:complete", async () => {
        const wf = new WorkflowBuilder("wf_ok", "Test success event")
            .addResearcher("step_1", "Step 1", "First step")
            .withSequentialStrategy()
            .build();

        const orch = new MultiAgentOrchestrator(wf, { quiet: true });
        (orch as any)._executeAgent = async (cfg: any) => {
            const inst = (orch as any).poolManager.getAgent(cfg.id);
            (orch as any).poolManager.deactivateAgent(cfg.id);
            return {
                agentId: cfg.id,
                success: true,
                output: "done",
                executedTools: [],
                messagesReceived: [],
                messagesSent: [],
                context: inst.context,
                durationMs: 5,
                attemptNumber: 1,
            };
        };

        const state = await orch.execute();
        const completeEvent = state.events.find((e) => e.type === "workflow:complete");
        expect(completeEvent).toBeDefined();
        expect(typeof completeEvent?.payload?.duration).toBe("number");
        expect(Number.isNaN(completeEvent?.payload?.duration)).toBe(false);
    });
});
