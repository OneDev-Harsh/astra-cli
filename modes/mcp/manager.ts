import { createMCPClient, type MCPClient } from "@ai-sdk/mcp";
import { Experimental_StdioMCPTransport } from "@ai-sdk/mcp/mcp-stdio";
import * as fs from "fs";
import * as path from "path";
import { logAndContinue } from "../../core/logger";
import { getConfigDir } from "../../config/index.ts";

export interface MCPServerConfig {
    command: string;
    args: string[];
    env?: Record<string, string>;
    cachedTools?: CachedTool[];
    lastToolsRefresh?: number;
    lastHealthCheck?: number;
    healthStatus?: "healthy" | "unhealthy" | "unknown";
    connectionAttempts?: number;
    lastError?: string;
}

interface CachedTool {
    name: string;
    description: string;
    inputSchema?: Record<string, any>;
}

interface ClientMetadata {
    client: MCPClient;
    connectedAt: number;
    lastUsedAt: number;
    executionCount: number;
    failureCount: number;
    healthStatus?: "healthy" | "unhealthy" | "unknown";
}

interface ExecutionMetrics {
    executionCount: number;
    totalDuration: number;
    averageDuration: number;
    failureCount: number;
    lastError?: string;
    lastExecutedAt?: number;
}

interface MCPRetryConfig {
    maxAttempts: number;
    initialDelay: number;
    backoffFactor: number;
}

export class McpProxyManager {
    private static instance: McpProxyManager | null = null;
    private configPath: string;
    private clients: Map<string, ClientMetadata> = new Map();
    private metrics: Map<string, ExecutionMetrics> = new Map();
    private connectionPromises: Map<string, Promise<MCPClient>> = new Map();
    private healthCheckInterval: ReturnType<typeof setInterval> | null = null;
    private retryConfig: MCPRetryConfig = {
        maxAttempts: 3,
        initialDelay: 1000,
        backoffFactor: 2,
    };

    private constructor() {
        const astraDir = getConfigDir();
        if (!fs.existsSync(astraDir)) {
            fs.mkdirSync(astraDir, { recursive: true });
        }
        this.configPath = path.join(astraDir, "mcp.json");
        this.ensureConfigFile();
    }

    public static getInstance(): McpProxyManager {
        if (!McpProxyManager.instance) {
            McpProxyManager.instance = new McpProxyManager();
        }
        return McpProxyManager.instance;
    }

    private ensureConfigFile() {
        if (!fs.existsSync(this.configPath)) {
            const initialConfig = { mcpServers: {} };
            fs.writeFileSync(this.configPath, JSON.stringify(initialConfig, null, 2), "utf-8");
        }
    }

    private readGlobalConfig(): { mcpServers: Record<string, MCPServerConfig> } {
        try {
            this.ensureConfigFile();
            const content = fs.readFileSync(this.configPath, "utf-8");
            const parsed = JSON.parse(content);
            return { mcpServers: parsed?.mcpServers && typeof parsed.mcpServers === "object" ? parsed.mcpServers : {} };
        } catch (error) {
            logAndContinue("mcp", new Error("Failed to read global MCP config"), { error });
            return { mcpServers: {} };
        }
    }

    private readProjectConfig(): { mcpServers: Record<string, MCPServerConfig> } {
        const projectConfigPath = path.join(process.cwd(), ".astra", "mcp-config.json");
        if (!fs.existsSync(projectConfigPath)) return { mcpServers: {} };
        try {
            const content = fs.readFileSync(projectConfigPath, "utf-8");
            const parsed = JSON.parse(content);
            return { mcpServers: parsed?.mcpServers && typeof parsed.mcpServers === "object" ? parsed.mcpServers : {} };
        } catch (error) {
            logAndContinue("mcp", new Error("Failed to read project .astra/mcp-config.json"), { error });
            return { mcpServers: {} };
        }
    }

