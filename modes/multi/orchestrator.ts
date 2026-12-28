/**
 * Smart Multi-Agent Mode Integration
 *
 * This file integrates the multi-agent orchestration system into the main
 * application. It analyzes the goal text using an LLM to smartly choose
 * a template or dynamically craft a custom agent topology.
 */

import { text, isCancel, select, confirm, spinner } from "@clack/prompts";
import chalk from "chalk";
import { generateText, stepCountIs } from "ai";
import { getAgentModel } from "../../ai";
import { MultiAgentOrchestrator } from "./multi-agent-orchestrator";
import { WorkflowBuilder, WorkflowTemplates } from "./workflow-builder";
import type { MultiAgentWorkflow } from "./types";
import { groupPending } from "../agent/approval";
import { renderTerminalMarkdown } from "../../tui/terminal-md";
import { withSpinner } from "../../tui/spinner";
import type { ModeExecutionOptions, UiAdapter } from "../../tui/ui-adapter.ts";
import { detectCurrentUiModelInfo, getUiAdapter } from "../../tui/ui-manager.ts";
import type { ActionTracker } from "../agent/action-tracker";
import { logAndContinue } from "../../core/logger";
import { GoalLifecycleCoordinator, beginSession, endMultiSession, flushSessionStore } from "../../session";
import { McpProxyManager } from "../mcp/manager";

const TEMPLATE_CATALOG = [
  { id: "code_review", name: "Code Review", template: WorkflowTemplates.codeReviewWorkflow },
  { id: "feature_dev", name: "Feature Development", template: WorkflowTemplates.featureDevelopmentWorkflow },
  { id: "bug_fix", name: "Bug Fixing", template: WorkflowTemplates.bugFixingWorkflow },
  { id: "research", name: "Collaborative Research", template: WorkflowTemplates.collaborativeResearchWorkflow },
  { id: "security_audit", name: "Security Audit", template: WorkflowTemplates.securityAuditWorkflow },
  { id: "fullstack", name: "Full-Stack Feature", template: WorkflowTemplates.fullStackFeatureWorkflow },
];

// ─── Main Entry Point ──────────────────────────────────────────────────────

