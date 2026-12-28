import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type {
  ExistingIndexedFileMeta,
  RagConfig,
  ScanWorkspaceResult,
  ScannedFile,
  ScannedFileType,
} from "./types.ts";

const DEFAULT_IGNORE_DIRS = new Set([
  "node_modules",
  ".git",
  ".hg",
  ".svn",
  "dist",
  "build",
  "out",
  ".next",
  ".nuxt",
  ".turbo",
  ".cache",
  ".astra",
  "coverage",
  "__pycache__",
  ".venv",
  "venv",
  "target",
  "vendor",
]);

const SKIP_NOISE_FILENAMES = new Set([
  "package-lock.json",
  "bun.lock",
  "bun.lockb",
  "yarn.lock",
  "pnpm-lock.yaml",
  "cargo.lock",
  "composer.lock",
  "poetry.lock",
  "gemfile.lock",
]);

const DOCUMENT_EXTENSIONS = new Set([".pdf", ".docx", ".xlsx", ".pptx"]);

const MARKDOWN_EXTENSIONS = new Set([".md", ".mdx", ".markdown", ".rst", ".adoc"]);

const CODE_EXTENSIONS = new Set([
  ".ts",
  ".tsx",
  ".mts",
  ".cts",
  ".js",
  ".jsx",
  ".mjs",
  ".cjs",
  ".py",
  ".go",
  ".rs",
  ".java",
  ".kt",
  ".scala",
  ".c",
  ".cpp",
  ".cc",
  ".h",
  ".hpp",
  ".cs",
  ".rb",
  ".php",
  ".swift",
  ".sh",
  ".bash",
  ".zsh",
  ".ps1",
  ".sql",
  ".html",
  ".htm",
  ".css",
  ".scss",
  ".less",
  ".svelte",
  ".vue",
  ".astro",
  ".yaml",
  ".yml",
  ".toml",
  ".json",
  ".jsonc",
  ".xml",
  ".graphql",
  ".gql",
  ".prisma",
  ".tf",
  ".hcl",
]);

const SECRET_EXTENSIONS = new Set([".pem", ".key", ".p12", ".pfx", ".jks", ".kdbx"]);

const EXACT_SECRET_NAMES = new Set([
  ".env",
  ".npmrc",
  ".pypirc",
  ".netrc",
  "auth.json",
]);

const SAFE_ENV_TEMPLATE_NAMES = new Set([".env.example", ".env.sample", ".env.template"]);

const MAX_DOCUMENT_BYTES = 10 * 1024 * 1024;
const MAX_TOTAL_SCANNED_FILES = 15_000;

/**
 * Unconditional fail-closed secret file blocklist.
 * Never overridable by `.gitignore`, user `include`, or extraPaths.
 */
export function isSecretBlockedFile(relOrBasePath: string): boolean {
  const normalized = relOrBasePath.replace(/\\/g, "/");
  const segments = normalized.split("/").filter(Boolean);
  const baseName = (segments[segments.length - 1] ?? normalized).toLowerCase();
  const ext = path.extname(baseName).toLowerCase();

  // Check every path segment for forbidden secret folders (e.g. .astra, .ssh)
  for (const seg of segments) {
    const lowSeg = seg.toLowerCase();
    if (lowSeg === ".ssh" || lowSeg === ".gnupg" || lowSeg === ".aws") {
      return true;
    }
  }

  if (SAFE_ENV_TEMPLATE_NAMES.has(baseName)) {
    return false;
  }

  if (EXACT_SECRET_NAMES.has(baseName)) {
    return true;
  }

  if (baseName.startsWith(".env.")) {
    return true;
  }

  if (SECRET_EXTENSIONS.has(ext)) {
    return true;
  }

  if (
    baseName === "id_rsa" ||
    baseName.startsWith("id_rsa.") ||
    baseName === "id_ed25519" ||
    baseName.startsWith("id_ed25519.") ||
    baseName === "id_ecdsa" ||
    baseName.startsWith("id_ecdsa.") ||
    baseName === "id_dsa" ||
    baseName.startsWith("id_dsa.")
  ) {
    return true;
  }

  if (baseName === "memory.db" || baseName.startsWith("memory.db-")) {
    return true;
  }

  if (baseName.includes("credentials") || baseName.includes("secret")) {
    return true;
  }

  return false;
}

