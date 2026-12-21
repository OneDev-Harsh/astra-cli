import { describe, expect, test } from "bun:test";
import { spawnSync } from "child_process";
import fs from "fs";
import os from "os";
import path from "path";

describe("ai/config-loader", () => {
    test("saveConfig updates live process.env and retry env vars override DEFAULT_CONFIG", () => {
        const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "astra-cfg-test-"));
        try {
            const script = `
                import { getEnv, saveConfig, getRetryConfig, getMultiRetryConfig } from "./ai/config-loader.ts";

                // Prime ensureConfigLoaded()
                getEnv("OPENROUTER_API_KEY");

                // Save new value and ensure immediate visibility without restart
                saveConfig({ OPENROUTER_DEFAULT_MODEL: "test/model-v1" });
                if (getEnv("OPENROUTER_DEFAULT_MODEL") !== "test/model-v1") {
                    throw new Error("saveConfig did not update live process.env");
                }

                // Env vars must override DEFAULT_CONFIG when astra.json has no explicit retry override
                saveConfig({
                    ASTRA_AGENT_RETRY_ENABLED: "false",
                    ASTRA_AGENT_RETRY_MAX: "7",
                    ASTRA_MULTI_RETRY_MAX: "4",
                    ASTRA_MULTI_RETRY_BACKOFF: "3",
                });

                const agentRetry = getRetryConfig();
                const multiRetry = getMultiRetryConfig();
                console.log(JSON.stringify({ agentRetry, multiRetry }));
            `;

            const cleanEnv: Record<string, string | undefined> = {
                ...process.env,
                HOME: tmpHome,
                USERPROFILE: tmpHome,
                ASTRA_CONFIG_DIR: path.join(tmpHome, ".astra"),
            };
            for (const key of [
                "OPENROUTER_API_KEY",
                "OPENROUTER_DEFAULT_MODEL",
                "ASTRA_CONFIG",
                "ASTRA_CONFIG_CONTENT",
                "ASTRA_AGENT_RETRY_ENABLED",
                "ASTRA_AGENT_RETRY_MAX",
                "ASTRA_MULTI_RETRY_MAX",
                "ASTRA_MULTI_RETRY_BACKOFF",
            ]) {
                delete cleanEnv[key];
            }

            const res = spawnSync("bun", ["--no-env-file", "-e", script], {
                cwd: path.resolve(import.meta.dir, ".."),
                env: cleanEnv as Record<string, string>,
                encoding: "utf8",
                timeout: 5000,
            });

            expect(res.error).toBeUndefined();
            expect(res.status).toBe(0);
            const parsed = JSON.parse(res.stdout.trim());
            expect(parsed.agentRetry.enabled).toBe(false);
            expect(parsed.agentRetry.maxRetries).toBe(7);
            expect(parsed.multiRetry.maxRetries).toBe(4);
            expect(parsed.multiRetry.backoffMultiplier).toBe(3);
        } finally {
            fs.rmSync(tmpHome, { recursive: true, force: true });
        }
    });
});
