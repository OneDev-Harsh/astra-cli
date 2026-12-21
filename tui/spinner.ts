import chalk from "chalk";

// ── Biological Neuro-States ───────────────────────────────────────────────
const METABOLIC_RATES = {
    HYPER: 45,   
    STEADY: 75,  
    STRESSED: 110, 
    HIBERNATE: 180 
};

const MOODS = {
    PULSE:   ["⬖", "⬘", "⬗", "⬙"],
    CRAWL:   ["•««««", "»•«««", "»»•««", "»»»•«", "»»»»•", "»»»•«", "»»•««", "»•«««"],
    TWITCH:  ["⤜•⤛  ", " ⤜•⤛ ", "  ⤜•⤛", " ⤜•⤛ "],
    SIGH:    ["⦾🪶   ", " ⦾🪶  ", "  ⦾🪶 ", "   ⦾🪶", "  ⦾🪶 ", " ⦾🪶  "]
};

const C = {
    vitality: (pct: number) => {
        if (pct < 0.4) return chalk.bold.hex("#a78bfa"); 
        if (pct < 0.7) return chalk.bold.hex("#38bdf8"); 
        if (pct < 0.9) return chalk.bold.hex("#fb7185"); 
        return chalk.bold.hex("#f43f5e");               
    },
    text: chalk.hex("#f3f4f6"),
    dim: chalk.hex("#4b5563"),
    success: chalk.bold.hex("#34d399"),
    error: chalk.bold.hex("#ef4444"),
    telemetry: chalk.hex("#60a5fa"),
    streamActive: chalk.bold.hex("#4ade80"),   
    streamBullet: chalk.hex("#22c55e"),        
};

function formatElapsed(ms: number): string {
    const s = Math.floor(ms / 1000);
    const dec = Math.floor((ms % 1000) / 100);
    return `${s}.${dec}s`;
}

// Match CSI, OSC, and 2-byte ESC sequences so truncation never counts or splits ANSI codes
const ANSI_ESCAPE_RE = /\u001B(?:\[[0-9;?]*[ -/]*[@-~]|\][^\u0007\u001B]*(?:\u0007|\u001B\\)|[@-Z\\-_])/g;
const graphemeSegmenter = typeof Intl !== "undefined" && "Segmenter" in Intl
    ? new Intl.Segmenter(undefined, { granularity: "grapheme" })
    : null;

function isWideCodePoint(cp: number): boolean {
    return (
        (cp >= 0x1100 && cp <= 0x115f) ||
        cp === 0x2329 || cp === 0x232a ||
        (cp >= 0x2600 && cp <= 0x27bf) ||
        (cp >= 0x2e80 && cp <= 0x303e) ||
        (cp >= 0x3041 && cp <= 0x33ff) ||
        (cp >= 0x3400 && cp <= 0x4dbf) ||
        (cp >= 0x4e00 && cp <= 0xa4cf) ||
        (cp >= 0xac00 && cp <= 0xd7a3) ||
        (cp >= 0xf900 && cp <= 0xfaff) ||
        (cp >= 0xfe10 && cp <= 0xfe6f) ||
        (cp >= 0xff01 && cp <= 0xff60) ||
        (cp >= 0xffe0 && cp <= 0xffe6) ||
        (cp >= 0x1f000 && cp <= 0x1fbff) ||
        (cp >= 0x20000 && cp <= 0x3fffd)
    );
}

function graphemeDisplayWidth(grapheme: string): number {
    let maxWidth = 0;
    for (const ch of grapheme) {
        const cp = ch.codePointAt(0) ?? 0;
        // Zero-width joiners, combining marks, variation selectors, and control chars
        if (
            cp < 0x20 ||
            (cp >= 0x7f && cp < 0xa0) ||
            cp === 0x200d ||
            (cp >= 0xfe00 && cp <= 0xfe0f) ||
            (cp >= 0x0300 && cp <= 0x036f)
        ) {
            continue;
        }
        const w = isWideCodePoint(cp) ? 2 : 1;
        if (w > maxWidth) maxWidth = w;
    }
    return maxWidth;
}

function splitGraphemes(text: string): string[] {
    if (graphemeSegmenter) {
        return Array.from(graphemeSegmenter.segment(text), (s) => s.segment);
    }
    return Array.from(text);
}

