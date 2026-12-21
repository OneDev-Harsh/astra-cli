import chalk from "chalk";
import {
  confirm,
  intro,
  isCancel,
  outro,
  password,
  select,
  text,
} from "@clack/prompts";
import {
  LOCAL_PRESETS,
  discoverLocalServers,
  fetchModelsFromServer,
  getEnv,
  getLocalPreset,
  normalizeOpenAIBaseUrl,
  testLocalConnection,
  type DiscoveredServer,
} from "../ai/index.ts";
import {
  getConfigDir,
  type LocalBackend,
  type ThinkingMode,
  type ToolProfile,
} from "../config/index.ts";
import { withSpinner } from "../tui/spinner.ts";
import { applyLocalSetupState } from "./setup-state.ts";

function formatServerOption(server: DiscoveredServer): {
  value: string;
  label: string;
  hint: string;
} {
  let hostPort = server.baseUrl;
  try {
    hostPort = new URL(server.baseUrl).host;
  } catch {
    // Keep raw URL string
  }

  let statusText: string;
  if (server.authRequired) {
    statusText = "running (API key required)";
  } else if (server.models.length === 1) {
    statusText = `1 model loaded`;
  } else if (server.models.length > 1) {
    statusText = `${server.models.length} models`;
  } else {
    statusText = "running (no models reported)";
  }

  return {
    value: `server:${server.backend}:${server.baseUrl}`,
    label: `${server.label} (${hostPort})`,
    hint: `${statusText} · ${server.latencyMs}ms`,
  };
}

function printOfflineTips(): void {
  console.log(chalk.yellow("\n  No local LLM servers detected on default ports."));
  console.log(chalk.dim("  Quick start commands:"));
  console.log(chalk.dim("    • Ollama:    ") + chalk.cyan("ollama serve"));
  console.log(chalk.dim("    • Unsloth:   ") + chalk.cyan("unsloth studio"));
  console.log(chalk.dim("    • llama.cpp: ") + chalk.cyan("llama-server -m <model.gguf> --jinja"));
  console.log(chalk.dim("    • LM Studio: ") + chalk.cyan("Open app -> Local Server -> Start\n"));
}

/**
 * Streamlined Local LLM setup flow (shared by `astra setup` and `astra local setup`).
 * Returns true if saved, false if cancelled.
 */
