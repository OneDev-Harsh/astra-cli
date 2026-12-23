import { getConfig, type ShellPolicyMode } from "../../config/index.ts";
import { getEnv, getProcessEnvOnly } from "../../ai/config-loader.ts";

export type ShellRisk = "safe_readonly" | "mutating" | "blocked";

export interface ShellCommandClassification {
  risk: ShellRisk;
  reason: string;
  normalizedCommand: string;
}

let _runtimeShellPolicy: ShellPolicyMode | undefined;

export function setRuntimeShellPolicy(policy: ShellPolicyMode | undefined): void {
  _runtimeShellPolicy = policy;
}

export function getRuntimeShellPolicy(): ShellPolicyMode | undefined {
  return _runtimeShellPolicy;
}

export function parseShellPolicyMode(raw: string | undefined): ShellPolicyMode | undefined {
  if (!raw) return undefined;
  const normalized = raw.trim().toLowerCase();
  if (normalized === "ask" || normalized === "allow-readonly" || normalized === "allow-all") {
    return normalized;
  }
  throw new Error(
    `Invalid shell policy "${raw}". Use: ask, allow-readonly, or allow-all.`,
  );
}

/**
 * Resolve effective shell policy following Astra's config precedence:
 * 1. CLI `--shell-policy`
 * 2. External process `ASTRA_SHELL_POLICY`
 * 3. Layered `astra.json` `safety.shellPolicy`
 * 4. `.env` `ASTRA_SHELL_POLICY`
 * 5. Default (`"ask"`)
 */
export function resolveShellPolicy(explicit?: ShellPolicyMode): ShellPolicyMode {
  if (explicit) return explicit;
  if (_runtimeShellPolicy) return _runtimeShellPolicy;

  const shellPolicyEnv = parseShellPolicyMode(getProcessEnvOnly("ASTRA_SHELL_POLICY"));
  if (shellPolicyEnv) return shellPolicyEnv;

  const configPolicy = getConfig().safety?.shellPolicy;
  if (configPolicy) return configPolicy;

  const dotenvPolicy = parseShellPolicyMode(getEnv("ASTRA_SHELL_POLICY"));
  return dotenvPolicy ?? "ask";
}

