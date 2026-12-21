import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import fs from "fs";
import os from "os";
import path from "path";
import { classifyError } from "./error-classifier";
import { ErrorCategory } from "./retry-config";
import { withRetry } from "./retry-engine";
import { LocalProviderError } from "../../ai/providers/types.ts";

describe("Retry error classification and engine", () => {
    let tmpDir: string;
    let prevConfigDir: string | undefined;

    beforeAll(() => {
        tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "astra-retry-log-"));
        prevConfigDir = process.env.ASTRA_CONFIG_DIR;
        process.env.ASTRA_CONFIG_DIR = tmpDir;
    });

    afterAll(() => {
        if (prevConfigDir === undefined) delete process.env.ASTRA_CONFIG_DIR;
        else process.env.ASTRA_CONFIG_DIR = prevConfigDir;
        fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    test("does not misclassify line numbers or counts as HTTP status codes", () => {
        const err1 = classifyError(new Error("Syntax issue at line 404 in file.ts"));
        expect(err1.statusCode).toBeUndefined();
        expect(err1.category).toBe(ErrorCategory.UNKNOWN);
        expect(err1.isRetryable).toBe(true);

        const err2 = classifyError(new Error("Processed 401 items before socket hang up"));
        expect(err2.statusCode).toBeUndefined();
        expect(err2.category).toBe(ErrorCategory.NETWORK);
        expect(err2.isRetryable).toBe(true);
    });

    test("extracts genuine HTTP status codes", () => {
        const rateLimit = classifyError(new Error("HTTP 429 Too Many Requests"));
        expect(rateLimit.statusCode).toBe(429);
        expect(rateLimit.category).toBe(ErrorCategory.RATE_LIMIT);
        expect(rateLimit.isRetryable).toBe(true);

        const notFound = classifyError(new Error("Status: 404 Not Found"));
        expect(notFound.statusCode).toBe(404);
        expect(notFound.category).toBe(ErrorCategory.PERMANENT);
        expect(notFound.isRetryable).toBe(false);
    });

    test("withRetry honors custom errorClassifier", async () => {
        let calls = 0;
        await expect(
            withRetry(
                async () => {
                    calls++;
                    throw new Error("custom non-retryable failure");
                },
                {
                    maxRetries: 3,
                    baseDelayMs: 1,
                    errorClassifier: () => ErrorCategory.PERMANENT,
                },
            ),
        ).rejects.toThrow("custom non-retryable failure");
        expect(calls).toBe(1);
    });

    test("classifies local ECONNREFUSED, localhost ENOTFOUND, 401, and 404 as non-retryable", async () => {
        const refused = new LocalProviderError("Cannot connect at http://127.0.0.1:11434/v1", {
            code: "ECONNREFUSED",
            baseUrl: "http://127.0.0.1:11434/v1",
        });
        expect(classifyError(refused).isRetryable).toBe(false);
        expect(classifyError(refused).category).toBe(ErrorCategory.PERMANENT);

        const wrappedCause = new Error("AI SDK request failed", { cause: refused });
        expect(classifyError(wrappedCause).isRetryable).toBe(false);

        const localhostNotFound = Object.assign(new Error("connect ENOTFOUND http://localhost:8888/v1"), {
            code: "ENOTFOUND",
        });
        expect(classifyError(localhostNotFound).isRetryable).toBe(false);

        const local401 = new LocalProviderError("Unauthorized", { statusCode: 401 });
        expect(classifyError(local401).isRetryable).toBe(false);
        expect(classifyError(local401).category).toBe(ErrorCategory.AUTH);

        const local404 = new LocalProviderError("Model not found", { statusCode: 404 });
        expect(classifyError(local404).isRetryable).toBe(false);
        expect(classifyError(local404).category).toBe(ErrorCategory.PERMANENT);

        // Local 503 (model loading) and TimeoutError remain retryable
        const local503 = new Error("HTTP 503 Service Unavailable at http://127.0.0.1:8000/v1");
        expect(classifyError(local503).isRetryable).toBe(true);

        const localTimeout = new LocalProviderError("Timed out", { code: "ETIMEDOUT" });
        expect(classifyError(localTimeout).isRetryable).toBe(true);

        let attempts = 0;
        await expect(
            withRetry(
                async () => {
                    attempts++;
                    throw refused;
                },
                { maxRetries: 3, baseDelayMs: 1 },
            ),
        ).rejects.toThrow();
        expect(attempts).toBe(1);
    });
});
