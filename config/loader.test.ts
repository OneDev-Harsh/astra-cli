import { expect, test, describe, beforeAll, afterAll, beforeEach, afterEach } from "bun:test";
import fs from "fs";
import os from "os";
import path from "path";
import {
  deepMerge,
  findProjectConfigPath,
  getConfig,
  getConfigDir,
  getConfigSources,
  getGlobalConfigPath,
  migrateLegacyEnv,
  parseConfigText,
  parseDotEnv,
  reloadConfig,
  resolveUiConfig,
  setRuntimeUiModeOverride,
  stripJsoncComments,
  updateGlobalConfig,
} from "./loader.ts";

// ── Isolated config dir & workspace ────────────────────────────────────────

const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), "astra-loader-"));
const CONFIG_DIR = path.join(ROOT, "conf");
const PROJECT = path.join(ROOT, "repo", "packages", "app");
const WORKSPACE = path.join(ROOT, "workspace");

// Save the ambient cwd and chdir into an isolated temp workspace so the
// suite never inherits stray astra.json files from the repo it is run in.
const AMBIENT_CWD = process.cwd();

beforeAll(() => {
  fs.mkdirSync(CONFIG_DIR, { recursive: true });
  fs.mkdirSync(PROJECT, { recursive: true });
  fs.mkdirSync(WORKSPACE, { recursive: true });
  process.env.ASTRA_CONFIG_DIR = CONFIG_DIR;
  process.chdir(WORKSPACE);
  delete process.env.ASTRA_CONFIG;
  delete process.env.ASTRA_CONFIG_CONTENT;
  reloadConfig();
});

afterAll(() => {
  process.chdir(AMBIENT_CWD);
  delete process.env.ASTRA_CONFIG_DIR;
  delete process.env.ASTRA_CONFIG;
  delete process.env.ASTRA_CONFIG_CONTENT;
  fs.rmSync(ROOT, { recursive: true, force: true });
});

beforeEach(() => {
  fs.rmSync(CONFIG_DIR, { recursive: true, force: true });
  fs.mkdirSync(CONFIG_DIR, { recursive: true });
  for (const dir of [PROJECT, path.dirname(PROJECT), path.dirname(path.dirname(PROJECT)), ROOT]) {
    fs.rmSync(path.join(dir, "astra.json"), { force: true });
    fs.rmSync(path.join(dir, "astra.jsonc"), { force: true });
  }
  // Remove the .git marker left behind by the "stops at the git root" test.
  fs.rmSync(path.join(ROOT, "repo", ".git"), { recursive: true, force: true });
  delete process.env.ASTRA_CONFIG;
  delete process.env.ASTRA_CONFIG_CONTENT;
  reloadConfig();
});

afterEach(() => {
  delete process.env.ASTRA_CONFIG;
  delete process.env.ASTRA_CONFIG_CONTENT;
  reloadConfig();
});

// ── Parsing ────────────────────────────────────────────────────────────────

describe("stripJsoncComments", () => {
  test("removes line and block comments", () => {
    const src = `{\n  // line comment\n  "a": "x", /* block */\n  "b": "y" // trailing\n}`;
    expect(stripJsoncComments(src).includes("//")).toBe(false);
    expect(stripJsoncComments(src).includes("/*")).toBe(false);
    expect(JSON.parse(stripJsoncComments(src))).toEqual({ a: "x", b: "y" });
  });

  test("preserves // and /* inside strings", () => {
    const src = '{ "url": "https://example.com/a?x=1//2", "v": "/*not a comment*/" }';
    const cleaned = stripJsoncComments(src);
    expect(cleaned.includes("https://example.com/a?x=1//2")).toBe(true);
    expect(cleaned.includes("/*not a comment*/")).toBe(true);
    expect(JSON.parse(cleaned)).toEqual({ url: "https://example.com/a?x=1//2", v: "/*not a comment*/" });
  });
});

