import { describe, expect, test } from "bun:test";
import { spawnSync } from "child_process";
import fs from "fs";
import os from "os";
import path from "path";

function buildIsolatedEnv(
    tmpHome: string,
    overrides: Record<string, string | undefined> = {},
): Record<string, string> {
    const cleanEnv: Record<string, string | undefined> = {
        ...process.env,
        HOME: tmpHome,
        USERPROFILE: tmpHome,
        ASTRA_CONFIG_DIR: path.join(tmpHome, ".astra"),
        ASTRA_DISABLE_KEYCHAIN: "true",
    };

    for (const key of [
        "OPENROUTER_API_KEY",
        "OPENROUTER_DEFAULT_MODEL",
        "ASTRA_PROFILE",
        "ASTRA_PROVIDER",
        "ASTRA_MODEL",
        "ASTRA_LOCAL_BASE_URL",
        "ASTRA_LOCAL_MODEL",
        "ASTRA_LOCAL_API_KEY",
        "ASTRA_TOOL_PROFILE",
        "ASTRA_CONFIG",
        "ASTRA_CONFIG_CONTENT",
        "ASTRA_SANDBOX_ENABLED",
    ]) {
        delete cleanEnv[key];
    }

    for (const [k, v] of Object.entries(overrides)) {
        if (v === undefined) delete cleanEnv[k];
        else cleanEnv[k] = v;
    }

    return cleanEnv as Record<string, string>;
}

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
            const res = spawnSync("bun", ["--no-env-file", "-e", script], {
                cwd: path.resolve(import.meta.dir, ".."),
                env: buildIsolatedEnv(tmpHome, {
                    ASTRA_SANDBOX_ENABLED: "true",
                    OPENROUTER_API_KEY: "sk-or-v1-test-fallback-key-1234567890",
                    OPENROUTER_DEFAULT_MODEL: "anthropic/claude-3.5-sonnet",
                }),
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

            const res = spawnSync("bun", ["--no-env-file", "-e", script], {
                cwd: path.resolve(import.meta.dir, ".."),
                env: buildIsolatedEnv(tmpHome, {
                    ASTRA_SANDBOX_ENABLED: "true",
                }),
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