export async function runLocalSetupFlow(options: { standalone?: boolean } = {}): Promise<boolean> {
  if (options.standalone) {
    intro(chalk.bold("astra local setup"));
  } else {
    console.log();
    console.log(chalk.bold.cyan("  🖥  Local LLM Setup"));
    console.log(chalk.dim("  Runs offline & private on Ollama, Unsloth, llama.cpp, LM Studio, vLLM, or any OpenAI-compatible endpoint.\n"));
  }

  while (true) {
    // Step 1: Instant parallel auto-scan (<= 800ms)
    const discovered = await withSpinner(
      {
        message: "Scanning for local LLM servers...",
        doneMessage: "scan complete",
        failMessage: "scan failed",
      },
      async () => discoverLocalServers(800),
    );

    let backend: LocalBackend = "ollama";
    let baseUrl = getLocalPreset("ollama").defaultBaseUrl;
    let initialModels: string[] = [];
    let authRequired = false;
    let serverReachable = false;
    let isCustomUrl = false;

    if (discovered.length === 0) {
      printOfflineTips();
    }

    // Step 2: Server Selection
    const serverOptions: Array<{ value: string; label: string; hint?: string }> =
      discovered.map((s) => formatServerOption(s));

    if (discovered.length > 0) {
      serverOptions.push(
        { value: "rescan", label: "Rescan for local servers", hint: "check localhost ports again" },
        { value: "manual", label: "Configure manually / Custom URL", hint: "preset or custom OpenAI-compatible endpoint" },
      );
    } else {
      serverOptions.push(
        { value: "rescan", label: "Rescan now", hint: "after starting your local server" },
        { value: "preset", label: "Pick a preset manually", hint: "Ollama, Unsloth, llama.cpp, LM Studio, vLLM" },
        { value: "custom", label: "Enter Custom OpenAI-compatible URL", hint: "e.g. http://192.168.1.10:8000/v1" },
      );
    }

    const choice = await select({
      message: discovered.length > 0 ? "Select local LLM server:" : "How would you like to configure your local server?",
      options: serverOptions,
    });
    if (isCancel(choice)) {
      if (options.standalone) outro(chalk.dim("Local setup cancelled."));
      return false;
    }

    if (choice === "rescan") {
      continue;
    }

    if (typeof choice === "string" && choice.startsWith("server:")) {
      const idx = discovered.findIndex((s) => `server:${s.backend}:${s.baseUrl}` === choice);
      const picked = discovered[idx]!;
      backend = picked.backend;
      baseUrl = picked.baseUrl;
      initialModels = [...picked.models];
      authRequired = picked.authRequired;
      serverReachable = picked.reachable;
    } else {
      // Pick preset vs custom URL
      let subChoice = choice;
      if (choice === "manual") {
        const manualType = await select({
          message: "Choose configuration method:",
          options: [
            { value: "preset", label: "Pick a built-in preset", hint: "Ollama, Unsloth, llama.cpp, LM Studio, vLLM" },
            { value: "custom", label: "Custom OpenAI-compatible URL", hint: "remote LAN host or custom port" },
          ],
        });
        if (isCancel(manualType)) {
          if (options.standalone) outro(chalk.dim("Local setup cancelled."));
          return false;
        }
        subChoice = manualType;
      }

      if (subChoice === "preset") {
        const presetChoice = await select({
          message: "Select local runtime preset:",
          options: LOCAL_PRESETS.filter((p) => p.backend !== "openai-compatible").map((p) => ({
            value: p.backend,
            label: p.label,
            hint: p.defaultBaseUrl,
          })),
        });
        if (isCancel(presetChoice)) {
          if (options.standalone) outro(chalk.dim("Local setup cancelled."));
          return false;
        }
        backend = presetChoice as LocalBackend;
        baseUrl = getLocalPreset(backend).defaultBaseUrl;
        try {
          initialModels = await fetchModelsFromServer(baseUrl, getEnv("ASTRA_LOCAL_API_KEY"), backend, 1200);
          serverReachable = true;
        } catch (err) {
          if (err && typeof err === "object" && "statusCode" in err && ((err as { statusCode?: number }).statusCode === 401 || (err as { statusCode?: number }).statusCode === 403)) {
            authRequired = true;
            serverReachable = true;
          }
        }
      } else {
        isCustomUrl = true;
        backend = "openai-compatible";
        const enteredUrl = await text({
          message: "Enter OpenAI-compatible server URL:",
          placeholder: "http://127.0.0.1:8000/v1",
          validate: (v) => {
            try {
              normalizeOpenAIBaseUrl(v ?? "");
              return undefined;
            } catch (err) {
              return err instanceof Error ? err.message : "Invalid URL";
            }
          },
        });
        if (isCancel(enteredUrl)) {
          if (options.standalone) outro(chalk.dim("Local setup cancelled."));
          return false;
        }
        baseUrl = normalizeOpenAIBaseUrl(enteredUrl);

        try {
          initialModels = await fetchModelsFromServer(baseUrl, getEnv("ASTRA_LOCAL_API_KEY"), backend, 2000);
          serverReachable = true;
        } catch (err) {
          if (err && typeof err === "object" && "statusCode" in err && ((err as { statusCode?: number }).statusCode === 401 || (err as { statusCode?: number }).statusCode === 403)) {
            authRequired = true;
            serverReachable = true;
          }
        }
      }
    }

    // Step 3: Conditional Auth (skipped automatically when unauthenticated local server succeeds)
    let localApiKey: string | undefined;
    const existingLocalKey = getEnv("ASTRA_LOCAL_API_KEY");

    if (authRequired) {
      const enteredKey = await password({
        message: "Server requires an API key / Bearer token (stored safely in ~/.astra/.env):",
        validate: (v) => ((v ?? "").trim() ? undefined : "API key is required for this server"),
      });
      if (isCancel(enteredKey)) {
        if (options.standalone) outro(chalk.dim("Local setup cancelled."));
        return false;
      }
      localApiKey = enteredKey.trim();
      try {
        initialModels = await withSpinner(
          {
            message: "Authenticating and loading models...",
            doneMessage: "models loaded",
            failMessage: "could not fetch models",
          },
          async () => fetchModelsFromServer(baseUrl, localApiKey, backend, 3000),
        );
        serverReachable = true;
      } catch {
        // Proceed cleanly to manual model prompt if listing endpoint fails
      }
    } else if (isCustomUrl) {
      const needsKey = await confirm({
        message: "Does this custom server require a Bearer API key?",
        initialValue: false,
      });
      if (isCancel(needsKey)) {
        if (options.standalone) outro(chalk.dim("Local setup cancelled."));
        return false;
      }
      if (needsKey) {
        const enteredKey = await password({
          message: "Enter Bearer API key (stored in ~/.astra/.env):",
          validate: (v) => ((v ?? "").trim() ? undefined : "API key is required"),
        });
        if (isCancel(enteredKey)) {
          if (options.standalone) outro(chalk.dim("Local setup cancelled."));
          return false;
        }
        localApiKey = enteredKey.trim();
        try {
          initialModels = await fetchModelsFromServer(baseUrl, localApiKey, backend, 3000);
          serverReachable = true;
        } catch {
          // Ignore listing failure
        }
      }
    }

    // Inner loop so "Change model/URL" returns cleanly without losing server selection unless user picks rescan
    let changeConfig = false;
    while (!changeConfig) {
      // Step 4: One-Tap Model Selection
      const preset = getLocalPreset(backend);
      let modelId = "";

      if (initialModels.length > 0) {
        const modelChoices: Array<{ value: string; label: string; hint?: string }> = initialModels.map((m, idx) => ({
          value: m,
          label: m,
          hint: idx === 0 && initialModels.length === 1 ? "loaded · recommended" : idx === 0 ? "default" : undefined,
        }));
        modelChoices.push({
          value: "__manual__",
          label: "Enter model name manually...",
          hint: "type a custom model tag",
        });

        const selectedModel = await select({
          message: initialModels.length === 1 ? `Use loaded model (${initialModels[0]})?` : "Select model:",
          options: modelChoices,
        });
        if (isCancel(selectedModel)) {
          if (options.standalone) outro(chalk.dim("Local setup cancelled."));
          return false;
        }

        if (selectedModel !== "__manual__") {
          modelId = selectedModel as string;
        }
      }

      if (!modelId) {
        const manualModel = await text({
          message: `Enter ${preset.label} model name:`,
          placeholder: preset.defaultModelPlaceholder,
          initialValue: initialModels[0] ?? "",
          validate: (v) => ((v ?? "").trim() ? undefined : "Model name is required"),
        });
        if (isCancel(manualModel)) {
          if (options.standalone) outro(chalk.dim("Local setup cancelled."));
          return false;
        }
        modelId = manualModel.trim();
      }

      // Step 5: Smart Defaults (zero question bloat)
      let thinking: ThinkingMode = "auto";
      let toolProfile: ToolProfile = "auto";
      let contextWindow: number | undefined;
      let profileName = `local-${backend}`;
      const timeoutMs = 120_000;

      const defaultsMode = await select({
        message: "Execution defaults:",
        options: [
          {
            value: "recommended",
            label: "Recommended defaults (Recommended)",
            hint: "auto thinking, 120s timeout, smart local tool profile",
          },
          {
            value: "custom",
            label: "Customize advanced options",
            hint: "thinking mode, tool profile, context window, profile name",
          },
        ],
      });
      if (isCancel(defaultsMode)) {
        if (options.standalone) outro(chalk.dim("Local setup cancelled."));
        return false;
      }

      if (defaultsMode === "custom") {
        const tChoice = await select({
          message: "Reasoning / thinking tokens:",
          options: [
            { value: "auto", label: "Auto (recommended)", hint: "server default; strips <think> tags cleanly" },
            { value: "on", label: "On", hint: "show reasoning stream when supported" },
            { value: "off", label: "Off", hint: "disable thinking for faster responses" },
          ],
        });
        if (isCancel(tChoice)) {
          if (options.standalone) outro(chalk.dim("Local setup cancelled."));
          return false;
        }
        thinking = tChoice as ThinkingMode;

        const tpChoice = await select({
          message: "Tool profile:",
          options: [
            { value: "auto", label: "Auto (recommended)", hint: "core tools unless context >= 32k" },
            { value: "core", label: "Core", hint: "filesystem, git, shell, web, session & MCP (fits small contexts)" },
            { value: "full", label: "Full", hint: "core + 26 Playwright browser automation tools" },
          ],
        });
        if (isCancel(tpChoice)) {
          if (options.standalone) outro(chalk.dim("Local setup cancelled."));
          return false;
        }
        toolProfile = tpChoice as ToolProfile;

        const ctxInput = await text({
          message: "Context window tokens (optional, Enter to skip):",
          placeholder: "32768",
          defaultValue: "",
          validate: (v) => {
            const s = (v ?? "").trim();
            if (!s) return undefined;
            const n = Number(s);
            return Number.isInteger(n) && n > 0 ? undefined : "Must be a positive integer";
          },
        });
        if (isCancel(ctxInput)) {
          if (options.standalone) outro(chalk.dim("Local setup cancelled."));
          return false;
        }
        if (ctxInput.trim()) {
          contextWindow = parseInt(ctxInput.trim(), 10);
        }

        const pInput = await text({
          message: "Profile name in astra.json:",
          placeholder: `local-${backend}`,
          initialValue: `local-${backend}`,
          validate: (v) => ((v ?? "").trim() ? undefined : "Profile name cannot be empty"),
        });
        if (isCancel(pInput)) {
          if (options.standalone) outro(chalk.dim("Local setup cancelled."));
          return false;
        }
        profileName = pInput.trim();
      }

      // Step 6: Live Verification & Atomic Save
      let shouldSave = true;
      if (serverReachable || isCustomUrl) {
        let testRes: Awaited<ReturnType<typeof testLocalConnection>>;
        try {
          testRes = await withSpinner(
            {
              message: `Verifying & warming up ${modelId} at ${baseUrl}...`,
              doneMessage: "connection verified",
              failMessage: "verification failed",
            },
            async () => {
              const res = await testLocalConnection({
                provider: backend,
                backend,
                profileName,
                modelId,
                baseUrl,
                apiKey: localApiKey ?? existingLocalKey ?? "local",
                timeoutMs: 60_000,
                contextWindow,
                thinking,
                structuredOutputs: false,
                toolProfile,
                resolvedToolProfile:
                  toolProfile === "full" || (toolProfile === "auto" && (contextWindow ?? 0) >= 32_768)
                    ? "full"
                    : "core",
              });
              if (!res.ok) {
                const err = new Error(res.error ?? "Connection check failed") as Error & {
                  testResult?: Awaited<ReturnType<typeof testLocalConnection>>;
                };
                err.testResult = res;
                throw err;
              }
              return res;
            },
          );
        } catch (err) {
          const wrapped = err as { testResult?: Awaited<ReturnType<typeof testLocalConnection>> };
          testRes = wrapped.testResult ?? {
            ok: false,
            error: err instanceof Error ? err.message : String(err),
            hint: `Ensure ${preset.label} is running (${preset.startHint}) and "${modelId}" is available.`,
          };
        }

        if (testRes.ok) {
          console.log(
            chalk.green(`\n  ✔ Connected (${modelId} · TTFT: ${testRes.ttftMs ?? 0}ms)\n`),
          );
        } else {
          const errText = testRes.error ?? "Unknown error";
          console.log(chalk.yellow(`\n  ⚠ Connection check failed: ${errText}`));
          if (testRes.hint && !errText.includes(testRes.hint)) {
            console.log(chalk.dim(`    Tip: ${testRes.hint}\n`));
          } else {
            console.log();
          }

          const recovery = await select({
            message: "How would you like to proceed?",
            options: [
              { value: "save", label: "Save configuration anyway", hint: "save profile for when server/model is ready" },
              { value: "retry", label: "Change model / URL", hint: "pick another model or rescan servers" },
              { value: "cancel", label: "Cancel", hint: "exit without modifying config" },
            ],
          });
          if (isCancel(recovery) || recovery === "cancel") {
            if (options.standalone) outro(chalk.dim("Local setup cancelled. No changes saved."));
            return false;
          }
          if (recovery === "retry") {
            changeConfig = true;
            shouldSave = false;
            continue;
          }
        }
      }

      if (shouldSave) {
        const saved = applyLocalSetupState({
          backend,
          baseUrl,
          model: modelId,
          apiKey: localApiKey,
          timeoutMs,
          contextWindow,
          thinking,
          toolProfile,
          profileName,
        });

        const cfgFile = `${getConfigDir()}/astra.json`;
        console.log(
          chalk.green(`\n  ✔ Local LLM configured!`) +
            chalk.dim(` (Profile: `) +
            chalk.cyan(saved.profileName) +
            chalk.dim(`, Model: `) +
            chalk.white(modelId) +
            chalk.dim(`)`),
        );
        console.log(chalk.dim(`    Saved to: ${cfgFile}\n`));

        if (options.standalone) {
          outro(
            chalk.green(
              `Ready! Run ` + chalk.cyan(`astra "explain this codebase"`) + chalk.green(` or `) + chalk.cyan(`astra local status`),
            ),
          );
        }
        return true;
      }
    }
  }
}