/**
 * Truncate a string containing ANSI escape sequences to `maxCols` visible
 * terminal columns without splitting escape codes or leaving unclosed SGR styles.
 */
export function truncateAnsi(input: string, maxCols: number): string {
    if (maxCols <= 0) return "";

    let out = "";
    let visibleCols = 0;
    let truncated = false;
    let lastIndex = 0;

    ANSI_ESCAPE_RE.lastIndex = 0;
    let match: RegExpExecArray | null;

    const appendPlain = (segment: string): boolean => {
        for (const grapheme of splitGraphemes(segment)) {
            const w = graphemeDisplayWidth(grapheme);
            if (visibleCols + w > maxCols) {
                truncated = true;
                return false;
            }
            out += grapheme;
            visibleCols += w;
        }
        return true;
    };

    while ((match = ANSI_ESCAPE_RE.exec(input)) !== null) {
        if (match.index > lastIndex) {
            if (!appendPlain(input.slice(lastIndex, match.index))) break;
        }
        out += match[0];
        lastIndex = ANSI_ESCAPE_RE.lastIndex;
    }

    if (!truncated && lastIndex < input.length) {
        appendPlain(input.slice(lastIndex));
    }

    if (truncated) {
        out += "\u001B[0m";
    }

    return out;
}

export interface TokenState {
    inputConfirmed: number;
    outputConfirmed: number;
    liveChunks: number;
    streaming: boolean;
}

const INITIAL_TOKEN_STATE: TokenState = Object.freeze({
    inputConfirmed: 0,
    outputConfirmed: 0,
    liveChunks: 0,
    streaming: false,
});

export interface LanguageModelUsage {
    promptTokens?: number;
    completionTokens?: number;
    inputTokens?: number;
    outputTokens?: number;
}

export interface SpinnerContext {
    updateMessage: (msg: string) => void;
    updateMetric: (metric: string) => void;
    incrementOutputChunk: () => void;
    writeStreamChunk: (chunk: string) => void;
    writeReasoningChunk: (chunk: string) => void;
    updateTokens: (usage: LanguageModelUsage) => void;
    logStep: (text: string) => void;
}

export interface SpinnerOptions {
    message: string;
    doneMessage?: string;
    failMessage?: string;
    hideTime?: boolean;
}

const activeLoaders: AutonomousLoader[] = [];
let exitCursorHookRegistered = false;

function ensureExitCursorHook(): void {
    if (exitCursorHookRegistered) return;
    exitCursorHookRegistered = true;
    process.on("exit", () => {
        if (activeLoaders.some((loader) => loader.needsCursorRestore())) {
            try {
                process.stdout.write("\u001B[?25h");
            } catch {
                // Ignore stdout errors on process shutdown
            }
        }
    });
}

class AutonomousLoader {
    private timer: ReturnType<typeof setTimeout> | null = null;
    private currentInterval = METABOLIC_RATES.STEADY;
    private tickCount = 0;
    private startTime = 0;
    private message: string;
    private metric = "";
    private readonly showTime: boolean;
    private tokenState: TokenState = { ...INITIAL_TOKEN_STATE };

    // Tracks active stdout text & reasoning streaming independently from token telemetry
    private isWritingStream = false;
    private streamHasOutput = false;
    private lastStreamEndedWithNewline = false;
    private isWritingReasoning = false;
    private reasoningHasOutput = false;
    private lastReasoningEndedWithNewline = false;
    private spinnerLineDirty = false;
    private paused = false;
    private stopped = false;
    private cursorHidden = false;

    constructor(message: string, showTime = true) {
        this.message = message;
        this.showTime = showTime;
    }

    private get isTTY(): boolean {
        return Boolean(process.stdout.isTTY);
    }

    get elapsed(): number {
        return Date.now() - this.startTime;
    }

    public needsCursorRestore(): boolean {
        return this.cursorHidden;
    }

    private hideCursor(): void {
        if (this.isTTY && !this.cursorHidden) {
            process.stdout.write("\u001B[?25l");
            this.cursorHidden = true;
        }
    }

