import { select, isCancel, confirm } from "@clack/prompts";
import chalk from "chalk";
import figlet from "figlet";
import { getEnv, isLocalProvider, resolveProviderConfigSafe } from "../ai";
import { runCliMode } from "../modes/cli";
import { getResumableSession, formatSessionLine } from "../session";
import { setPendingResumeSessionId, setSkipAutoResumeFlag } from "../session/runtime-flags";
import { withSpinner } from "./spinner"; // Custom high-fidelity spinner
import { getUiAdapter } from "./ui-manager";
import pkg from "../package.json" with { type: "json" };

const BANNER_FONT = "ANSI Shadow";

// ── Clean & Minimal Color Palette ─────────────────────────────────────────
const C = {
    brand: chalk.bold.hex("#a78bfa"),    // Vibrant clean violet
    text: chalk.hex("#f3f4f6"),         // Off-white for high readability
    dim: chalk.hex("#6b7280"),          // Subtle gray for secondary metadata
    success: chalk.bold.hex("#34d399"),  // Emerald green accent
    warning: chalk.bold.hex("#fbbf24"),  // Amber yellow for attention items
    border: chalk.hex("#374151"),       // Sleek border tone for Claude-like cards
};

/**
 * Interpolates between two hex colors by a factor t ∈ [0, 1].
 */
function lerpHex(from: string, to: string, t: number): string {
    const f = from.replace("#", "");
    const t2 = to.replace("#", "");
    const r = Math.round(parseInt(f.slice(0, 2), 16) + (parseInt(t2.slice(0, 2), 16) - parseInt(f.slice(0, 2), 16)) * t);
    const g = Math.round(parseInt(f.slice(2, 4), 16) + (parseInt(t2.slice(2, 4), 16) - parseInt(f.slice(2, 4), 16)) * t);
    const b = Math.round(parseInt(f.slice(4, 6), 16) + (parseInt(t2.slice(4, 6), 16) - parseInt(f.slice(4, 6), 16)) * t);
    return `#${r.toString(16).padStart(2, "0")}${g.toString(16).padStart(2, "0")}${b.toString(16).padStart(2, "0")}`;
}

// ── Star Field ──────────────────────────────────────────────────────────────
type Star = { col: number; row: number; phaseOffset: number; speed: number };

const STAR_GLYPHS = ["·", "·", "+", "✦", "✧", "✦", "★"];
const STAR_COLORS = ["#3b2f6e", "#4c3a8a", "#7c5cbf", "#a78bfa", "#c4b0fd", "#e0d4ff"];

function buildStarField(lineCount: number): Star[] {
    let seed = 0xdeadbeef;
    const rand = () => {
        seed ^= seed << 13;
        seed ^= seed >> 17;
        seed ^= seed << 5;
        return (seed >>> 0) / 0xffffffff;
    };

    const stars: Star[] = [];
    const density = 3; 
    for (let row = 0; row < lineCount; row++) {
        for (let i = 0; i < density; i++) {
            stars.push({
                row,
                col:         Math.floor(rand() * 38) + 2,
                phaseOffset: rand() * Math.PI * 2,
                speed:       0.6 + rand() * 1.2,
            });
        }
    }
    return stars;
}

function renderStar(star: Star, time: number): string {
    const brightness = 0.5 + 0.5 * Math.sin(time * star.speed + star.phaseOffset);
    const glyphIdx   = Math.floor(brightness * (STAR_GLYPHS.length - 1));
    const colorIdx   = Math.floor(brightness * (STAR_COLORS.length - 1));
    return chalk.hex(STAR_COLORS[colorIdx]!)(STAR_GLYPHS[glyphIdx]);
}

function buildStarSidebar(stars: Star[], lineCount: number, time: number): string[] {
    const WIDTH = 42;
    const rows: (string)[][] = Array.from({ length: lineCount }, () => Array(WIDTH).fill(" "));
    for (const star of stars) {
        if (star.row < lineCount && star.col < WIDTH) {
            rows[star.row]![star.col] = renderStar(star, time);
        }
    }
    return rows.map((cols) => cols.join(""));
}

let _starField: Star[] | null = null;
let _cachedBannerAscii: string | null = null;

