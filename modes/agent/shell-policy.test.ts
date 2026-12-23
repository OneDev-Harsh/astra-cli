import { afterEach, describe, expect, test } from "bun:test";
import fs from "fs";
import os from "os";
import path from "path";
import { reloadConfig } from "../../config/index.ts";
import {
  classifyShellCommand,
  parseShellPolicyMode,
  resolveShellPolicy,
  setRuntimeShellPolicy,
} from "./shell-policy.ts";

describe("shell-policy classifier & precedence", () => {
  const prevEnvPolicy = process.env.ASTRA_SHELL_POLICY;
  const prevConfigDir = process.env.ASTRA_CONFIG_DIR;
  let tmpDir: string | undefined;

  afterEach(() => {
    setRuntimeShellPolicy(undefined);
    if (prevEnvPolicy === undefined) delete process.env.ASTRA_SHELL_POLICY;
    else process.env.ASTRA_SHELL_POLICY = prevEnvPolicy;
    if (prevConfigDir === undefined) delete process.env.ASTRA_CONFIG_DIR;
    else process.env.ASTRA_CONFIG_DIR = prevConfigDir;
    if (tmpDir && fs.existsSync(tmpDir)) {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
    tmpDir = undefined;
    reloadConfig();
  });

  test("allows strict read-only inspection and check commands", () => {
    for (const cmd of [
      "git status",
      "git diff --stat",
      "git log --oneline -10",
      "git show HEAD",
      "git rev-parse --abbrev-ref HEAD",
      "git branch -a",
      "git remote -v",
      "ls -la",
      "dir",
      "pwd",
      "rg classifyShellCommand modes/",
      "grep -rn ActionTracker modes/",
      "cat package.json",
      "head -n 20 index.ts",
      "find modes -name *.ts",
      "tsc --noEmit",
      "bun run typecheck",
      "bun run lint",
      "bun test",
      "bun --version",
    ]) {
      const res = classifyShellCommand(cmd);
      expect(res.risk).toBe("safe_readonly");
    }
  });

  test("escalates chaining, redirection, substitution, newlines, and mutating flags (fail-closed)", () => {
    for (const cmd of [
      "git status && rm -rf .",
      "ls || echo fallback",
      "ls; cat /etc/passwd",
      "cat a > b",
      "cat a >> b",
      "grep foo < input.txt",
      "echo $(whoami)",
      "git status `id`",
      "git status &",
      "git status\nrm -rf .",
      "git status\rrm -rf .",
      "git branch -D feature",
      "git branch new-branch",
      "git diff --output=out.patch",
      "git remote add origin https://example.com",
      "find . -name '*.ts' -delete",
      "find . -exec rm {} +",
      "bun run arbitrary-script",
      "npm run build",
      "npx prettier --write .",
      "sed -i 's/a/b/' file.ts",
      "rm temp.txt",
      "curl https://example.com",
      "bash -c 'echo hi'",
      "powershell -Command Get-Date",
    ]) {
      const res = classifyShellCommand(cmd);
      expect(res.risk).toBe("mutating");
    }
  });

  test("hard-blocks unmistakably catastrophic commands", () => {
    for (const cmd of [
      "rm -rf /",
      "rm -rf /*",
      "rm -rf ~",
      "mkfs.ext4 /dev/sda1",
      "dd if=/dev/zero of=/dev/sda",
      ":(){ :|:& };:",
      "format C:",
      "Remove-Item -Recurse -Force C:\\",
      "diskpart",
    ]) {
      const res = classifyShellCommand(cmd);
      expect(res.risk).toBe("blocked");
    }
  });

  test("resolves shellPolicy precedence cleanly (CLI > env > astra.json > default)", () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "astra-shell-policy-"));
    process.env.ASTRA_CONFIG_DIR = tmpDir;
    fs.writeFileSync(
      path.join(tmpDir, "astra.json"),
      JSON.stringify({ safety: { shellPolicy: "allow-readonly" } }),
      "utf8",
    );
    delete process.env.ASTRA_SHELL_POLICY;
    reloadConfig();

    expect(resolveShellPolicy()).toBe("allow-readonly");

    process.env.ASTRA_SHELL_POLICY = "allow-all";
    expect(resolveShellPolicy()).toBe("allow-all");

    setRuntimeShellPolicy("ask");
    expect(resolveShellPolicy()).toBe("ask");

    expect(() => parseShellPolicyMode("unsafe")).toThrow(/Invalid shell policy/);
  });
});