    private showCursor(): void {
        if (this.isTTY && this.cursorHidden) {
            process.stdout.write("\u001B[?25h");
            this.cursorHidden = false;
        }
    }

    public updateMessage(msg: string) {
        this.message = msg;
    }

    public updateMetric(metric: string) {
        this.metric = metric;
    }

    public incrementOutputChunk() {
        this.tokenState.liveChunks++;
        this.tokenState.streaming = true;
    }

    private finishReasoningLine(): void {
        if (!this.isWritingReasoning) return;
        if (this.reasoningHasOutput && !this.lastReasoningEndedWithNewline) {
            process.stdout.write("\n");
        }
        this.isWritingReasoning = false;
        this.reasoningHasOutput = false;
        this.lastReasoningEndedWithNewline = false;
    }

    private finishStreamLine(): void {
        this.finishReasoningLine();
        if (!this.isWritingStream) return;
        if (this.streamHasOutput && !this.lastStreamEndedWithNewline) {
            process.stdout.write("\n");
        }
        this.isWritingStream = false;
        this.streamHasOutput = false;
        this.lastStreamEndedWithNewline = false;
        this.tokenState.streaming = false;
        this.tokenState.liveChunks = 0;
    }

    private clearSpinnerLine(): void {
        if (this.isTTY && this.spinnerLineDirty) {
            process.stdout.write("\r\u001B[K");
            this.spinnerLineDirty = false;
        }
    }

    public writeReasoningChunk(chunk: string) {
        if (!chunk || this.stopped) return;

        if (!this.isWritingReasoning) {
            this.isWritingReasoning = true;
            this.reasoningHasOutput = false;
            this.lastReasoningEndedWithNewline = false;
            if (this.isTTY && !this.paused) {
                this.clearSpinnerLine();
                this.showCursor();
            }
            process.stdout.write(chalk.dim("  [thinking] "));
        }

        process.stdout.write(chalk.dim(chunk));
        this.reasoningHasOutput = true;
        this.lastReasoningEndedWithNewline = chunk.endsWith("\n");
    }

    public writeStreamChunk(chunk: string) {
        if (!chunk || this.stopped) return;

        if (this.isWritingReasoning) {
            this.finishReasoningLine();
        }

        this.tokenState.liveChunks++;
        this.tokenState.streaming = true;

        if (!this.isWritingStream) {
            this.isWritingStream = true;
            this.streamHasOutput = false;
            this.lastStreamEndedWithNewline = false;
            if (this.isTTY && !this.paused) {
                // Clear the spinner row once before raw text streaming begins;
                // do not project a spinner below streamed lines (scrolling invalidates saved cursor positions).
                this.clearSpinnerLine();
                this.showCursor();
            }
        }

        process.stdout.write(chunk);
        this.streamHasOutput = true;
        this.lastStreamEndedWithNewline = chunk.endsWith("\n");
    }

    public logStep(text: string) {
        if (this.isWritingReasoning) {
            this.finishReasoningLine();
        }
        if (this.isWritingStream) {
            this.finishStreamLine();
        }
        if (this.isTTY) {
            const prefix = this.spinnerLineDirty ? "\r\u001B[K" : "";
            this.spinnerLineDirty = false;
            process.stdout.write(`${prefix}${text}\n`);
            if (!this.stopped && !this.paused && text !== "") {
                this.hideCursor();
                this.render();
            }
        } else {
            process.stdout.write(`${text}\n`);
        }
    }

    public updateTokens(usage: LanguageModelUsage) {
        const raw = usage as any;
        const inTokens  = raw.inputTokens   ?? raw.promptTokens     ?? 0;
        const outTokens = raw.outputTokens   ?? raw.completionTokens ?? 0;

        this.tokenState.inputConfirmed  += inTokens;
        this.tokenState.outputConfirmed += outTokens;

        this.tokenState.liveChunks = 0;
    }

    public getTokenSnapshot(): Readonly<TokenState> {
        return { ...this.tokenState };
    }