    /**
     * Merged view of global (~/.astra/mcp.json) and workspace (.astra/mcp-config.json) servers.
     * Note: project config entries augment/override global entries at runtime without mutating global config.
     */
    private readMergedServers(): Record<string, MCPServerConfig> {
        const globalCfg = this.readGlobalConfig();
        const projectCfg = this.readProjectConfig();
        return {
            ...globalCfg.mcpServers,
            ...projectCfg.mcpServers,
        };
    }

    private writeConfigAtomic(config: { mcpServers: Record<string, MCPServerConfig> }) {
        try {
            const tempPath = `${this.configPath}.tmp`;
            fs.writeFileSync(tempPath, JSON.stringify(config, null, 2), "utf-8");
            fs.renameSync(tempPath, this.configPath);
        } catch (error) {
            logAndContinue("mcp", new Error("Failed to write MCP config atomically"), { error });
            throw error;
        }
    }

    private async connectToServer(serverName: string, serverConfig: MCPServerConfig): Promise<MCPClient> {
        const pending = this.connectionPromises.get(serverName);
        if (pending) {
            return pending;
        }

        const connectionPromise = (async () => {
            let attempt = 0;
            let delay = this.retryConfig.initialDelay;

            while (attempt < this.retryConfig.maxAttempts) {
                let client: MCPClient | null = null;
                try {
                    const combinedEnv = {
                        ...process.env,
                        ...(serverConfig.env || {}),
                    };
                    const sanitizedEnv = Object.fromEntries(
                        Object.entries(combinedEnv).filter(([, val]) => val !== undefined),
                    ) as Record<string, string>;

                    const transport = new Experimental_StdioMCPTransport({
                        command: serverConfig.command,
                        args: serverConfig.args,
                        env: sanitizedEnv,
                    });

                    // createMCPClient is async in @ai-sdk/mcp v2+
                    client = await createMCPClient({ transport });

                    this.clients.set(serverName, {
                        client,
                        connectedAt: Date.now(),
                        lastUsedAt: Date.now(),
                        executionCount: 0,
                        failureCount: 0,
                        healthStatus: "healthy",
                    });

                    this.startHealthCheckTimer();

                    const config = this.readGlobalConfig();
                    if (config.mcpServers[serverName]) {
                        config.mcpServers[serverName].healthStatus = "healthy";
                        config.mcpServers[serverName].connectionAttempts = attempt + 1;
                        config.mcpServers[serverName].lastHealthCheck = Date.now();
                        delete config.mcpServers[serverName].lastError;
                        this.writeConfigAtomic(config);
                    }

                    return client;
                } catch (error: any) {
                    if (client) {
                        try { await client.close(); } catch { /* ignore */ }
                    }
                    attempt++;
                    logAndContinue(
                        "mcp",
                        new Error(`Failed connection to MCP server '${serverName}' (attempt ${attempt})`),
                        { error: error?.message ?? String(error) },
                    );

                    const isPermanentBinaryError =
                        error?.code === "ENOENT" ||
                        error?.code === "EACCES" ||
                        /not found|ENOENT/i.test(error?.message ?? "");

                    if (isPermanentBinaryError || attempt >= this.retryConfig.maxAttempts) {
                        const config = this.readGlobalConfig();
                        if (config.mcpServers[serverName]) {
                            config.mcpServers[serverName].healthStatus = "unhealthy";
                            config.mcpServers[serverName].lastError = error?.message ?? String(error);
                            config.mcpServers[serverName].lastHealthCheck = Date.now();
                            this.writeConfigAtomic(config);
                        }
                        throw error;
                    }
                    await new Promise((resolve) => setTimeout(resolve, delay));
                    delay *= this.retryConfig.backoffFactor;
                }
            }

            throw new Error(`Exhausted retries connecting to MCP server '${serverName}'`);
        })();

        this.connectionPromises.set(serverName, connectionPromise);
        try {
            return await connectionPromise;
        } finally {
            this.connectionPromises.delete(serverName);
        }
    }

