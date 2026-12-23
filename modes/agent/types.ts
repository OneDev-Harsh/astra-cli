export type ActionType = 
    | 'file_create'
    | 'file_modify'
    | 'file_delete'
    | 'folder_create'
    | 'code_analysis'
    | 'tool_execute'

export type ActionStatus = 'pending' | 'executed' | 'approved' | 'rejected'

export interface DocumentChangeSummary {
    format: string;
    structure?: string;
    changes?: string[];
}

export interface StagedBinaryEntry {
    bytes: Uint8Array;
    mediaType: string;
    summary: DocumentChangeSummary;
    byteSizeBefore?: number;
    sha256Before?: string;
    sha256After: string;
    actionType: 'file_create' | 'file_modify';
}

export interface ActionLog {
    id: string;
    timestamp: Date;
    type: ActionType;
    path: string;
    details: {
        before?: string;
        after?: string;
        toolName?: string;
        toolResult?: string;
        error?: string;
        command?: string;
        isBinary?: boolean;
        mediaType?: string;
        binaryFormat?: string;
        binaryStructure?: string;
        binaryChanges?: string[];
        binarySummary?: string;
        byteSizeBefore?: number;
        byteSizeAfter?: number;
        sha256Before?: string;
        sha256After?: string;
    };
    status: ActionStatus;
    userApproved?: boolean;
}

export interface AgentConfig {
    codebasePath: string;
    maxFileSizeToRead: number;
    excludePatterns: string[];
    tools: {
        allowShellExecution: boolean;
        allowFileModification: boolean;
        allowFileCreation: boolean;
        allowFolderCreation: boolean;
    }
}

export const defaultAgentConfig = (): AgentConfig => ({
    codebasePath: process.cwd(),
    maxFileSizeToRead: 1024*1024,
    excludePatterns: [
        'node_modules',
        '.git',
        'dist',
        'build',
        '.next',
        '*.log',
        '.env*'
    ],
    tools: {
        allowShellExecution: true,
        allowFileModification: true,
        allowFileCreation: true,
        allowFolderCreation: true,
    }
})

export interface ToolExecutorOptions {
    approveShellCommand?: ShellApprovalCallback;
    shellPolicy?: "ask" | "allow-readonly" | "allow-all";
    maxBinaryFileBytes?: number;
}

export type ShellApprovalDecision = "allow_once" | "allow_session" | "deny";

export interface ShellApprovalRequest {
    command: string;
    isBackground: boolean;
    cwd: string;
    risk: "mutating";
    reason: string;
}

export type ShellApprovalCallback = (
    req: ShellApprovalRequest,
) => Promise<ShellApprovalDecision>;

export function isMutationType(t: ActionType): boolean {
    return (
        t==='file_create' ||
        t==='file_modify' ||
        t==='file_delete' ||
        t==='folder_create' ||
        t==='tool_execute' 
    )
}