describe("parseConfigText", () => {
  test("parses plain JSON", () => {
    expect(parseConfigText('{"model":"x/y"}', "test")).toEqual({ model: "x/y" });
  });

  test("throws a clear error on invalid JSON", () => {
    expect(() => parseConfigText("{ nope", "test")).toThrow(/Invalid config in test/);
  });

  test("throws when the root is not an object", () => {
    expect(() => parseConfigText("[1,2]", "test")).toThrow(/expected a JSON object/);
  });
});

describe("parseDotEnv", () => {
  test("parses key=value lines, quotes, and skips comments/empty", () => {
    const out = parseDotEnv(
      "# comment\nOPENROUTER_DEFAULT_MODEL=anthropic/claude-3.5\nSKILLS_DIRS=\"/a;/b\"\n\nEMPTY=\n"
    );
    expect(out).toEqual({
      OPENROUTER_DEFAULT_MODEL: "anthropic/claude-3.5",
      SKILLS_DIRS: "/a;/b",
      EMPTY: "",
    });
  });
});

// ── Merging ────────────────────────────────────────────────────────────────

describe("deepMerge", () => {
  test("merges nested objects, later wins per key", () => {
    const out = deepMerge<Record<string, unknown>>(
      { a: { x: 1, y: 2 }, b: 1 },
      { a: { y: 3, z: 4 }, c: 5 }
    );
    expect(out).toEqual({ a: { x: 1, y: 3, z: 4 }, b: 1, c: 5 });
  });

  test("arrays are replaced, not concatenated", () => {
    expect(deepMerge({ instructions: ["a"] }, { instructions: ["b"] })).toEqual({
      instructions: ["b"],
    });
  });

  test("scalar later value wins", () => {
    expect(deepMerge({ model: "a" }, { model: "b" })).toEqual({ model: "b" });
  });
});

// ── Project config discovery ───────────────────────────────────────────────

describe("findProjectConfigPath", () => {
  test("finds astra.json by walking up to the git root", () => {
    fs.writeFileSync(path.join(PROJECT, "astra.json"), "{}");
    expect(findProjectConfigPath(PROJECT)).toBe(path.join(PROJECT, "astra.json"));
  });

  test("stops at the git root (does not climb above it)", () => {
    // git root is REPO/..; place config ABOVE it to prove it is not found
    fs.mkdirSync(path.join(ROOT, "repo"), { recursive: true });
    fs.mkdirSync(path.join(ROOT, "repo", ".git"), { recursive: true });
    fs.writeFileSync(path.join(ROOT, "astra.json"), "{}");
    const found = findProjectConfigPath(path.join(ROOT, "repo", "pkg"));
    expect(found).toBeNull();
  });

  test("prefers astra.jsonc when only that exists", () => {
    fs.writeFileSync(path.join(PROJECT, "astra.jsonc"), "{}");
    expect(findProjectConfigPath(PROJECT)).toBe(path.join(PROJECT, "astra.jsonc"));
  });
});

// ── Precedence & merging across sources ────────────────────────────────────

