import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import fs from "fs";
import os from "os";
import path from "path";
import {
  clearAllSandboxCredentials,
  deleteStoredSandboxApiKey,
  getStoredSandboxApiKey,
  getStoredSandboxAuthToken,
  getStoredSandboxSigningSecret,
  isUsingOsKeychain,
  storeSandboxApiKey,
  storeSandboxAuthToken,
  storeSandboxSigningSecret,
} from "./secure-storage.ts";

describe("ai/secure-storage encrypted fallback", () => {
  let tmpDir: string;
  let prevConfigDir: string | undefined;
  let prevDisableKeychain: string | undefined;

  beforeEach(() => {
    prevConfigDir = process.env.ASTRA_CONFIG_DIR;
    prevDisableKeychain = process.env.ASTRA_DISABLE_KEYCHAIN;
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "astra-secure-storage-"));
    process.env.ASTRA_CONFIG_DIR = tmpDir;
    process.env.ASTRA_DISABLE_KEYCHAIN = "true";
  });

  afterEach(() => {
    if (prevConfigDir === undefined) delete process.env.ASTRA_CONFIG_DIR;
    else process.env.ASTRA_CONFIG_DIR = prevConfigDir;

    if (prevDisableKeychain === undefined) delete process.env.ASTRA_DISABLE_KEYCHAIN;
    else process.env.ASTRA_DISABLE_KEYCHAIN = prevDisableKeychain;

    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  test("stores, retrieves, deletes, and clears encrypted credentials atomically", async () => {
    expect(await isUsingOsKeychain()).toBe(false);

    await storeSandboxApiKey("sk-or-v1-test-key");
    await storeSandboxAuthToken("tok-12345");
    await storeSandboxSigningSecret("sec-99999");

    expect(await getStoredSandboxApiKey()).toBe("sk-or-v1-test-key");
    expect(await getStoredSandboxAuthToken()).toBe("tok-12345");
    expect(await getStoredSandboxSigningSecret()).toBe("sec-99999");

    const encFile = path.join(tmpDir, ".secure", "sandbox.enc");
    expect(fs.existsSync(encFile)).toBe(true);
    expect(fs.readFileSync(encFile, "utf8")).not.toContain("sk-or-v1-test-key");

    if (process.platform !== "win32") {
      expect(fs.statSync(encFile).mode & 0o777).toBe(0o600);
    }

    expect(await deleteStoredSandboxApiKey()).toBe(true);
    expect(await getStoredSandboxApiKey()).toBeNull();
    expect(await getStoredSandboxAuthToken()).toBe("tok-12345");

    await clearAllSandboxCredentials();
    expect(await getStoredSandboxAuthToken()).toBeNull();
    expect(await getStoredSandboxSigningSecret()).toBeNull();
    expect(fs.existsSync(encFile)).toBe(false);
  });

  test("detects AES-256-GCM ciphertext tampering and truncated auth tags without crashing", async () => {
    await storeSandboxApiKey("sk-or-v1-secret");
    const encFile = path.join(tmpDir, ".secure", "sandbox.enc");
    const store = JSON.parse(fs.readFileSync(encFile, "utf8")) as Record<string, string>;
    const rawBlob = Buffer.from(store["sandbox-api-key"]!, "base64").toString("utf8");
    const parsed = JSON.parse(rawBlob) as { salt: string; iv: string; tag: string; data: string };

    // Flip last hex char of ciphertext
    const lastChar = parsed.data.slice(-1);
    const tamperedData = parsed.data.slice(0, -1) + (lastChar === "a" ? "b" : "a");
    store["sandbox-api-key"] = Buffer.from(
      JSON.stringify({ ...parsed, data: tamperedData }),
      "utf8",
    ).toString("base64");
    fs.writeFileSync(encFile, JSON.stringify(store), "utf8");

    expect(await getStoredSandboxApiKey()).toBeNull();

    // Truncated auth tag must also be rejected cleanly
    store["sandbox-api-key"] = Buffer.from(
      JSON.stringify({ ...parsed, tag: parsed.tag.slice(0, 8) }),
      "utf8",
    ).toString("base64");
    fs.writeFileSync(encFile, JSON.stringify(store), "utf8");

    expect(await getStoredSandboxApiKey()).toBeNull();
  });
});