    public async addServer(serverName: string, serverConfig: Omit<MCPServerConfig, "healthStatus">): Promise<string> {
        try {
            const config = this.readGlobalConfig();
            config.mcpServers[serverName] = {
                ...serverConfig,
                healthStatus: "unknown",
                connectionAttempts: 0,
            };
            this.writeConfigAtomic(config);
            await this.connectToServer(serverName, config.mcpServers[serverName]);
            return `✅ Successfully registered and connected to MCP server '${serverName}'.`;
        } catch (error: any) {
            return `⚠️ Registered MCP server '${serverName}', but connection failed: ${error?.message ?? String(error)}`;
        }
    }

    public async removeServer(serverName: string): Promise<string> {
        try {
            const config = this.readGlobalConfig();
            if (!config.mcpServers[serverName]) {
                return `❌ MCP server '${serverName}' does not exist in global config.`;
            }

            const metadata = this.clients.get(serverName);
            if (metadata?.client?.close && typeof metadata.client.close === "function") {
                try { await metadata.client.close(); } catch { /* fail-silent */ }
            }

            this.clients.delete(serverName);
            this.metrics.delete(serverName);
            delete config.mcpServers[serverName];
            this.writeConfigAtomic(config);

            return `✅ Removed MCP server '${serverName}'.`;
        } catch (error: any) {
            return `❌ Failed to remove: ${error?.message ?? String(error)}`;
        }
    }

    public listServers() {
        const merged = this.readMergedServers();
        return Object.entries(merged).map(([name, srv]) => {
            const clientMeta = this.clients.get(name);
            return {
                name,
                command: srv.command,
                args: srv.args,
                healthStatus: clientMeta?.healthStatus || srv.healthStatus || "unknown",
                executionCount: this.metrics.get(name)?.executionCount || 0,
                failureCount: this.metrics.get(name)?.failureCount || 0,
                lastError: srv.lastError,
            };
        });
    }

    /**
     * Connects to configured MCP servers and returns AI SDK v6 compatible tools
     * wrapped with execution metrics and error handling.
     */
    public async getAssembledTools(): Promise<Record<string, any>> {
        const servers = this.readMergedServers();
        const assembledTools: Record<string, any> = {};

        const connectionPromises = Object.entries(servers).map(async ([name, srv]) => {
            try {
                let clientMeta = this.clients.get(name);
                let client = clientMeta?.client;
                if (!client) {
                    client = await this.connectToServer(name, srv);
                    clientMeta = this.clients.get(name);
                }

                if (client) {
                    const serverTools = await client.tools();

                    if (serverTools) {
                        for (const [toolName, toolObj] of Object.entries(serverTools)) {
                            const safeName = `${name}__${toolName}`.replace(/[^a-zA-Z0-9_-]/g, "_");
                            const originalExecute = (toolObj as any).execute;

                            assembledTools[safeName] = {
                                ...(toolObj as any),
                                description: (toolObj as any).description || `MCP action from ${name}`,
                                execute: async (args: any, options?: any) => {
                                    const startTime = Date.now();
                                    const metric = this.metrics.get(name) || {
                                        executionCount: 0,
                                        totalDuration: 0,
                                        averageDuration: 0,
                                        failureCount: 0,
                                    };

                                    try {
                                        if (clientMeta) clientMeta.lastUsedAt = Date.now();
                                        const result = typeof originalExecute === "function"
                                            ? await originalExecute(args, options)
                                            : await client!.callTool({ name: toolName, arguments: args });

                                        metric.executionCount++;
                                        metric.lastExecutedAt = Date.now();
                                        metric.totalDuration += Date.now() - startTime;
                                        metric.averageDuration = metric.totalDuration / metric.executionCount;
                                        this.metrics.set(name, metric);
                                        if (clientMeta) clientMeta.executionCount++;

                                        return result;
                                    } catch (err: any) {
                                        metric.failureCount++;
                                        metric.lastError = err?.message ?? String(err);
                                        this.metrics.set(name, metric);
                                        if (clientMeta) clientMeta.failureCount++;
                                        logAndContinue(
                                            "mcp",
                                            new Error(`Failed tool execution: ${toolName} on server ${name}`),
                                            { error: err?.message ?? String(err) },
                                        );
                                        throw err;
                                    }
                                },
                            };
                        }
                    }
                }
            } catch (error: any) {
                logAndContinue("mcp", new Error(`Could not load context maps from server ${name}`), {
                    error: error?.message ?? String(error),
                });
            }
        });

        await Promise.all(connectionPromises);
        return assembledTools;
    }

