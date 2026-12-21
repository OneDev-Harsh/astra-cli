import { describe, expect, test } from "bun:test";
import { spawnSync } from "child_process";
import fs from "fs";
import os from "os";
import path from "path";

describe("ai/ai.config sandbox fallback", () => {
    test("falls back to standard OpenRouter config when sandbox credentials are missing", () => {
        const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "astra-aiconfig-test-"));
        try {
            const script = `
                import { getAgentModel, invalidateModelCache } from "./ai/ai.config.ts";
                invalidateModelCache();
                const model = await getAgentModel();
                console.log("MODEL_ID:" + model.modelId);
            `;
            const res = spawnSync("bun", ["-e", script], {
                cwd: path.resolve(import.meta.dir, ".."),
                env: {
                    ...process.env,
                    HOME: tmpHome,
                    USERPROFILE: tmpHome,
                    ASTRA_CONFIG_DIR: path.join(tmpHome, ".astra"),
                    ASTRA_SANDBOX_ENABLED: "true",
                    OPENROUTER_API_KEY: "sk-or-v1-test-fallback-key-1234567890",
                    OPENROUTER_DEFAULT_MODEL: "anthropic/claude-3.5-sonnet",
                },
                encoding: "utf8",
                timeout: 5000,
            });
            expect(res.error).toBeUndefined();
            expect(res.status).toBe(0);
            expect(res.stdout).toContain("MODEL_ID:anthropic/claude-3.5-sonnet");
            expect(res.stdout).toContain("Falling back to standard OpenRouter configuration");
        } finally {
            fs.rmSync(tmpHome, { recursive: true, force: true });
        }
    });

    test("throws sandbox error when neither sandbox nor standard credentials exist", () => {
        const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "astra-aiconfig-fail-"));
        try {
            const script = `
                import { getAgentModel, invalidateModelCache } from "./ai/ai.config.ts";
                invalidateModelCache();
                try {
                    await getAgentModel();
                    process.exit(2);
                } catch (err) {
                    console.log("ERR:" + err.message);
                }
            `;
            const cleanEnv: Record<string, string | undefined> = {
                ...process.env,
                HOME: tmpHome,
                USERPROFILE: tmpHome,
                ASTRA_CONFIG_DIR: path.join(tmpHome, ".astra"),
                ASTRA_SANDBOX_ENABLED: "true",
            };
            delete cleanEnv.OPENROUTER_API_KEY;
            delete cleanEnv.OPENROUTER_DEFAULT_MODEL;

            const res = spawnSync("bun", ["-e", script], {
                cwd: path.resolve(import.meta.dir, ".."),
                env: cleanEnv as Record<string, string>,
                encoding: "utf8",
                timeout: 5000,
            });
            expect(res.error).toBeUndefined();
            expect(res.status).toBe(0);
            expect(res.stdout).toContain("ERR:Sandbox mode is enabled but no auth token found");
        } finally {
            fs.rmSync(tmpHome, { recursive: true, force: true });
        }
    });
});