export function generateBannerAsciiSync(): string {
    if (_cachedBannerAscii !== null) return _cachedBannerAscii;
    try {
        _cachedBannerAscii = figlet.textSync("astra", { font: BANNER_FONT });
    } catch {
        _cachedBannerAscii = figlet.textSync("astra", { font: "Standard" });
    }
    return _cachedBannerAscii;
}

export function getActiveProviderSummary(): string {
    const resolved = resolveProviderConfigSafe();
    if (!resolved) return "Not configured (run: astra setup)";

    if (isLocalProvider(resolved.provider)) {
        const backend = resolved.backend ?? resolved.provider;
        return resolved.modelId
            ? `Local (${backend}) · ${resolved.modelId}`
            : `Local (${backend}) · no model set`;
    }

    if (resolved.provider === "sandbox") {
        return `Sandbox · ${resolved.modelId}`;
    }

    if (resolved.modelId && getEnv("OPENROUTER_API_KEY")) {
        return `OpenRouter · ${resolved.modelId}`;
    }

    if (getEnv("OPENROUTER_API_KEY")) {
        return "OpenRouter · no default model";
    }

    return "Not configured (run: astra setup)";
}

/**
 * Pure line-array generator for Astra's glittering-stars startup banner,
 * shared cleanly by both `legacy` wakeup and `enhanced` welcome screen.
 */
export function renderGlitterBannerFrame(
    ascii: string,
    phase: number,
    time: number,
    options?: { align?: "left" | "center"; viewportCols?: number },
): string[] {
    const color = lerpHex("#2e1f5e", "#a78bfa", phase);
    const lines = ascii.split("\n").filter((l) => l.trim().length > 0);

    if (!_starField || _starField.length === 0) _starField = buildStarField(Math.max(1, lines.length));
    const sidebar = buildStarSidebar(_starField, lines.length, time);

    const out: string[] = [];
    const rawArtLines = lines.map((line, i) => `${chalk.bold.hex(color)(line)}  ${sidebar[i] ?? ""}`);
    const providerSummary = getActiveProviderSummary();
    const lineText = `Version ${pkg.version} │ ● ${providerSummary}`;
    const maxInner = 56;
    const clipped = lineText.length > maxInner ? lineText.slice(0, maxInner - 1) + "…" : lineText;
    const pad = " ".repeat(Math.max(0, maxInner - clipped.length));
    const dotIdx = clipped.indexOf("●");
    const rendered =
        dotIdx === -1
            ? C.dim(clipped)
            : `${C.dim(clipped.slice(0, dotIdx))}${chalk.hex("#34d399")("●")}${C.dim(clipped.slice(dotIdx + 1))}`;

    const cardLines = [
        `${C.border("┌────────────────────────────────────────────────────────────┐")}`,
        `${C.border("│")}  ${C.brand("ASTRA")} ${C.dim("•")} ${C.text("AI-Native Development Environment")}                 ${C.border("│")}`,
        `${C.border("│")}  ${rendered}${pad}  ${C.border("│")}`,
        `${C.border("└────────────────────────────────────────────────────────────┘")}`,
    ];

    const alignLine = (plainWidthEstimate: number, raw: string): string => {
        if (options?.align === "center" && options.viewportCols && options.viewportCols > plainWidthEstimate + 4) {
            const leftPad = Math.floor((options.viewportCols - plainWidthEstimate) / 2);
            return `${" ".repeat(Math.max(0, leftPad))}${raw}`;
        }
        return `  ${raw}`;
    };

    // Approximate art width using raw line length + 44 star sidebar chars
    const maxArtCols = Math.max(...lines.map((l) => l.length + 44), 62);
    for (let i = 0; i < rawArtLines.length; i++) {
        out.push(alignLine((lines[i]?.length ?? 0) + 44, rawArtLines[i] ?? ""));
    }
    out.push("");
    for (const card of cardLines) {
        out.push(alignLine(Math.min(62, maxArtCols), card));
    }
    return out;
}

/**
 * Prints the banner with clean typographic metadata grids mirroring Claude's desktop layout.
 */
function drawBanner(ascii: string, phase: number, time: number): void {
    const frameLines = renderGlitterBannerFrame(ascii, phase, time);
    console.clear();
    console.log();
    for (const line of frameLines) {
        console.log(line);
    }
    console.log();
}