describe("loadConfig precedence", () => {
  test("applies defaults, global, project, and inline in order", () => {
    // global
    fs.writeFileSync(
      path.join(CONFIG_DIR, "astra.json"),
      JSON.stringify({ model: "global/model", share: "auto" })
    );
    // project (in a git repo so discovery stops there)
    fs.mkdirSync(path.join(PROJECT, "..", "..", ".git"), { recursive: true });
    fs.writeFileSync(
      path.join(PROJECT, "astra.json"),
      JSON.stringify({ model: "project/model", autoupdate: false })
    );
    process.env.ASTRA_CONFIG_CONTENT = JSON.stringify({ share: "disabled" });

    const originalCwd = process.cwd();
    process.chdir(PROJECT);
    try {
      reloadConfig();
      const config = getConfig();
      expect(config.model).toBe("project/model"); // project beats global
      expect(config.autoupdate).toBe(false); // project set it
      expect(config.share).toBe("disabled"); // inline beats project
      expect(config.retry?.agent?.maxRetries).toBe(3); // defaults preserved
      expect(getConfigSources().map((s) => s.id).join(">")).toBe(
        "defaults>global>project>inline"
      );
    } finally {
      process.chdir(originalCwd);
    }
  });

  test("ASTRA_CONFIG custom path overrides global but loses to project", () => {
    fs.writeFileSync(path.join(CONFIG_DIR, "astra.json"), JSON.stringify({ model: "global/model" }));
    const custom = path.join(ROOT, "custom.json");
    fs.writeFileSync(custom, JSON.stringify({ model: "custom/model", share: "auto" }));
    process.env.ASTRA_CONFIG = custom;

    fs.mkdirSync(PROJECT, { recursive: true });
    fs.writeFileSync(path.join(PROJECT, "astra.json"), JSON.stringify({ model: "project/model" }));
    const originalCwd = process.cwd();
    process.chdir(PROJECT);
    try {
      reloadConfig();
      const config = getConfig();
      expect(config.model).toBe("project/model");
      expect(config.share).toBe("auto");
    } finally {
      process.chdir(originalCwd);
    }
  });

  test("ASTRA_CONFIG_DIR controls the global config location", () => {
    expect(getConfigDir()).toBe(CONFIG_DIR);
    expect(getGlobalConfigPath()).toBe(path.join(CONFIG_DIR, "astra.json"));
  });

  test("substitutes {env:} variables in loaded configs", () => {
    process.env.ASTRA_LOADER_TEST_MODEL = "openai/gpt-5";
    fs.writeFileSync(
      path.join(CONFIG_DIR, "astra.json"),
      JSON.stringify({ model: "{env:ASTRA_LOADER_TEST_MODEL}" })
    );
    reloadConfig();
    expect(getConfig().model).toBe("openai/gpt-5");
    delete process.env.ASTRA_LOADER_TEST_MODEL;
  });

  test("reloadConfig picks up changes after editing the file", () => {
    fs.writeFileSync(path.join(CONFIG_DIR, "astra.json"), JSON.stringify({ model: "a/b" }));
    reloadConfig();
    expect(getConfig().model).toBe("a/b");
    fs.writeFileSync(path.join(CONFIG_DIR, "astra.json"), JSON.stringify({ model: "c/d" }));
    expect(getConfig().model).toBe("a/b"); // cached
    expect(reloadConfig().model).toBe("c/d"); // reloaded
  });
});

// ── Legacy migration ───────────────────────────────────────────────────────

describe("migrateLegacyEnv", () => {
  test("migrates non-secret settings and leaves keys in .env", () => {
    fs.writeFileSync(
      path.join(CONFIG_DIR, ".env"),
      [
        "OPENROUTER_API_KEY=sk-or-secret",
        "OPENROUTER_DEFAULT_MODEL=anthropic/claude-3.5-sonnet",
        "SKILLS_DIRS=/a;/b",
        "ASTRA_AGENT_RETRY_MAX=5",
        "ASTRA_MULTI_RETRY_BACKOFF=3",
      ].join("\n")
    );

    const result = migrateLegacyEnv();
    expect(result.migrated).toBe(true);

    const written = JSON.parse(fs.readFileSync(result.created!, "utf8"));
    expect(written.model).toBe("anthropic/claude-3.5-sonnet");
    expect(written.skillsDirs).toEqual(["/a", "/b"]);
    expect(written.retry?.agent?.maxRetries).toBe(5);
    expect(written.retry?.multi?.backoffMultiplier).toBe(3);
    // secrets must never be copied
    expect(JSON.stringify(written)).not.toContain("sk-or-secret");
  });

  test("is a no-op when astra.json already exists", () => {
    fs.writeFileSync(path.join(CONFIG_DIR, ".env"), "OPENROUTER_DEFAULT_MODEL=a/b\n");
    fs.writeFileSync(path.join(CONFIG_DIR, "astra.json"), "{}");
    const result = migrateLegacyEnv();
    expect(result.migrated).toBe(false);
  });

  test("reports when there is no legacy .env", () => {
    const result = migrateLegacyEnv();
    expect(result.migrated).toBe(false);
  });
});

