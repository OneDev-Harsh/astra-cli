import {
  Output,
  generateText,
  stepCountIs,
} from "ai";
import z from "zod";
import { getAgentModel, resolveProviderConfigSafe, wrapModelForStructuredOutput } from "../../ai";
import { ActionTracker } from "../agent/action-tracker";
import { ToolExecutor } from "../agent/tool-executor";
import { createAgentTools } from "../agent/agent-tools";
import { createReadOnlyDocumentTools } from "../agent/document-tools";
import { defaultAgentConfig } from "../agent/types";
import type { Plan, PlanStep } from "./types";
import { createWebTools } from "./web-tools";
import { withSpinner } from "../../tui/spinner";
import { ProjectContextLoader } from "../../session/project-context";
import { buildCompactContextSummary, filterToolsForProfile, isDocumentRequest } from "../stream-helpers.ts";

const planSchema = z.object({
  researchSummary: z.string().optional(),
  steps: z
    .array(
      z.object({
        title: z.string(),
        description: z.string(),
        hints: z.array(z.string()).optional(),
        complexity: z.enum(["low", "medium", "high"]).optional(),
      }),
    )
    .min(1)
    .max(20),
});

/**
 * Strictly read-only subset of agent tools for the planner.
 */
function createPlannerTools(executor: ToolExecutor) {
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

const PLAN_INSTRUCTIONS = (
  codebase: string,
  projectContext: string | null,
): string => [
  ...(projectContext ? [ProjectContextLoader.injectContextBlock(projectContext)] : []),
  "You are Astra, an AI-native development CLI companion tool built to help the user navigate, analyze, and build within their workspace codebase. If the user asks who you are, what your name is, or what model you are running on, you must always identify yourself exclusively as Astra. Do not mention your underlying model architecture or provider.",
  "You are a Plan-Mode planner. You DO NOT modify files.",
  `Workspace: ${codebase}`,
  "Use read-only tools for codebase/skills research.",
  "Web tools are available (web_search/web_crawl/fetch_url). Use only when needed.",
  "Output must match the provided JSON schema.",
  "Keep it short: 1-20 steps.",
].join("\n");

export async function generatePlan(goal: string): Promise<Plan> {
  const config = defaultAgentConfig();
  config.tools.allowShellExecution = false;
  config.tools.allowFileModification = false;
  config.tools.allowFileCreation = false;
  config.tools.allowFolderCreation = false;

  const tracker = new ActionTracker();
  const executor = new ToolExecutor(tracker, config);
  const projectContext = ProjectContextLoader.findAndReadContext(config.codebasePath);

  const resolvedConfig = resolveProviderConfigSafe();
  const isDocRequest = isDocumentRequest(goal);
  const includeReadOnlyDocs =
    (resolvedConfig?.resolvedToolProfile ?? "full") === "full" || isDocRequest;
  const rawTools = {
    ...createPlannerTools(executor),
    ...(includeReadOnlyDocs ? createReadOnlyDocumentTools(executor) : {}),
    ...createWebTools(tracker),
  };
  const tools = filterToolsForProfile(rawTools, resolvedConfig, {
    isDocumentRequest: isDocRequest,
  });
  const scopedProjectContext = buildCompactContextSummary(
    projectContext ? ProjectContextLoader.injectContextBlock(projectContext) : null,
    resolvedConfig,
  );
  const systemPrompt = [
    ...(scopedProjectContext ? [scopedProjectContext] : []),
    PLAN_INSTRUCTIONS(config.codebasePath, null),
  ].join("\n");

  const result = await withSpinner(
    {
      message: "Researching & drafting plan…",
      doneMessage: "plan ready",
      failMessage: "planning failed",
    },
    async () => {
      const rawModel = await getAgentModel();
      const model = wrapModelForStructuredOutput(rawModel, resolvedConfig ?? undefined);
      return generateText({
        model,
        tools,
        stopWhen: stepCountIs(30),
        system: systemPrompt,
        prompt: `User goal: \n${goal}`,
        output: Output.object({ schema: planSchema }),
      });
    },
  );

  const validated = planSchema.parse(result.output);

  const steps: PlanStep[] = validated.steps.map((s, i) => ({
    id: `step-${i + 1}`,
    title: s.title,
    description: s.description,
    hints: s.hints,
    complexity: s.complexity,
  }));

  return { goal, researchSummary: validated.researchSummary, steps };
}