    start(): void {
        this.startTime = Date.now();
        this.tickCount = 0;
        this.stopped = false;
        this.paused = false;
        this.isWritingStream = false;
        this.streamHasOutput = false;
        this.lastStreamEndedWithNewline = false;
        this.isWritingReasoning = false;
        this.reasoningHasOutput = false;
        this.lastReasoningEndedWithNewline = false;
        this.spinnerLineDirty = false;
        this.tokenState = { ...INITIAL_TOKEN_STATE };

        if (this.isTTY) {
            ensureExitCursorHook();
            this.hideCursor();
            this.loop();
        }
    }

    public pause(): void {
        if (this.stopped || this.paused) return;
        this.paused = true;
        if (this.timer) {
            clearTimeout(this.timer);
            this.timer = null;
        }
        if (this.isWritingStream || this.isWritingReasoning) {
            this.finishStreamLine();
        } else {
            this.clearSpinnerLine();
        }
        this.showCursor();
    }

    public resume(): void {
        if (this.stopped || !this.paused) return;
        this.paused = false;
        if (this.isTTY) {
            this.hideCursor();
            this.loop();
        }
    }

    public halt(): void {
        if (this.timer) {
            clearTimeout(this.timer);
            this.timer = null;
        }
        if (this.isWritingStream || this.isWritingReasoning) {
            this.finishStreamLine();
        } else if (!this.paused) {
            this.clearSpinnerLine();
        }
    }

    private loop(): void {
        if (this.stopped || this.paused || !this.isTTY) return;

        if (!this.isWritingStream && !this.isWritingReasoning) {
            this.render();
        }
        this.tickCount++;

        const fatigue = Math.min(this.elapsed / 12000, 1.0);
        
        let targetInterval = METABOLIC_RATES.STEADY;
        if (fatigue < 0.15) targetInterval = METABOLIC_RATES.HYPER;
        else if (fatigue > 0.8) targetInterval = METABOLIC_RATES.HIBERNATE;
        else if (fatigue > 0.5) targetInterval = METABOLIC_RATES.STRESSED;

        this.currentInterval = Math.round(this.currentInterval * 0.7 + targetInterval * 0.3);
        this.timer = setTimeout(() => this.loop(), this.currentInterval);
    }

    private render(): void {
        if (!this.isTTY || this.isWritingStream || this.isWritingReasoning || this.paused || this.stopped) return;

        const ms = this.elapsed;
        const fatigue = Math.min(ms / 12000, 1.0);
        let shape = "";
        
        if (fatigue > 0.8) {
            shape = MOODS.SIGH[Math.floor(this.tickCount / 2) % MOODS.SIGH.length] ?? "";
        } else if (fatigue > 0.5) {
            shape = MOODS.TWITCH[this.tickCount % MOODS.TWITCH.length] ?? "";
        } else if (fatigue > 0.15) {
            shape = MOODS.CRAWL[this.tickCount % MOODS.CRAWL.length] ?? "";
        } else {
            shape = MOODS.PULSE[this.tickCount % MOODS.PULSE.length] ?? "";
        }

        const ts = this.tokenState;
        const effectiveOutput = ts.outputConfirmed + ts.liveChunks;

        let tokenDisplay = "";
        if (ts.inputConfirmed > 0 || effectiveOutput > 0) {
            const inPart = C.dim(`↑${ts.inputConfirmed}`);
            let outPart: string;
            if (ts.streaming) {
                const bullet = this.tickCount % 2 === 0 ? C.streamBullet("●") : " ";
                outPart = C.streamActive(`↓${effectiveOutput}`) + " " + bullet;
            } else {
                outPart = C.dim(`↓${effectiveOutput}`);
            }
            tokenDisplay = ` ${C.dim("·")} ${inPart} ${outPart} ${C.dim("tokens")}`;
        }

        const telemetry = this.metric ? ` ${C.dim("➔")} ${C.telemetry(this.metric)}` : "";
        const ageIndicator = this.showTime ? ` ${C.dim(`[${formatElapsed(ms)}]`)}` : "";

        const coreNode = C.vitality(fatigue)(shape);
        const line = `  ${coreNode}  ${C.text(this.message)}${tokenDisplay}${telemetry}${ageIndicator}`;

        const cols = process.stdout.columns || 80;
        const truncatedLine = truncateAnsi(line, Math.max(1, cols - 1));

        process.stdout.write(`\r\u001B[K${truncatedLine}`);
        this.spinnerLineDirty = true;
    }