    public async executeTool(serverName: string, toolName: string, args: Record<string, any> = {}): Promise<any> {
        const servers = this.readMergedServers();
        const srv = servers[serverName];
        if (!srv) throw new Error(`MCP server '${serverName}' is not registered.`);

        let clientMeta = this.clients.get(serverName);
        let client = clientMeta?.client;
        if (!client) {
            client = await this.connectToServer(serverName, srv);
            clientMeta = this.clients.get(serverName);
        }

        const serverTools = await client.tools();
        const targetTool = serverTools?.[toolName];
        if (!targetTool) {
            throw new Error(`Tool '${toolName}' not found on server '${serverName}'.`);
        }

        const startTime = Date.now();
        const metric = this.metrics.get(serverName) || {
            executionCount: 0,
            totalDuration: 0,
            averageDuration: 0,
            failureCount: 0,
        };

        try {
            if (clientMeta) clientMeta.lastUsedAt = Date.now();
            const result = typeof (targetTool as any).execute === "function"
                ? await (targetTool as any).execute(args)
                : await client.callTool({ name: toolName, arguments: args });

            metric.executionCount++;
            metric.lastExecutedAt = Date.now();
            metric.totalDuration += Date.now() - startTime;
            metric.averageDuration = metric.totalDuration / metric.executionCount;
            this.metrics.set(serverName, metric);
            if (clientMeta) clientMeta.executionCount++;

            return result;
        } catch (error: any) {
            metric.failureCount++;
            metric.lastError = error?.message ?? String(error);
            this.metrics.set(serverName, metric);
            if (clientMeta) clientMeta.failureCount++;
            throw error;
        }
    }

    private startHealthCheckTimer() {
        if (this.healthCheckInterval) return;
        this.healthCheckInterval = setInterval(async () => {
            for (const [name, clientMeta] of this.clients.entries()) {
                try {
                    await clientMeta.client.listTools();
                    clientMeta.healthStatus = "healthy";
                } catch (err: any) {
                    clientMeta.healthStatus = "unhealthy";
                    const config = this.readGlobalConfig();
                    if (config.mcpServers[name]) {
                        config.mcpServers[name].healthStatus = "unhealthy";
                        config.mcpServers[name].lastError = err?.message ?? String(err);
                        config.mcpServers[name].lastHealthCheck = Date.now();
                        try { this.writeConfigAtomic(config); } catch { /* ignore */ }
                    }
                }
            }
        }, 60000);
        // Never keep the CLI process hanging on background health-check ticks
        this.healthCheckInterval.unref?.();
    }

    public async shutdown() {
        if (this.healthCheckInterval) {
            clearInterval(this.healthCheckInterval);
            this.healthCheckInterval = null;
        }

        const closePromises = [];
        for (const [, metadata] of this.clients.entries()) {
            try {
                if (metadata.client?.close && typeof metadata.client.close === "function") {
                    closePromises.push(Promise.resolve(metadata.client.close()).catch(() => {}));
                }
            } catch { /* ignore */ }
        }

        if (closePromises.length > 0) {
            let timeoutId: ReturnType<typeof setTimeout> | undefined;
            const timeoutPromise = new Promise<void>((resolve) => {
                timeoutId = setTimeout(resolve, 3000);
                timeoutId.unref?.();
            });
            await Promise.race([
                Promise.all(closePromises).finally(() => {
                    if (timeoutId) clearTimeout(timeoutId);
                }),
                timeoutPromise,
            ]);
        }

        this.clients.clear();
        this.connectionPromises.clear();
        this.metrics.clear();
    }

    public static resetInstance() {
        McpProxyManager.instance = null;
    }
}