const BLOCKED_PATTERNS: Array<{ pattern: RegExp; reason: string }> = [
  {
    pattern: /\brm\s+(?:-[^\s]*(?:r|f)[^\s]*\s+)*(?:\/+(?:\*+)?|~(?:\/\*?)?|\$HOME\b|["']?%USERPROFILE%["']?|[a-z]:\\(?:\*|\s|$|["']))/i,
    reason: "Recursive/forced deletion targeting filesystem root or home directory is blocked.",
  },
  {
    pattern: /\brm\s+(?:-[^\s]*r[^\s]*f|-[^\s]*f[^\s]*r)(?:[^\s]*)\s+(?:\/(?:\s|$|\*)|~|\$HOME)/i,
    reason: "Recursive forced root/home deletion is blocked.",
  },
  {
    pattern: /\bmkfs(?:\.[a-z0-9_]+)?\b/i,
    reason: "Disk formatting via mkfs is blocked.",
  },
  {
    pattern: /(?:^|[;&|]\s*|\s)dd\s+[^\r\n]*\bif=/i,
    reason: "Raw block-level disk copying via dd is blocked.",
  },
  {
    pattern: /:\(\)\s*\{[^}]*:\s*\|\s*:[^}]*\}\s*;?\s*:/,
    reason: "Fork bomb pattern is blocked.",
  },
  {
    pattern: /\bformat\s+[a-z]:/i,
    reason: "Drive formatting via format is blocked.",
  },
  {
    pattern: /\bremove-item\b[^\r\n]*(?:-(?:recurse|r)\b[^\r\n]*-(?:force|fo)\b|-(?:force|fo)\b[^\r\n]*-(?:recurse|r)\b)[^\r\n]*(?:[a-z]:\\?(?:\*|\s|$|["'])|~\b|\$env:userprofile)/i,
    reason: "Destructive recursive drive/home deletion via Remove-Item is blocked.",
  },
  {
    pattern: /\b(?:rd|rmdir)\b[^\r\n]*\/s[^\r\n]*\b[a-z]:\\(?:\s|$|["'])/i,
    reason: "Recursive drive deletion via rd/rmdir is blocked.",
  },
  {
    pattern: /\bdiskpart\b/i,
    reason: "Disk partitioning via diskpart is blocked.",
  },
];

/**
 * Scan raw command text for shell control operators, chaining, redirection,
 * command substitution, and line breaks before running any allowlist logic.
 */
function findShellMetacharacterIssue(command: string): string | null {
  let inSingle = false;
  let inDouble = false;

  for (let i = 0; i < command.length; i++) {
    const ch = command[i]!;
    const next = command[i + 1] ?? "";

    if (ch === "\n" || ch === "\r" || ch === "\0") {
      return "Command contains newline or control characters.";
    }

    if (ch === "\\" && !inSingle && i + 1 < command.length) {
      i++;
      continue;
    }

    if (ch === "'" && !inDouble && process.platform !== "win32") {
      inSingle = !inSingle;
      continue;
    }

    if (ch === '"' && !inSingle) {
      inDouble = !inDouble;
      continue;
    }

    if (!inSingle) {
      if (ch === "`" || (ch === "$" && next === "(")) {
        return "Command contains command substitution syntax (` or $()).";
      }
    }

    if (!inSingle && !inDouble) {
      if (
        (ch === "&" && next === "&") ||
        (ch === "|" && next === "|") ||
        ch === ";" ||
        ch === "|" ||
        ch === ">" ||
        ch === "<" ||
        ch === "&"
      ) {
        return `Command contains shell operator "${ch === next ? ch + next : ch}".`;
      }
    }
  }

  if (inSingle || inDouble) {
    return "Command has an unclosed quote literal.";
  }

  return null;
}

/**
 * Split a clean, metacharacter-free command into shell-like tokens respecting quotes.
 */
function tokenizeCommand(command: string): string[] {
  const tokens: string[] = [];
  let current = "";
  let inSingle = false;
  let inDouble = false;
  let hasToken = false;

  for (let i = 0; i < command.length; i++) {
    const ch = command[i]!;

    if (ch === "\\" && !inSingle && i + 1 < command.length) {
      current += command[++i];
      hasToken = true;
      continue;
    }
    if (ch === "'" && !inDouble) {
      inSingle = !inSingle;
      hasToken = true;
      continue;
    }
    if (ch === '"' && !inSingle) {
      inDouble = !inDouble;
      hasToken = true;
      continue;
    }
    if (!inSingle && !inDouble && /\s/.test(ch)) {
      if (hasToken) {
        tokens.push(current);
        current = "";
        hasToken = false;
      }
      continue;
    }
    current += ch;
    hasToken = true;
  }

  if (hasToken) {
    tokens.push(current);
  }

  return tokens;
}

const SAFE_FS_READONLY = new Set([
  "ls",
  "dir",
  "pwd",
  "which",
  "where",
  "rg",
  "grep",
  "cat",
  "head",
  "tail",
  "wc",
  "tree",
  "stat",
  "file",
]);

const VERSION_BINS = new Set([
  "node",
  "bun",
  "npm",
  "pnpm",
  "yarn",
  "git",
  "tsc",
  "python",
  "python3",
]);

const GIT_READONLY_SUBCOMMANDS = new Set(["status", "diff", "log", "show", "rev-parse"]);

const SAFE_GIT_BRANCH_FLAGS = new Set([
  "-a",
  "--all",
  "-r",
  "--remotes",
  "-v",
  "-vv",
  "--list",
  "--show-current",
  "--merged",
  "--no-merged",
  "--color",
  "--no-color",
]);

const FIND_MUTATING_FLAGS = new Set([
  "-exec",
  "-execdir",
  "-ok",
  "-okdir",
  "-delete",
  "-fprint",
  "-fprintf",
  "-fls",
  "-fprint0",
]);

function isGitReadonly(args: string[]): { ok: boolean; reason: string } {
  // Skip global git read flags like -C <dir> or --no-pager
  let i = 0;
  while (i < args.length) {
    const a = args[i]!;
    if (a === "-C" || a === "--git-dir" || a === "--work-tree") {
      i += 2;
      continue;
    }
    if (a === "--no-pager" || a === "-P") {
      i++;
      continue;
    }
    break;
  }

  const sub = args[i];
  if (!sub) return { ok: false, reason: "Missing git subcommand." };
  const rest = args.slice(i + 1);

  if (GIT_READONLY_SUBCOMMANDS.has(sub)) {
    if (sub === "diff" && rest.some((r) => r === "--output" || r.startsWith("--output="))) {
      return { ok: false, reason: "git diff --output writes to disk." };
    }
    return { ok: true, reason: `Read-only git ${sub} inspection.` };
  }

  if (sub === "branch") {
    for (const arg of rest) {
      if (!SAFE_GIT_BRANCH_FLAGS.has(arg)) {
        return { ok: false, reason: `git branch argument "${arg}" may create or mutate branches.` };
      }
    }
    return { ok: true, reason: "Read-only git branch listing." };
  }

  if (sub === "remote") {
    if (
      rest.length === 0 ||
      (rest.length === 1 && rest[0] === "-v") ||
      (rest[0] === "show" && rest.length <= 2) ||
      (rest[0] === "get-url" && rest.length === 2)
    ) {
      return { ok: true, reason: "Read-only git remote inspection." };
    }
    return { ok: false, reason: "git remote subcommand may mutate remotes." };
  }

  return { ok: false, reason: `git ${sub} may mutate repository state.` };
}

function isTscBin(cmd: string): boolean {
  const lower = cmd.toLowerCase();
  return (
    lower === "tsc" ||
    lower === "./node_modules/.bin/tsc" ||
    lower === ".\\node_modules\\.bin\\tsc" ||
    lower === ".\\node_modules\\.bin\\tsc.exe" ||
    lower === "./node_modules/.bin/tsc.exe"
  );
}

/**
 * Deterministic fail-closed shell safety classifier.
 */
export function classifyShellCommand(command: string): ShellCommandClassification {
  const normalizedCommand = command.trim();
  if (!normalizedCommand) {
    return { risk: "mutating", reason: "Empty command requires approval.", normalizedCommand: "" };
  }

  for (const { pattern, reason } of BLOCKED_PATTERNS) {
    if (pattern.test(normalizedCommand)) {
      return { risk: "blocked", reason, normalizedCommand };
    }
  }

  const metaIssue = findShellMetacharacterIssue(normalizedCommand);
  if (metaIssue) {
    return { risk: "mutating", reason: metaIssue, normalizedCommand };
  }

  const tokens = tokenizeCommand(normalizedCommand);
  const cmd = tokens[0] ?? "";
  const args = tokens.slice(1);
  const lowerCmd = cmd.toLowerCase();

  // Exact version queries
  if (VERSION_BINS.has(lowerCmd) && args.length === 1 && (args[0] === "-v" || args[0] === "--version")) {
    return { risk: "safe_readonly", reason: "Read-only version check.", normalizedCommand };
  }

  // Git read-only subcommands
  if (lowerCmd === "git") {
    const check = isGitReadonly(args);
    return {
      risk: check.ok ? "safe_readonly" : "mutating",
      reason: check.reason,
      normalizedCommand,
    };
  }

  // Standard read-only FS / search tools
  if (SAFE_FS_READONLY.has(lowerCmd)) {
    return { risk: "safe_readonly", reason: `Read-only ${lowerCmd} inspection.`, normalizedCommand };
  }

  // `find` is allowed only when free of destructive flags (-exec, -delete, etc.)
  if (lowerCmd === "find") {
    const bad = args.find((a) => FIND_MUTATING_FLAGS.has(a.toLowerCase()));
    if (bad) {
      return {
        risk: "mutating",
        reason: `find flag "${bad}" can modify files or execute commands.`,
        normalizedCommand,
      };
    }
    return { risk: "safe_readonly", reason: "Read-only find search.", normalizedCommand };
  }

  // TypeScript check with --noEmit and no --watch
  if (
    isTscBin(cmd) &&
    args.includes("--noEmit") &&
    !args.some((a) => a === "--watch" || a === "-w")
  ) {
    return { risk: "safe_readonly", reason: "Read-only TypeScript check (--noEmit).", normalizedCommand };
  }
  if (
    (lowerCmd === "npx" || lowerCmd === "bunx") &&
    args[0]?.toLowerCase() === "tsc" &&
    args.includes("--noEmit") &&
    !args.some((a) => a === "--watch" || a === "-w")
  ) {
    return { risk: "safe_readonly", reason: "Read-only TypeScript check (--noEmit).", normalizedCommand };
  }

  // Explicitly allowlisted Bun checks (`bun run typecheck`, `bun run lint`, `bun test`)
  if (lowerCmd === "bun") {
    if (args.length === 2 && args[0] === "run" && (args[1] === "typecheck" || args[1] === "lint")) {
      return { risk: "safe_readonly", reason: `Read-only bun run ${args[1]} check.`, normalizedCommand };
    }
    if (
      args[0] === "test" &&
      !args.some((a) => a === "-e" || a === "--eval" || a === "--preload" || a === "-r")
    ) {
      return { risk: "safe_readonly", reason: "Project test suite check (bun test).", normalizedCommand };
    }
  }

  return {
    risk: "mutating",
    reason: `Command "${cmd}" may execute arbitrary code or modify state and requires approval.`,
    normalizedCommand,
  };
}
