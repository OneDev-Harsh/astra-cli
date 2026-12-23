import { createTwoFilesPatch } from "diff";
import chalk from "chalk";
import type { ActionLog } from "./types";

const MAX_DIFF_DISPLAY_LINES = 120;

export function formatPatch(filePath: string, before: string, after: string): string {
    const rawPatch = createTwoFilesPatch(filePath, filePath, before, after, "", "", { context: 3 });
    const lines = rawPatch.split("\n");
    
    if (lines.length > MAX_DIFF_DISPLAY_LINES) {
        const truncated = lines.slice(0, MAX_DIFF_DISPLAY_LINES);
        truncated.push(
            chalk.yellow(
                `\n[... Diff truncated for readability: total ${lines.length} lines. Use 'Review one by one' option to step through safely ...]`
            )
        );
        return truncated.join("\n");
    }
    
    return rawPatch;
}

export function composeBeforeAfter(sorted: ActionLog[]): {
    before: string;
    after: string;
} {
    const first = sorted[0]!;
    const last = sorted[sorted.length - 1]!;
    if (last.type === "file_delete") return { before: last.details.before ?? "", after: "" };
    const before = first.type === "file_create" ? "" : (first.details.before ?? "");
    const after = last.details.after ?? "";
    return { before, after };
}

export function formatByteSize(bytes: number): string {
    if (bytes < 1024) return `${bytes} B`;
    if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
    return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

export function composeBinaryDetails(sorted: ActionLog[]): {
    actionType: "file_create" | "file_modify" | "file_delete";
    details: ActionLog["details"];
} {
    const first = sorted[0]!;
    const last = sorted[sorted.length - 1]!;
    const actionType: "file_create" | "file_modify" | "file_delete" =
        last.type === "file_delete"
            ? "file_delete"
            : first.type === "file_create"
              ? "file_create"
              : "file_modify";

    const changes: string[] = [];
    for (const act of sorted) {
        if (act.details.binaryChanges?.length) {
            changes.push(...act.details.binaryChanges);
        }
    }

    return {
        actionType,
        details: {
            ...last.details,
            byteSizeBefore: first.details.byteSizeBefore,
            sha256Before: first.details.sha256Before,
            binaryChanges: changes.length > 0 ? changes : last.details.binaryChanges,
        },
    };
}

export function formatBinarySummaryCard(
    actionType: "file_create" | "file_modify" | "file_delete",
    filePath: string,
    details: ActionLog["details"],
): string {
    const tag =
        actionType === "file_create"
            ? "[CREATE]"
            : actionType === "file_delete"
              ? "[DELETE]"
              : "[MODIFY]";

    let sizePart = "";
    if (actionType === "file_create" && typeof details.byteSizeAfter === "number") {
        sizePart = ` (${formatByteSize(details.byteSizeAfter)})`;
    } else if (actionType === "file_delete" && typeof details.byteSizeBefore === "number") {
        sizePart = ` (${formatByteSize(details.byteSizeBefore)})`;
    } else if (
        typeof details.byteSizeBefore === "number" &&
        typeof details.byteSizeAfter === "number"
    ) {
        sizePart = ` (${formatByteSize(details.byteSizeBefore)} -> ${formatByteSize(details.byteSizeAfter)})`;
    } else if (typeof details.byteSizeAfter === "number") {
        sizePart = ` (${formatByteSize(details.byteSizeAfter)})`;
    }

    const lines = [`${tag} ${filePath}${sizePart}`];
    if (details.binaryFormat) {
        lines.push(`  Format: ${details.binaryFormat}`);
    }
    if (details.binaryStructure) {
        lines.push(`  Structure: ${details.binaryStructure}`);
    }
    if (details.binaryChanges && details.binaryChanges.length > 0) {
        lines.push(`  Changes: ${details.binaryChanges.join("; ")}`);
    } else if (!details.binaryStructure && details.binarySummary) {
        lines.push(`  Details: ${details.binarySummary}`);
    }

    return lines.join("\n");
}