    stop(finalLine: string): void {
        this.stopped = true;
        this.halt();
        if (this.isTTY) {
            const prefix = this.spinnerLineDirty ? "\r\u001B[K" : "";
            this.spinnerLineDirty = false;
            process.stdout.write(`${prefix}${finalLine}\n`);
            this.showCursor();
        } else {
            process.stdout.write(`${finalLine}\n`);
        }
    }
}

/**
 * Temporarily pause any active terminal spinner (e.g., before showing interactive prompts),
 * then resume it when `task` finishes.
 */
export async function withSpinnerPaused<T>(task: () => Promise<T>): Promise<T> {
    const top = activeLoaders[activeLoaders.length - 1];
    if (!top) {
        return task();
    }
    top.pause();
    try {
        return await task();
    } finally {
        top.resume();
    }
}

export async function withSpinner<T>(
    opts: SpinnerOptions,
    task: (ctx: SpinnerContext) => Promise<T>,
): Promise<T> {
    const parent = activeLoaders[activeLoaders.length - 1];
    if (parent) {
        parent.pause();
    }

    const loader = new AutonomousLoader(opts.message, !opts.hideTime);
    activeLoaders.push(loader);
    loader.start();

    const ctx: SpinnerContext = {
        updateMessage: (msg) => loader.updateMessage(msg),
        updateMetric: (metric) => loader.updateMetric(metric),
        incrementOutputChunk: () => loader.incrementOutputChunk(),
        writeStreamChunk: (chunk) => loader.writeStreamChunk(chunk),
        writeReasoningChunk: (chunk) => loader.writeReasoningChunk(chunk),
        updateTokens: (usage) => loader.updateTokens(usage),
        logStep: (text) => loader.logStep(text)
    };

    try {
        const result = await task(ctx);
        loader.halt();

        const totalTime = loader.elapsed;
        const elapsedStr = formatElapsed(totalTime);
        const tokens = loader.getTokenSnapshot();
        
        if (tokens.inputConfirmed > 0 || tokens.outputConfirmed > 0) {
            const totalInOut = tokens.inputConfirmed + tokens.outputConfirmed;
            const seconds = totalTime / 1000;
            const velocity = seconds > 0 ? Math.round(totalInOut / seconds) : 0;

            const summaryLine =
                `    ${C.dim("·")} ` +
                `${C.dim("↑")}${C.telemetry(String(tokens.inputConfirmed))} ` +
                `${C.dim("↓")}${C.telemetry(String(tokens.outputConfirmed))} ` +
                `${C.dim("tokens")}  ` +
                `${C.dim("·")} ` +
                `⚡${C.success(String(velocity))} ${C.dim("tok/s")}`;

            if (process.stdout.isTTY) {
                process.stdout.write(`\r\u001B[K${summaryLine}\n`);
            } else {
                process.stdout.write(`${summaryLine}\n`);
            }
        }

        let endingIcon = "🌱";
        if (totalTime < 800) endingIcon = "⚡"; 
        else if (totalTime > 6000) endingIcon = "🧘";

        const done = opts.doneMessage
            ? ` ${endingIcon} ${C.success("●")} ${C.text(opts.message)} ${C.dim(`— ${opts.doneMessage}`)} ${C.dim(`(${elapsedStr})`)}`
            : ` ${endingIcon} ${C.success("●")} ${C.text(opts.message)} ${C.dim(`(${elapsedStr})`)}`;
            
        loader.stop(done);
        return result;
    } catch (e) {
        loader.halt();
        const elapsedStr = formatElapsed(loader.elapsed);
        const fail = opts.failMessage
            ? ` 🌋 ${C.error("✘")} ${C.text(opts.message)} ${C.dim(`— ${opts.failMessage}`)} ${C.dim(`(${elapsedStr})`)}`
            : ` 🌋 ${C.error("✘")} ${C.text(opts.message)} ${C.dim(`— system rupture (${elapsedStr})`)}`;
            
        loader.stop(fail);
        throw e;
    } finally {
        const idx = activeLoaders.lastIndexOf(loader);
        if (idx !== -1) {
            activeLoaders.splice(idx, 1);
        }
        if (parent) {
            parent.resume();
        }
    }
}
