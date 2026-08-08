import { expect, test, describe, beforeEach, afterEach } from "bun:test";
import fs from "fs";
import os from "os";
import path from "path";
import { substituteConfig, substituteValue, resolveFileRef, readFileValue } from "./variables.ts";

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "astra-vars-"));

beforeEach(() => {
  delete process.env.ASTRA_TEST_VAR;
});

afterEach(() => {
  delete process.env.ASTRA_TEST_VAR;
});

describe("substituteValue", () => {
  test("replaces {env:VAR} with the environment value", () => {
    process.env.ASTRA_TEST_VAR = "anthropic/claude-3.5";
    expect(substituteValue("model: {env:ASTRA_TEST_VAR}", "/tmp")).toBe(
      "model: anthropic/claude-3.5"
    );
  });

  test("replaces unset env vars with empty string", () => {
    expect(substituteValue("{env:ASTRA_TEST_VAR}", "/tmp")).toBe("");
  });

  test("replaces {file:path} with file contents (absolute path)", () => {
    const file = path.join(TMP, "prompt.txt");
    fs.writeFileSync(file, "  You are a careful reviewer.\n\n");
    expect(substituteValue("prompt: {file:" + file + "}", "/tmp")).toBe(
      "prompt: You are a careful reviewer."
    );
  });

  test("resolves relative {file:} against baseDir", () => {
    fs.writeFileSync(path.join(TMP, "rel.txt"), "relative content");
    expect(substituteValue("{file:rel.txt}", TMP)).toBe("relative content");
  });

  test("expands ~ in {file:} references", () => {
    expect(resolveFileRef("~/x.md", "/base").startsWith(os.homedir())).toBe(true);
  });

  test("returns empty string when a referenced file is missing", () => {
    expect(readFileValue("does-not-exist.md", TMP)).toBe("");
  });
});

describe("substituteConfig", () => {
  test("recursively substitutes nested objects and arrays", () => {
    process.env.ASTRA_TEST_VAR = "gpt-5";
    const input = {
      model: "{env:ASTRA_TEST_VAR}",
      list: ["{env:ASTRA_TEST_VAR}", "plain"],
      nested: { options: { apiKey: "{env:ASTRA_TEST_VAR}" } },
    };
    const out = substituteConfig(input, "/tmp");
    expect(out.model).toBe("gpt-5");
    expect(out.list).toEqual(["gpt-5", "plain"]);
    expect(out.nested.options.apiKey).toBe("gpt-5");
  });

  test("leaves non-string values untouched", () => {
    const out = substituteConfig({ enabled: true, steps: 5, extra: null }, "/tmp");
    expect(out).toEqual({ enabled: true, steps: 5, extra: null });
  });
});