export async function runMultiAgentMode(
  preCapturedGoal?: string,
  options?: ModeExecutionOptions,
): Promise<void> {
  const ui = options?.ui ?? getUiAdapter();
  ui.setMode("multi");
  ui.setModelInfo(detectCurrentUiModelInfo());

  if (ui.mode === "legacy") {
    console.log(chalk.bold("\n👥 Multi-Agent Orchestration\n"));
  }

  const finalGoal =
    preCapturedGoal?.trim() ??
    (await ui.suspendForExternalPrompt(() =>
      text({
        message: "What complex operations workflow would you like to run?",
        placeholder: "e.g., 'Audit auth code security and patch the leaks'...",
      }),
    ));

  if (!finalGoal || isCancel(finalGoal) || !finalGoal.trim()) return;
  ui.onUserMessage(finalGoal.trim());

  let workflow: MultiAgentWorkflow | null = null;
  const decisionSpinner = ui.mode === "legacy" ? spinner() : null;
  decisionSpinner?.start("AI analyzing requirements and building optimal agent team topology...");

  try {
    const analysisResponse = await (ui.mode === "enhanced"
      ? ui.runSpinnerTask(
          { message: "Analyzing workflow topology...", hideTime: true },
          async () =>
            generateText({
              model: await getAgentModel(),
              stopWhen: stepCountIs(1),
              abortSignal: options?.abortSignal,
              prompt: [
                "You are an expert system architecture manager designing multi-agent software pipelines.",
                "Analyze the following user task goal, and decide the absolute best workflow setup.",
                "",
                `User Task Goal: "${finalGoal}"`,
                "",
                "Available Catalog Templates:",
                "- 'code_review': For reading existing code changes, analyzing style/vulnerabilities, and summarizing changes.",
                "- 'feature_dev': Core workflows needing planning, engineering implementation, and QA reviews.",
                "- 'bug_fix': Repair loops starting with debugging/diagnostics, code patch modifications, and testing cycles.",
                "- 'research': Broad reading, framework discoveries, or documentation analysis without writing active patches.",
                "- 'security_audit': Scanners running sweeps across directories feeding synthesis workflows.",
                "- 'fullstack': Complex tasks requiring layered architectures (Database models, APIs, and UI controls) executing in parallel blocks.",
                "",
                "Your task is to respond with a clean, unformatted JSON object containing instructions on how to structure the agent swarm.",
                "Format your response as a valid raw JSON matching EXACTLY one of these two configurations. Do not use markdown blocks.",
                "",
                "Option A: If a catalog template fits perfectly:",
                '{"decisionType": "template", "templateId": "feature_dev" | "bug_fix" | "code_review" | "research" | "security_audit" | "fullstack"}',
                "",
                "Option B: If the task is unique and requires a customized specialized agent group configuration:",
                "{",
                '  "decisionType": "custom",',
                '  "strategy": "sequential" | "parallel" | "hierarchical" | "collaborative",',
                '  "agents": [',
                '    { "name": "string", "role": "researcher"|"implementer"|"reviewer"|"coordinator", "description": "precise operational prompt instruction directive context for this agent" }',
                "  ]",
                "}",
              ].join("\n"),
            }),
        )
      : generateText({
          model: await getAgentModel(),
          stopWhen: stepCountIs(1),
          abortSignal: options?.abortSignal,
          prompt: [
            "You are an expert system architecture manager designing multi-agent software pipelines.",
            "Analyze the following user task goal, and decide the absolute best workflow setup.",
            "",
            `User Task Goal: "${finalGoal}"`,
            "",
            "Available Catalog Templates:",
            "- 'code_review': For reading existing code changes, analyzing style/vulnerabilities, and summarizing changes.",
            "- 'feature_dev': Core workflows needing planning, engineering implementation, and QA reviews.",
            "- 'bug_fix': Repair loops starting with debugging/diagnostics, code patch modifications, and testing cycles.",
            "- 'research': Broad reading, framework discoveries, or documentation analysis without writing active patches.",
            "- 'security_audit': Scanners running sweeps across directories feeding synthesis workflows.",
            "- 'fullstack': Complex tasks requiring layered architectures (Database models, APIs, and UI controls) executing in parallel blocks.",
            "",
            "Your task is to respond with a clean, unformatted JSON object containing instructions on how to structure the agent swarm.",
            "Format your response as a valid raw JSON matching EXACTLY one of these two configurations. Do not use markdown blocks.",
            "",
            "Option A: If a catalog template fits perfectly:",
            '{"decisionType": "template", "templateId": "feature_dev" | "bug_fix" | "code_review" | "research" | "security_audit" | "fullstack"}',
            "",
            "Option B: If the task is unique and requires a customized specialized agent group configuration:",
            "{",
            '  "decisionType": "custom",',
            '  "strategy": "sequential" | "parallel" | "hierarchical" | "collaborative",',
            '  "agents": [',
            '    { "name": "string", "role": "researcher"|"implementer"|"reviewer"|"coordinator", "description": "precise operational prompt instruction directive context for this agent" }',
            "  ]",
            "}",
          ].join("\n"),
        }));

    let cleanJsonText = analysisResponse.text.trim();
    if (cleanJsonText.startsWith("```")) {
      cleanJsonText = cleanJsonText.replace(/^```json\s*/, "").replace(/```$/, "").trim();
    }

    const config = JSON.parse(cleanJsonText);
    const timestamp = Date.now();

    if (config.decisionType === "template" && config.templateId) {
      const match = TEMPLATE_CATALOG.find(t => t.id === config.templateId);
      if (match) {
        decisionSpinner?.stop(`✨ AI designated standard pipeline template: [${match.name}]`);
        workflow = match.template(`wf_ai_${config.templateId}_${timestamp}`, finalGoal);
      }
    }

    if (!workflow && config.decisionType === "custom" && Array.isArray(config.agents) && config.agents.length > 0) {
      const strategyRaw = typeof config.strategy === "string" ? config.strategy.toLowerCase() : "sequential";
      const strategy = ["sequential", "parallel", "hierarchical", "collaborative"].includes(strategyRaw)
        ? strategyRaw
        : "sequential";
      decisionSpinner?.stop(`🛠️ AI created bespoke customized workspace swarm [Strategy: ${strategy.toUpperCase()}]`);
      const builder = new WorkflowBuilder(`wf_custom_ai_${timestamp}`, finalGoal);

      for (const [idx, a] of config.agents.entries()) {
        const name = (typeof a?.name === "string" && a.name.trim()) ? a.name.trim() : `agent_${idx + 1}`;
        const id = name.toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/^_|_$/g, "") || `agent_${idx + 1}`;
        const desc = (typeof a?.description === "string" && a.description.trim()) ? a.description.trim() : finalGoal;
        if (a?.role === "researcher") builder.addResearcher(id, name, desc);
        else if (a?.role === "implementer") builder.addImplementer(id, name, desc);
        else if (a?.role === "reviewer") builder.addReviewer(id, name, desc);
        else builder.addCoordinator(id, name, desc);
      }

      if (strategy === "parallel") builder.withParallelStrategy(3, 45000);
      else if (strategy === "hierarchical") builder.withHierarchicalStrategy();
      else if (strategy === "collaborative") builder.withCollaborativeStrategy(60000);
      else builder.withSequentialStrategy();

      builder.withRetryOnFailure(1);
      workflow = builder.build();
    }
  } catch (err) {
    logAndContinue("multi-agent", err, { phase: "workflow-analysis", goal: finalGoal });
    decisionSpinner?.stop("⚠️ Model parsing bottleneck; falling back to dynamic Feature Development group");
  }

  if (!workflow) {
    const timestamp = Date.now();
    workflow = WorkflowTemplates.featureDevelopmentWorkflow(`wf_fallback_${timestamp}`, finalGoal);
  }

  const validation = WorkflowBuilder.validateWorkflow(workflow);
  if (!validation.isValid) {
    logAndContinue("multi-agent", new Error("Workflow validation failed"), {
      phase: "validation",
      errors: validation.errors,
    });
    if (ui.mode === "enhanced") {
      for (const error of validation.errors) ui.onNotice("error", error);
    } else {
      console.log(chalk.red("\n❌ Generated Workflow validation failed:\n"));
      for (const error of validation.errors) console.log(chalk.red(`  • ${error}`));
    }
    return;
  }

  displayWorkflowSummary(workflow, ui);

  if (ui.mode === "legacy") {
    const shouldContinue = await confirm({
      message: "Execute this smart-built agent workflow?",
      initialValue: true,
    });
    if (isCancel(shouldContinue) || !shouldContinue) {
      console.log(chalk.dim("\nWorkflow cancelled.\n"));
      return;
    }
  }

  const conversation = options?.conversation;
  const workingSetText = conversation?.buildWorkingSetBlock() ?? "";
  const contextualGoal = workingSetText ? `${workingSetText}\n\nGoal: ${finalGoal.trim()}` : finalGoal.trim();

  // 5. Standard Core Operational Orchestrator Lifecycle Loop Execution
  let sessionId: string;
  if (conversation) {
    conversation.setMode("multi");
    sessionId = conversation.getSessionId();
    workflow.goal = contextualGoal;
    for (const agentDef of workflow.agents) {
      agentDef.systemPrompt = agentDef.systemPrompt
        ? `${workingSetText}\n${agentDef.systemPrompt}`.trim()
        : workingSetText || undefined;
    }
  } else {
    const { entry: sessionEntry } = beginSession({
      workspacePath: process.cwd(),
      mode: "multi",
      goal: finalGoal,
      resumeSessionId: options?.resumeSessionId,
    });
    sessionId = sessionEntry.id;
  }
  ui.setSessionId(sessionId);
  const goalCoordinator = new GoalLifecycleCoordinator(sessionId, process.cwd(), {
    settleMs: options?.goalSettleMs,
    getRecentFiles: () => conversation?.getWorkingState().recentArtifacts.map((a) => a.path) ?? [],
    onChange: (snap) => ui.onGoalsUpdated(snap),
  });
  ui.onGoalsUpdated(goalCoordinator.onTurnStart(finalGoal.trim(), "multi"));

  const orchestrator = new MultiAgentOrchestrator(workflow, {
    quiet: true,
    approveShellCommand: async (req) => {
      goalCoordinator.onApprovalPaused(true);
      let approved = false;
      try {
        const decision = await ui.requestShellApproval(req);
        approved = decision !== "deny";
        return decision;
      } finally {
        goalCoordinator.onApprovalPaused(false, !approved);
      }
    },
  });

  try {
    await ui.runSpinnerTask(
      {
        message: "Orchestrating system agents pipeline execution...",
        doneMessage: "workflow steps completed successfully",
        failMessage: "workflow processing routine encountered a bottleneck",
      },
      async (ctx) => {
        const unsubscribe = orchestrator.onEvent((event: any) => {
          if (event.type === "agent:start") {
            ctx.updateMessage(`Agent [${event.agentId || event.payload?.agentId}] active...`);
          } else if (event.type === "agent:stream_start") {
            ctx.updateMessage(`Agent [${event.agentId}] synthesizing...`);
          } else if (event.type === "agent:chunk") {
            ctx.incrementOutputChunk();
          } else if (event.type === "tool_executed" && event.payload?.logLine) {
            ctx.logStep(event.payload.logLine);
            const tName = typeof event.payload?.toolName === "string" ? event.payload.toolName : "";
            if (tName) {
              goalCoordinator.onToolStart(tName, event.payload?.args);
              goalCoordinator.onToolEnd(tName, event.payload?.ok !== false);
            }
          } else if (event.type === "usage_updated" && event.payload?.usage) {
            ctx.updateTokens(event.payload.usage);
          } else if (event.type === "agent:complete") {
            ctx.logStep(
              ui.mode === "enhanced"
                ? `[ok] [${event.agentId}] task resolved successfully.`
                : `  ${chalk.green("✔")} [${chalk.magenta(event.agentId)}] task resolved successfully.`,
            );
          } else if (event.type === "agent:failed" || event.type === "agent:timeout") {
            ctx.logStep(
              ui.mode === "enhanced"
                ? `[!] [${event.agentId}] step faulted.`
                : `  ${chalk.red("✘")} [${chalk.magenta(event.agentId)}] step faulted.`,
            );
            logAndContinue("multi-agent", new Error(`Agent ${event.agentId} failed`), {
              phase: "agent-execution",
              agentId: event.agentId,
            });
          }
        });

        try {
          return await orchestrator.execute();
        } finally {
          unsubscribe();
        }
      },
    );

    // 6. Print Summary Metric Sheets & Route Approval
    displayExecutionResults(orchestrator, ui);
    await runMultiAgentApprovalFlow(orchestrator, ui, goalCoordinator);
    ui.onAssistantDone();

    const summary = orchestrator.getSummary();
    ui.onGoalsUpdated(
      goalCoordinator.onTurnComplete({
        ok: summary.status === "completed" && !options?.abortSignal?.aborted,
        aborted: Boolean(options?.abortSignal?.aborted),
        hasAssistantOutput: true,
      }),
    );

    const sessionPayload = new Map<string, { tracker: ActionTracker; response: string }>();
    const timeline = orchestrator.getTimeline();
    const combinedOutputs: string[] = [];
    const combinedActions: import("../agent/types.ts").ActionLog[] = [];
    for (const [agentId, tracker] of orchestrator.getAllTrackers()) {
      const output = timeline.find((r) => r.agentId === agentId)?.output ?? "";
      sessionPayload.set(agentId, { tracker, response: output });
      if (output) combinedOutputs.push(`[${agentId}] ${output}`);
      combinedActions.push(...tracker.getActions());
    }
    if (conversation) {
      await conversation.recordTurn({
        userPrompt: finalGoal.trim(),
        assistantResponse: combinedOutputs.join("\n\n") || "Multi-agent workflow completed.",
        mode: "multi",
        actions: combinedActions,
      });
    } else {
      await endMultiSession(sessionId, sessionPayload);
    }
  } finally {
    await McpProxyManager.getInstance().shutdown();
    flushSessionStore();
  }
}

