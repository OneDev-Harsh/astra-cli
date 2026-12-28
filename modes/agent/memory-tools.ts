import { tool } from "ai";
import { z } from "zod";
import type { AstraConfig } from "../../config/index.ts";
import {
  MemorySecretError,
  VALID_MEMORY_CATEGORIES,
  recallMemories,
  saveMemory,
  type MemoryCategory,
} from "../../core/memory/index.ts";
import { createEmbedder, searchWorkspace } from "../../core/rag/index.ts";

export const READ_ONLY_MEMORY_TOOL_NAMES = ["search_workspace", "recall_memory"] as const;
export const ALL_MEMORY_TOOL_NAMES = ["search_workspace", "recall_memory", "save_memory"] as const;

export interface CreateMemoryToolsOptions {
  sessionId?: string;
  readOnly?: boolean;
  ragEnabled?: boolean;
  memoryEnabled?: boolean;
  config?: AstraConfig;
  onSaveNotice?: (summary: string) => void;
}

export function createMemoryTools(
  workspacePath: string,
  options?: CreateMemoryToolsOptions,
): Record<string, any> {
  const cfg = options?.config;
  const ragEnabled = options?.ragEnabled ?? cfg?.rag?.enabled ?? true;
  const memoryEnabled = options?.memoryEnabled ?? cfg?.memory?.enabled ?? true;
  const includeGlobalDefault = cfg?.memory?.includeGlobal ?? true;
  const embedder = cfg?.rag?.embedding ? createEmbedder(cfg.rag.embedding) : undefined;

  const tools: Record<string, any> = {};

  if (ragEnabled) {
    tools["search_workspace"] = tool({
      description:
        "Search indexed workspace files and documents using hybrid BM25 + semantic search. Returns exact line ranges and snippets.",
      inputSchema: z.object({
        query: z.string().describe("Concept, symbol name, error string, or natural-language search query"),
        pathPrefix: z.string().optional().describe("Optional relative folder prefix filter (e.g. 'src/' or 'session/')"),
        limit: z.number().int().min(1).max(20).optional().default(8).describe("Max results (default 8)"),
      }),
      execute: async ({ query, pathPrefix, limit }) => {
        const res = await searchWorkspace(workspacePath, query, {
          pathPrefix,
          limit,
          autoIndex: cfg?.rag?.autoIndex ?? true,
          config: cfg?.rag,
          embedder,
        });
        return res.formatted;
      },
    });
  }

  if (memoryEnabled) {
    tools["recall_memory"] = tool({
      description:
        "Recall durable user preferences, architectural constraints, workflows, and related past sessions.",
      inputSchema: z.object({
        query: z.string().describe("Topic, preference, command, or past session query"),
        limit: z.number().int().min(1).max(20).optional().default(8),
        includeGlobal: z.boolean().optional().default(includeGlobalDefault),
      }),
      execute: async ({ query, limit, includeGlobal }) => {
        const res = await recallMemories({
          query,
          workspacePath,
          limit,
          includeGlobal,
          includeSessions: true,
          embedder,
        });
        return res.formatted;
      },
    });

    if (!options?.readOnly) {
      tools["save_memory"] = tool({
        description:
          "Persist a durable preference, constraint, architecture decision, tech stack note, or workflow across sessions. Never store secrets or API keys.",
        inputSchema: z.object({
          key: z.string().describe("Short kebab-case topic identifier (e.g. 'test-runner', 'vram-limit')"),
          content: z.string().describe("Concise durable fact or rule (under 800 chars)"),
          category: z.enum(VALID_MEMORY_CATEGORIES as [MemoryCategory, ...MemoryCategory[]]),
          scope: z.enum(["workspace", "global"]).optional().default("workspace"),
        }),
        execute: async ({ key, content, category, scope }) => {
          try {
            const saved = await saveMemory({
              key,
              content,
              category,
              scope,
              workspacePath,
              sourceSessionId: options?.sessionId,
              embedder,
            });
            const notice = saved.deduplicated
              ? `Confirmed memory [${saved.record.scope}/${saved.record.category}] ${saved.record.canonicalKey}`
              : saved.supersededCount > 0
                ? `Updated memory [${saved.record.scope}/${saved.record.category}] ${saved.record.canonicalKey} (superseded ${saved.supersededCount} prior)`
                : `Saved memory [${saved.record.scope}/${saved.record.category}] ${saved.record.canonicalKey}`;
            options?.onSaveNotice?.(notice);
            return notice;
          } catch (err) {
            if (err instanceof MemorySecretError) {
              return `Refused: ${err.message}`;
            }
            return `Failed to save memory: ${err instanceof Error ? err.message : String(err)}`;
          }
        },
      });
    }
  }

  return tools;
}

export function createReadOnlyMemoryTools(
  workspacePath: string,
  options?: Omit<CreateMemoryToolsOptions, "readOnly">,
): Record<string, any> {
  return createMemoryTools(workspacePath, { ...options, readOnly: true });
}
