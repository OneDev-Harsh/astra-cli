import { confirm, isCancel } from "@clack/prompts";
import chalk from "chalk";
import { findLocalProviderError } from "./providers/types.ts";
import { classifyError } from "../core/retry/error-classifier.ts";

function extractMessage(error: unknown): string {
    const localErr = findLocalProviderError(error);
    if (localErr) {
        return localErr.message;
    }

    if (error instanceof Error) {
        const lines = error.message
            .split("\n")
            .map((l) => l.trimEnd())
            .filter((l) => l.trim().length > 0 && !l.trim().startsWith("at "));
        if (lines.length > 0) {
            return lines.slice(0, 3).join("\n");
        }
    }

    if (typeof error === "string" && error.trim()) {
        return error.trim();
    }

    return "The AI provider returned an error.";
}

export async function promptToRetryAiCall(
    context: string,
    error: unknown,
): Promise<boolean> {
    const errObj = error instanceof Error ? error : new Error(extractMessage(error));
    const retryableByDefault = classifyError(errObj).isRetryable;

    console.log(chalk.red(`\n${context}`));
    console.log(chalk.dim(extractMessage(error)));

    const retry = await confirm({
        message: "Try again?",
        initialValue: retryableByDefault,
    });

    return !isCancel(retry) && !!retry;
}