interface GitIgnoreRule {
  pattern: string;
  negated: boolean;
  dirOnly: boolean;
  baseOnly: boolean;
  regex: RegExp;
}

function globToRegex(glob: string, anchoredToDir: boolean): RegExp {
  let expr = "";
  let i = 0;
  while (i < glob.length) {
    const ch = glob[i]!;
    if (ch === "*") {
      if (glob[i + 1] === "*") {
        if (glob[i + 2] === "/") {
          expr += "(?:.*/)?";
          i += 3;
          continue;
        }
        expr += ".*";
        i += 2;
        continue;
      }
      expr += "[^/]*";
    } else if (ch === "?") {
      expr += "[^/]";
    } else if (/[\\^$.|+()[\]{}]/.test(ch)) {
      expr += "\\" + ch;
    } else {
      expr += ch;
    }
    i++;
  }
  return new RegExp(anchoredToDir ? `^${expr}$` : `(?:^|/)${expr}$`);
}

function parseGitIgnore(filePath: string): GitIgnoreRule[] {
  if (!fs.existsSync(filePath)) return [];
  let text = "";
  try {
    text = fs.readFileSync(filePath, "utf8");
  } catch {
    return [];
  }

  const rules: GitIgnoreRule[] = [];
  for (const rawLine of text.split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;

    let pat = trimmed;
    let negated = false;
    if (pat.startsWith("!")) {
      negated = true;
      pat = pat.slice(1);
    }

    let dirOnly = false;
    if (pat.endsWith("/")) {
      dirOnly = true;
      pat = pat.slice(0, -1);
    }

    const anchored = pat.startsWith("/");
    if (anchored) {
      pat = pat.slice(1);
    }
    if (!pat) continue;

    const baseOnly = !anchored && !pat.includes("/");
    rules.push({
      pattern: pat,
      negated,
      dirOnly,
      baseOnly,
      regex: globToRegex(pat, anchored),
    });
  }
  return rules;
}

function matchesGitIgnore(relPosix: string, baseName: string, isDir: boolean, rules: GitIgnoreRule[]): boolean {
  let ignored = false;
  for (const rule of rules) {
    if (rule.dirOnly && !isDir) continue;
    const target = rule.baseOnly ? baseName : relPosix;
    if (rule.regex.test(target) || (isDir && rule.regex.test(`${relPosix}/`))) {
      ignored = !rule.negated;
    }
  }
  return ignored;
}

function matchesExcludePatterns(relPosix: string, baseName: string, excludePatterns: string[]): boolean {
  for (const raw of excludePatterns) {
    const pat = raw.trim().replace(/\\/g, "/");
    if (!pat) continue;
    const normalizedPat = pat.endsWith("/") ? pat.slice(0, -1) : pat;
    if (baseName === normalizedPat || relPosix === normalizedPat) return true;
    const rx = globToRegex(normalizedPat, normalizedPat.includes("/"));
    if (rx.test(relPosix) || rx.test(baseName)) return true;
  }
  return false;
}

function looksBinary(buf: Buffer): boolean {
  const sampleLen = Math.min(buf.length, 4096);
  for (let i = 0; i < sampleLen; i++) {
    if (buf[i] === 0) return true;
  }
  return false;
}

function classifyFileType(relPath: string): ScannedFileType {
  const ext = path.extname(relPath).toLowerCase();
  if (DOCUMENT_EXTENSIONS.has(ext)) return "document";
  if (MARKDOWN_EXTENSIONS.has(ext)) return "markdown";
  if (CODE_EXTENSIONS.has(ext)) return "code";
  return "text";
}