// ─── Native Selector Methods (Preserved for standard fallback uses) ────────

async function selectTemplateWorkflow(): Promise<MultiAgentWorkflow | null> {
  const selected = await select({
    message: "Select a workflow template",
    options: TEMPLATE_CATALOG.map((t) => ({
      value: t.id,
      label: chalk.bold(t.name),
    })),
  });
  if (isCancel(selected)) return null;
  const catalog = TEMPLATE_CATALOG.find((t) => t.id === selected);
  if (!catalog) return null;
  const goal = await text({ message: "Describe the goal for this workflow" });
  if (isCancel(goal) || !goal.trim()) return null;
  return catalog.template(`workflow_${selected}_${Date.now()}`, goal.trim());
}

async function buildCustomWorkflow(): Promise<MultiAgentWorkflow | null> {
  return null; // Interface is bypassed dynamically by the structural smart engine
}

async function buildAdvancedDAGWorkflow(): Promise<MultiAgentWorkflow | null> {
  return null; // Interface is bypassed dynamically by the structural smart engine
}

// ─── Display & Approval ────────────────────────────────────────────────────

function displayWorkflowSummary(workflow: MultiAgentWorkflow, ui?: UiAdapter): void {
  if (ui?.mode === "enhanced") {
    ui.onNotice(
      "info",
      `Workflow (${workflow.strategy.type}, ${workflow.agents.length} agents): ${workflow.agents.map((a) => `${a.name}[${a.role}]`).join(", ")}`,
    );
    return;
  }
  console.log(chalk.bold("\n📋 Smart Workflow Configuration\n"));
  console.log(`Goal: ${workflow.goal}`);
  console.log(`Strategy: ${chalk.cyan(workflow.strategy.type)}`);
  console.log(`Agents: ${workflow.agents.length}`);
  console.log(
    `${workflow.agents
      .map(
        (a) =>
          `  • ${chalk.bold(a.name)} (${a.role})${a.model ? ` [${chalk.dim(a.model)}]` : ""}${
            a.dependsOn?.length ? ` → depends: ${a.dependsOn.join(", ")}` : ""
          }`,
      )
      .join("\n")}`,
  );
  console.log();
}

