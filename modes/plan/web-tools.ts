import { tool } from "ai";
import { z } from "zod";
import Firecrawl from "@mendable/firecrawl-js";
import type { ActionTracker } from "../agent/action-tracker";
import { getEnv } from "../../ai/config-loader";
import { logAndContinue } from "../../core/logger";

let client: Firecrawl | null = null;
let lastKey: string | undefined;

function getClient(): Firecrawl | null {
  const apiKey = getEnv("FIRECRAWL_API_KEY");
  if (!apiKey) return null;
  if (client && lastKey === apiKey) return client;
  client = new Firecrawl({ apiKey });
  lastKey = apiKey;
  return client;
}

function clip(s: string, n = 8000): string {
  return s.length > n ? s.slice(0, n) + "\n...[truncated]" : s;
}

function htmlToPlainText(html: string): string {
  return html
    .replace(/<style[\s\S]*?<\/style>/gi, "")
    .replace(/<script[\s\S]*?<\/script>/gi, "")
    .replace(/<[^>]+>/g, " ")
    .replace(/\s{2,}/g, " ")
    .trim();
}

async function duckDuckGoSearch(query: string, limit: number): Promise<string> {
  const url = `https://html.duckduckgo.com/html/?q=${encodeURIComponent(query)}`;
  const res = await fetch(url, {
    headers: { "User-Agent": "Mozilla/5.0" },
    signal: AbortSignal.timeout(15_000),
  });
  if (!res.ok) {
    throw new Error(`HTTP ${res.status} from fallback search`);
  }
  const html = await res.text();
  const matches = [...html.matchAll(/<a[^>]+class="result__a"[^>]+href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/gi)];
  if (matches.length === 0) {
    return clip(htmlToPlainText(html), 4000) || "(no result found)";
  }
  return matches
    .slice(0, limit)
    .map((m, i) => `${i + 1}. ${htmlToPlainText(m[2] ?? "(untitled)")}\n   ${m[1] ?? ""}`)
    .join("\n\n");
}

export function createWebTools(tracker: ActionTracker) {
  return {
    web_search: tool({
      description: "Search the web. Returns title/url/snippet list.",
      inputSchema: z.object({
        query: z.string().min(1),
        limit: z
          .number()
          .int()
          .min(1)
          .max(10)
          .optional()
          .default(5),
      }),
      execute: async ({ query, limit }) => {
        try {
          const fc = getClient();
          let out: string;

          if (fc) {
            const res = await fc.search(query, {
              limit,
              sources: ["web"],
            });
            const items = (res.web ?? []).slice(0, limit);
            out =
              items
                .map((d, i) => {
                  const title = "title" in d && d.title ? d.title : "(untitled)";
                  const url = "url" in d && d.url ? d.url : "";
                  const snip = "snippet" in d && d.snippet ? d.snippet : "";
                  return `${i + 1}. ${title}\n   ${url}\n   ${snip}`;
                })
                .join("\n\n") || "(no result found)";
          } else {
            out = await duckDuckGoSearch(query, limit);
          }

          tracker.log({
            type: "code_analysis",
            path: `web_search:${query}`,
            details: { toolName: "web_search", toolResult: `${out.length} chars` },
            status: "executed",
          });

          return clip(out);
        } catch (error) {
          const msg = error instanceof Error ? error.message : String(error);
          logAndContinue("web-search", error, { query });
          return `Web search failed: ${msg}`;
        }
      },
    }),

    web_crawl: tool({
      description: "Scrape a URL into markdown or readable text.",
      inputSchema: z.object({ url: z.string().url() }),
      execute: async ({ url }) => {
        try {
          const fc = getClient();
          let text = "";

          if (fc) {
            const doc = await fc.scrape(url, { formats: ["markdown"] });
            text = (doc as { markdown?: string }).markdown ?? "";
          } else {
            const res = await fetch(url, {
              redirect: "follow",
              headers: { "User-Agent": "Mozilla/5.0" },
              signal: AbortSignal.timeout(15_000),
            });
            const raw = await res.text();
            text = htmlToPlainText(raw);
          }

          tracker.log({
            type: "code_analysis",
            path: `web_crawl:${url}`,
            details: { toolName: "web_crawl", toolResult: `${text.length} chars` },
            status: "executed",
          });
          return clip(text) || "(empty)";
        } catch (error) {
          const msg = error instanceof Error ? error.message : String(error);
          logAndContinue("web-crawl", error, { url });
          return `Web crawl failed for ${url}: ${msg}`;
        }
      },
    }),

    fetch_url: tool({
      description: "HTTP GET for a URL. Returns response body.",
      inputSchema: z.object({ url: z.string().url() }),
      execute: async ({ url }) => {
        try {
          const r = await fetch(url, {
            redirect: "follow",
            signal: AbortSignal.timeout(15_000),
          });
          const body = await r.text();
          const out = clip(body, 16_000);
          tracker.log({
            type: "code_analysis",
            path: `fetch:${url}`,
            details: {
              toolName: "fetch_url",
              toolResult: `HTTP ${r.status} (${out.length} chars)`,
            },
            status: "executed",
          });
          return `HTTP ${r.status}\n\n${out}`;
        } catch (error) {
          const msg = error instanceof Error ? error.message : String(error);
          logAndContinue("fetch-url", error, { url });
          return `Fetch failed for ${url}: ${msg}`;
        }
      },
    }),
  };
}