function normalizePosixRel(relPath: string): string {
  return relPath.replace(/\\/g, "/").replace(/^\/+/, "");
}

function hashText(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

function isPathInsideRoot(candidateRealPath: string, rootRealPaths: string[]): boolean {
  const normCandidate =
    process.platform === "win32" ? candidateRealPath.toLowerCase() : candidateRealPath;
  for (const r of rootRealPaths) {
    const normRoot = process.platform === "win32" ? r.toLowerCase() : r;
    if (normCandidate === normRoot) return true;
    const sep = normRoot.endsWith(path.sep) ? "" : path.sep;
    if (normCandidate.startsWith(normRoot + sep)) return true;
  }
  return false;
}

export async function scanWorkspace(
  workspacePath: string,
  config?: RagConfig,
  existingFiles?: ReadonlyMap<string, ExistingIndexedFileMeta>,
): Promise<ScanWorkspaceResult> {
  const primaryRoot = path.resolve(workspacePath);
  const maxFileSize = config?.maxFileSizeBytes ?? 512 * 1024;
  const userExcludes = config?.exclude ?? [];

  const scanRoots: Array<{ absRoot: string; prefix: string }> = [{ absRoot: primaryRoot, prefix: "" }];
  const realRoots: string[] = [];

  try {
    realRoots.push(fs.realpathSync(primaryRoot));
  } catch {
    realRoots.push(primaryRoot);
  }

  for (const extra of config?.extraPaths ?? []) {
    if (!extra.trim()) continue;
    const absExtra = path.isAbsolute(extra) ? path.resolve(extra) : path.resolve(primaryRoot, extra);
    if (!fs.existsSync(absExtra)) continue;
    try {
      const stat = fs.statSync(absExtra);
      if (!stat.isDirectory()) continue;
      const realExtra = fs.realpathSync(absExtra);
      if (!isPathInsideRoot(realExtra, realRoots)) {
        realRoots.push(realExtra);
        const label = path.basename(absExtra) || "extra";
        scanRoots.push({ absRoot: absExtra, prefix: `@extra/${label}` });
      }
    } catch {
      // ignore invalid extra path
    }
  }

  const files: ScannedFile[] = [];
  const unchangedRelPaths: string[] = [];
  const errors: string[] = [];
  let skippedSecretCount = 0;
  let skippedBinaryOrLargeCount = 0;
  let totalVisited = 0;

  for (const rootEntry of scanRoots) {
    const rootRules = parseGitIgnore(path.join(rootEntry.absRoot, ".gitignore"));

    const walk = async (dirPath: string, inheritedRules: GitIgnoreRule[]): Promise<void> => {
      if (totalVisited >= MAX_TOTAL_SCANNED_FILES) return;

      let entries: fs.Dirent[];
      try {
        entries = fs.readdirSync(dirPath, { withFileTypes: true });
      } catch (err) {
        errors.push(`Cannot read ${dirPath}: ${(err as Error).message}`);
        return;
      }

      const localRules =
        dirPath === rootEntry.absRoot
          ? inheritedRules
          : [...inheritedRules, ...parseGitIgnore(path.join(dirPath, ".gitignore"))];

      for (const entry of entries) {
        if (totalVisited >= MAX_TOTAL_SCANNED_FILES) break;

        const fullPath = path.join(dirPath, entry.name);
        const rawRel = normalizePosixRel(path.relative(rootEntry.absRoot, fullPath));
        const relPath = rootEntry.prefix ? `${rootEntry.prefix}/${rawRel}` : rawRel;

        // Enforce realpath symlink boundary confinement
        if (entry.isSymbolicLink()) {
          try {
            const realTarget = fs.realpathSync(fullPath);
            if (!isPathInsideRoot(realTarget, realRoots)) {
              continue;
            }
          } catch {
            continue;
          }
        }

        const baseLow = entry.name.toLowerCase();

        if (entry.isDirectory()) {
          if (DEFAULT_IGNORE_DIRS.has(baseLow)) continue;
          if (isSecretBlockedFile(relPath)) {
            skippedSecretCount++;
            continue;
          }
          if (matchesExcludePatterns(rawRel, entry.name, userExcludes)) continue;
          if (matchesGitIgnore(rawRel, entry.name, true, localRules)) continue;
          await walk(fullPath, localRules);
          continue;
        }

        if (!entry.isFile()) {
          // Verify dereferenced symlink to file inside root
          if (entry.isSymbolicLink()) {
            try {
              const targetStat = fs.statSync(fullPath);
              if (targetStat.isDirectory()) {
                if (DEFAULT_IGNORE_DIRS.has(baseLow)) continue;
                await walk(fullPath, localRules);
                continue;
              }
              if (!targetStat.isFile()) continue;
            } catch {
              continue;
            }
          } else {
            continue;
          }
        }

        totalVisited++;

        // 1. Unconditional fail-closed secret blocklist BEFORE .gitignore checks
        if (isSecretBlockedFile(relPath)) {
          skippedSecretCount++;
          continue;
        }

        // 2. Skip noisy lockfiles / minified bundles
        if (
          SKIP_NOISE_FILENAMES.has(baseLow) ||
          baseLow.endsWith(".min.js") ||
          baseLow.endsWith(".min.css") ||
          baseLow.endsWith(".map")
        ) {
          skippedBinaryOrLargeCount++;
          continue;
        }

        // 3. Respect exclude & .gitignore rules
        if (matchesExcludePatterns(rawRel, entry.name, userExcludes)) continue;
        if (matchesGitIgnore(rawRel, entry.name, false, localRules)) continue;

        let stat: fs.Stats;
        try {
          stat = fs.statSync(fullPath);
        } catch {
          continue;
        }

        const mtimeMs = Math.trunc(stat.mtimeMs);
        const sizeBytes = stat.size;
        const fileType = classifyFileType(relPath);

        const prevMeta = existingFiles?.get(relPath);
        if (prevMeta && prevMeta.mtimeMs === mtimeMs && prevMeta.sizeBytes === sizeBytes) {
          unchangedRelPaths.push(relPath);
          continue;
        }

        if (fileType === "document") {
          if (sizeBytes === 0 || sizeBytes > MAX_DOCUMENT_BYTES) {
            skippedBinaryOrLargeCount++;
            continue;
          }
          try {
            const bytes = new Uint8Array(fs.readFileSync(fullPath));
            const docsMod = await import("../documents/index.ts");
            const readRes = await docsMod.readDocument(relPath, bytes, { maxChars: 60_000 });
            const content = readRes.content.trim();
            if (!content) {
              skippedBinaryOrLargeCount++;
              continue;
            }
            const contentHash = hashText(content);
            files.push({
              relPath,
              absPath: fullPath,
              rootDir: rootEntry.absRoot,
              mtimeMs,
              sizeBytes,
              contentHash,
              fileType,
              content,
            });
          } catch (err) {
            skippedBinaryOrLargeCount++;
            errors.push(`Document extract skipped (${relPath}): ${(err as Error).message}`);
          }
          continue;
        }

        if (sizeBytes === 0 || sizeBytes > maxFileSize) {
          skippedBinaryOrLargeCount++;
          continue;
        }

        let buf: Buffer;
        try {
          buf = fs.readFileSync(fullPath);
        } catch (err) {
          errors.push(`Read error (${relPath}): ${(err as Error).message}`);
          continue;
        }

        if (looksBinary(buf)) {
          skippedBinaryOrLargeCount++;
          continue;
        }

        const content = buf.toString("utf8");
        const contentHash = hashText(content);
        files.push({
          relPath,
          absPath: fullPath,
          rootDir: rootEntry.absRoot,
          mtimeMs,
          sizeBytes,
          contentHash,
          fileType,
          content,
        });
      }
    };

    await walk(rootEntry.absRoot, rootRules);
  }

  return {
    files,
    unchangedRelPaths,
    skippedSecretCount,
    skippedBinaryOrLargeCount,
    errors,
  };
}