// ── Atomic global config update & local placeholder preservation ────────────

describe("updateGlobalConfig", () => {
  test("preserves existing keys and unexpanded {env:} placeholders on disk", () => {
    process.env.ASTRA_LOCAL_API_KEY = "sk-local-live";
    fs.writeFileSync(
      path.join(CONFIG_DIR, "astra.json"),
      JSON.stringify({
        skillsDirs: ["/team/skills"],
        retry: { agent: { maxRetries: 6 } },
        profiles: {
          "local-unsloth": {
            provider: "unsloth",
            model: "qwen3.5-9b",
            apiKey: "{env:ASTRA_LOCAL_API_KEY}",
          },
        },
      })
    );

    const updated = updateGlobalConfig((cfg) => {
      cfg.activeProfile = "local-ollama";
      cfg.provider = "ollama";
      cfg.profiles = {
        ...(cfg.profiles ?? {}),
        "local-ollama": {
          provider: "ollama",
          baseUrl: "http://127.0.0.1:11434/v1",
          model: "qwen3.5:9b",
        },
      };
    });

    const rawOnDisk = fs.readFileSync(getGlobalConfigPath(), "utf8");
    expect(rawOnDisk).toContain("{env:ASTRA_LOCAL_API_KEY}");
    expect(rawOnDisk).not.toContain("sk-local-live");
    expect(updated.skillsDirs).toEqual(["/team/skills"]);
    expect(updated.retry?.agent?.maxRetries).toBe(6);
    expect(updated.profiles?.["local-unsloth"]?.apiKey).toBe("sk-local-live");
    expect(updated.profiles?.["local-ollama"]?.model).toBe("qwen3.5:9b");

    delete process.env.ASTRA_LOCAL_API_KEY;
  });

  test("resolves UI config minimal defaults, layered partial overrides, ASTRA_UI_MODE, and runtime flag precedence", () => {
    const prevUiEnv = process.env.ASTRA_UI_MODE;
    try {
      delete process.env.ASTRA_UI_MODE;
      setRuntimeUiModeOverride(undefined);
      reloadConfig();

      const defaults = resolveUiConfig();
      expect(defaults.mode).toBe("legacy");
      expect(defaults.widgets).toEqual({
        goals: true,
        context: true,
        activity: true,
        metrics: false,
        sessionMeta: false,
        shortcuts: false,
      });

      // Global partial UI config overrides widgets & mode without resetting unrelated fields
      fs.writeFileSync(
        path.join(CONFIG_DIR, "astra.json"),
        JSON.stringify({
          ui: {
            mode: "enhanced",
            widgets: { metrics: true },
            banner: { align: "left" },
          },
        }),
      );
      reloadConfig();
      const fromFile = resolveUiConfig();
      expect(fromFile.mode).toBe("enhanced");
      expect(fromFile.widgets.goals).toBe(true);
      expect(fromFile.widgets.metrics).toBe(true);
      expect(fromFile.widgets.shortcuts).toBe(false);
      expect(fromFile.banner.align).toBe("left");
      expect(fromFile.banner.glitter).toBe(true);

      // ASTRA_UI_MODE beats file config, and CLI runtime override beats ASTRA_UI_MODE
      process.env.ASTRA_UI_MODE = "legacy";
      expect(resolveUiConfig().mode).toBe("legacy");
      setRuntimeUiModeOverride("enhanced");
      expect(resolveUiConfig().mode).toBe("enhanced");
      expect(resolveUiConfig("legacy").mode).toBe("legacy");
    } finally {
      setRuntimeUiModeOverride(undefined);
      if (prevUiEnv === undefined) delete process.env.ASTRA_UI_MODE;
      else process.env.ASTRA_UI_MODE = prevUiEnv;
    }
  });
});