async function runMultiAgentApprovalFlow(
  orchestrator: MultiAgentOrchestrator,
  ui: UiAdapter,
  goalCoordinator?: GoalLifecycleCoordinator,
): Promise<void> {
  const trackers = orchestrator.getAllTrackers();
  const executors = orchestrator.getAllExecutors();

  let totalPending = 0;
  for (const [, tracker] of trackers) {
    totalPending += tracker.getPendingMutations().length;
  }

  if (totalPending === 0) {
    if (ui.mode === "legacy") {
      console.log(chalk.dim("\nNo staged changes to review.\n"));
    }
    return;
  }

  if (ui.mode === "enhanced") {
    let approvedAnyAgent = false;
    goalCoordinator?.onApprovalPaused(true);
    try {
      for (const [agentId, tracker] of trackers) {
        const pending = tracker.getPendingMutations();
        if (pending.length === 0) continue;
        const ok = await ui.requestDiffApproval({
          tracker,
          pending,
          title: `STAGED CHANGES - Agent: ${agentId} (${pending.length})`,
        });
        if (ok) {
          approvedAnyAgent = true;
        } else {
          executors.get(agentId)?.discardChanges();
        }
      }
    } finally {
      goalCoordinator?.onApprovalPaused(false, !approvedAnyAgent);
    }
    await ui.runSpinnerTask(
      {
        message: "Applying approved changes...",
        doneMessage: "all changes applied",
        failMessage: "some operations failed",
      },
      async () => {
        const allErrors: string[] = [];
        for (const [agentId, executor] of executors) {
          const { errors } = executor.applyApprovedFromTracker();
          allErrors.push(...errors.map((e) => `[${agentId}] ${e}`));
        }
        if (allErrors.length > 0) {
          for (const e of allErrors) ui.onNotice("error", e);
        } else {
          ui.onNotice("success", "All approved changes applied.");
        }
      },
    );
    return;
  }

  console.log(chalk.bold(`\n📝 ${totalPending} staged change(s) from ${trackers.size} agent(s)\n`));

  const choice = await select({
    message: "Apply staged changes?",
    options: [
      { value: "all", label: "Approve all" },
      { value: "select", label: "Review one by one" },
      { value: "cancel", label: "Discard all" },
    ],
  });

  if (isCancel(choice) || choice === "cancel") {
    for (const [, tracker] of trackers) {
      for (const action of tracker.getPendingMutations()) {
        tracker.updateStatus(action.id, "rejected", false);
      }
    }
    for (const [, executor] of executors) {
      executor.discardChanges();
    }
    console.log(chalk.yellow("\nAll changes discarded.\n"));
    return;
  }

  if (choice === "all") {
    for (const [, tracker] of trackers) {
      for (const action of tracker.getPendingMutations()) {
        tracker.updateStatus(action.id, "approved", true);
      }
    }
  } else if (choice === "select") {
    for (const [agentId, tracker] of trackers) {
      const pending = tracker.getPendingMutations();
      if (pending.length === 0) continue;

      console.log(chalk.bold(`\n🤖 Agent: ${agentId} (${pending.length} change(s))`));
      const groups = groupPending(pending);

      for (const g of groups) {
        while (true) {
          const opt = await select({
            message: chalk.bold(g.label),
            options: [
              { value: "accept", label: "Accept" },
              { value: "diff", label: "Show diff", hint: g.patch ? "" : "N/A" },
              { value: "reject", label: "Reject" },
            ],
          });

          if (isCancel(opt)) {
            for (const [, t] of trackers) {
              for (const a of t.getPendingMutations()) t.updateStatus(a.id, "rejected", false);
            }
            for (const [, executor] of executors) executor.discardChanges();
            console.log(chalk.yellow("\nAll changes discarded.\n"));
            return;
          }

          if (opt === "diff") {
            if (g.patch) {
              if (g.isBinary) {
                console.log(`\n${g.patch}\n`);
              } else {
                console.log("\n" + renderTerminalMarkdown("```diff\n" + g.patch + "\n```\n") + "\n");
              }
            }
            continue;
          }

          for (const id of g.actionIds) {
            tracker.updateStatus(id, opt === "accept" ? "approved" : "rejected", opt === "accept");
          }
          break;
        }
      }
    }
  }

  await withSpinner(
    {
      message: "Applying approved changes…",
      doneMessage: "all changes applied",
      failMessage: "some operations failed",
    },
    async () => {
      const allErrors: string[] = [];
      for (const [agentId, executor] of executors) {
        const { errors } = executor.applyApprovedFromTracker();
        allErrors.push(...errors.map((e) => `[${agentId}] ${e}`));
      }
      if (allErrors.length > 0) {
        logAndContinue("multi-agent", new Error("Some apply operations failed"), {
          phase: "apply-changes",
          errorCount: allErrors.length,
          errors: allErrors,
        });
        console.log(chalk.red("\nErrors:\n"));
        for (const e of allErrors) console.log(chalk.red(`  · ${e}`));
      } else {
        console.log(chalk.green("\n✔ All changes applied.\n"));
      }
    },
  );
}