export async function printBanner(ascii: string): Promise<void> {
    const DURATION_MS = 1400; // Slightly faster for a snappier interface response
    const FPS = 30;
    const INTERVAL = Math.round(1000 / FPS);
    const steps = Math.round(DURATION_MS / INTERVAL);
    const startTime = Date.now();

    await new Promise<void>((resolve) => {
        let step = 0;
        const timer = setInterval(() => {
            if (step > steps) {
                clearInterval(timer);
                drawBanner(ascii, 1, (Date.now() - startTime) / 1000);
                resolve();
                return;
            }
            const phase = 0.5 + 0.5 * Math.cos((step / steps) * 2 * Math.PI);
            const time  = (Date.now() - startTime) / 1000;
            drawBanner(ascii, phase, time);
            step++;
        }, INTERVAL);
    });
}

async function initializeSystem(): Promise<string> {
    return await withSpinner(
        {
            message: "Configuring development workspace...",
            doneMessage: "Workspace configured.",
            failMessage: "Initialization failed. Reverting to standard canvas.",
        },
        async (ctx) => {
            await new Promise((resolve) => setTimeout(resolve, 400));
            ctx.updateMetric("Indexing project architecture");
            
            let ascii = "";
            try {
                ascii = figlet.textSync("astra", { font: BANNER_FONT });
            } catch {
                ascii = figlet.textSync("astra", { font: "Standard" });
            }
            
            await new Promise((resolve) => setTimeout(resolve, 300));
            ctx.updateMetric("Environment ready");
            return ascii;
        }
    );
}

export async function runWakeup() {
    console.clear();
    const ascii = await initializeSystem();

    while (true) {
        console.clear();
        await printBanner(ascii);

        // Check for resumable session states
        const recent = getResumableSession(process.cwd());
        if (recent && recent.status === "interrupted") {
            // Claude UX refinement: Interrupted sessions structured as clean, boxed callout cards
            console.log(`  ${C.warning("┌── Interrupted Session Detected ────────────────────────────")}`);
            console.log(`  ${C.warning("│")}  ${C.text("Goal:")} ${C.text(recent.lastGoal.slice(0, 50))}...`);
            console.log(`  ${C.warning("│")}  ${C.dim(formatSessionLine(recent))}`);
            console.log(`  ${C.warning("└────────────────────────────────────────────────────────────")}\n`);
            
            const resume = await confirm({
                message: "Would you like to resume this pipeline?",
                initialValue: true,
            });
            
            if (!isCancel(resume) && resume) {
                setSkipAutoResumeFlag(false);
                setPendingResumeSessionId(recent.id);
                console.log(`\n  ${C.dim("› Re-attaching to execution context...")}\n`);
                const outcome = await runCliMode();
                if (outcome === "switch-enhanced") {
                    const { runInteractiveSession } = await import("./interactive-session.ts");
                    await runInteractiveSession({ initialUiMode: "enhanced", carryover: getUiAdapter().getCarryover() });
                    return;
                }
                continue;
            }
            setPendingResumeSessionId(undefined);
            setSkipAutoResumeFlag(true);
            console.log(); // Spacing if rejected
        }

        // Clean interactive execution select layout
        const mode = await select({
            message: "Select an execution mode to proceed:",
            options: [
                { value: "cli", label: "Interactive CLI Mode", hint: "Full workspace context" },
                { value: "enhanced", label: "Enhanced TUI Mode", hint: "Anchored command box + live goals rail" },
                { value: "exit", label: "Exit Application", hint: "Safely teardown session" }
            ]
        });

        if (isCancel(mode) || mode === "exit") {
            console.log(`\n  ${C.dim("✓ Session closed cleanly. Goodbye.")}\n`);
            return;
        }

        if (mode === "enhanced") {
            const { runInteractiveSession } = await import("./interactive-session.ts");
            await runInteractiveSession({ initialUiMode: "enhanced", carryover: getUiAdapter().getCarryover() });
            return;
        }

        if (mode === "cli") {
            console.log(`\n  ${C.dim("› Booting runtime terminal...")}\n`);
            const outcome = await runCliMode();
            if (outcome === "switch-enhanced") {
                const { runInteractiveSession } = await import("./interactive-session.ts");
                await runInteractiveSession({ initialUiMode: "enhanced", carryover: getUiAdapter().getCarryover() });
                return;
            }
            continue;
        }
    }
}