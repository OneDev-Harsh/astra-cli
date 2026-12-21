import { expect, test, describe, beforeAll, afterAll } from "bun:test";
import { execSync } from "child_process";
import fs from "fs";
import path from "path";

const TEST_HOME = path.join(import.meta.dir, "sandbox_home");
const ENV_OPTS = {
    env: {
        ...process.env,
        HOME: TEST_HOME,
        USERPROFILE: TEST_HOME,
        ASTRA_CONFIG_DIR: path.join(TEST_HOME, ".astra"),
    },
};

describe("Astra CLI Integration Smoke Tests", () => {
    beforeAll(() => {
        if (fs.existsSync(TEST_HOME)) {
            fs.rmSync(TEST_HOME, { recursive: true, force: true });
        }
        fs.mkdirSync(TEST_HOME, { recursive: true });
    });

    afterAll(() => {
        if (fs.existsSync(TEST_HOME)) {
            fs.rmSync(TEST_HOME, { recursive: true, force: true });
        }
    });

    test("Global version flag returns expected semver string", () => {
        const output = execSync("bun --no-env-file index.ts --version", ENV_OPTS).toString().trim();
        expect(output).toMatch(/^\d+\.\d+\.\d+/);
    }, 15_000);

    test("Help flag displays primary commands block natively", () => {
        const output = execSync("bun --no-env-file index.ts --help", ENV_OPTS).toString();
        expect(output).toContain("wakeup");
        expect(output).toContain("setup");
        expect(output).toContain("play");
        expect(output).toContain("reset");
        expect(output).toContain("agent");
        expect(output).toContain("ask");
        expect(output).toContain("plan");
        expect(output).toContain("multi");
        expect(output).toContain("local");
        expect(output).toContain("doctor");
        expect(output).toContain("profile");
        expect(output).toContain("--profile");
        expect(output).toContain("--provider");
        expect(output).toContain("--model");
        expect(output).toContain("--base-url");
        expect(output).toContain("--no-think");
        expect(output).toContain("--tool-profile");
    }, 15_000);
});