function displayExecutionResults(orchestrator: MultiAgentOrchestrator, ui?: UiAdapter): void {
  const summary = orchestrator.getSummary();
  if (ui?.mode === "enhanced") {
    ui.onNotice(
      summary.status === "completed" ? "success" : "warn",
      `Multi-agent status=${summary.status} (${summary.strategy}) ${summary.poolStats.completedAgents}/${summary.poolStats.totalAgents} agents (${summary.poolStats.completionPercentage}%)`,
    );
    return;
  }
  console.log(chalk.bold("\n📊 Execution Summary\n"));
  const statusColor = summary.status === "completed" ? chalk.green : chalk.red;
  console.log(`Status: ${statusColor(`● ${summary.status}`)}`);
  console.log(`Strategy: ${summary.strategy}`);
  console.log(`Duration: ${summary.duration ? `${summary.duration}ms` : "N/A"}`);

  console.log(chalk.bold("\n🤖 Pool Stats\n"));
  console.log(`Total Agents Assigned: ${summary.poolStats.totalAgents}`);
  console.log(`Completed Steps: ${chalk.green(String(summary.poolStats.completedAgents))}`);
  console.log(`Completion Accuracy: ${chalk.cyan(`${summary.poolStats.completionPercentage}%`)}`);
}

export default {
  runMultiAgentMode,
  selectTemplateWorkflow,
  buildCustomWorkflow,
  buildAdvancedDAGWorkflow,
  displayExecutionResults,
};
