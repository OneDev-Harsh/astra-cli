export type RagDevice = "cpu" | "auto";

export type RagEmbeddingProvider = "none" | "ollama" | "openai-compatible";

export interface RagEmbeddingConfig {
  provider: RagEmbeddingProvider;
  model?: string;
  baseUrl?: string;
  apiKey?: string;
  device?: RagDevice;
  timeoutMs?: number;
}

export interface RagConfig {
  enabled?: boolean;
  autoIndex?: boolean;
  maxFileSizeBytes?: number;
  extraPaths?: string[];
  exclude?: string[];
  embedding?: RagEmbeddingConfig;
}

export const DEFAULT_RAG_CONFIG: Required<
  Pick<RagConfig, "enabled" | "autoIndex" | "maxFileSizeBytes" | "extraPaths" | "exclude">
> & { embedding: Required<Pick<RagEmbeddingConfig, "provider" | "device" | "timeoutMs">> } = {
  enabled: true,
  autoIndex: true,
  maxFileSizeBytes: 512 * 1024,
  extraPaths: [],
  exclude: [],
  embedding: {
    provider: "none",
    device: "cpu",
    timeoutMs: 8000,
  },
};

export type ScannedFileType = "code" | "markdown" | "document" | "text";

export interface ExistingIndexedFileMeta {
  id: number;
  relPath: string;
  contentHash: string;
  mtimeMs: number;
  sizeBytes: number;
}

export interface ScannedFile {
  relPath: string;
  absPath: string;
  rootDir: string;
  mtimeMs: number;
  sizeBytes: number;
  contentHash: string;
  fileType: ScannedFileType;
  content: string;
  unchanged?: boolean;
}

export interface ScanWorkspaceResult {
  files: ScannedFile[];
  unchangedRelPaths: string[];
  skippedSecretCount: number;
  skippedBinaryOrLargeCount: number;
  errors: string[];
}

export interface FileChunk {
  chunkIndex: number;
  startLine: number;
  endLine: number;
  symbolHint: string | null;
  content: string;
  tokenEstimate: number;
}

export interface Embedder {
  readonly modelId: string | null;
  readonly dim: number | null;
  readonly isAvailable: boolean;
  embedBatch(texts: string[]): Promise<(Float32Array | null)[]>;
  embedQuery(text: string): Promise<Float32Array | null>;
}

export interface IndexWorkspaceStats {
  workspacePath: string;
  totalScanned: number;
  indexed: number;
  skippedUnchanged: number;
  removed: number;
  totalChunks: number;
  embeddedChunks: number;
  embeddingModel: string | null;
  durationMs: number;
  errors: string[];
}

export interface WorkspaceIndexStatus {
  workspacePath: string;
  indexedFiles: number;
  totalChunks: number;
  embeddedChunks: number;
  embeddingModel: string | null;
  lastIndexedAt: string | null;
}

export interface RagSearchHit {
  chunkId: number;
  relPath: string;
  absPath: string;
  startLine: number;
  endLine: number;
  symbolHint: string | null;
  content: string;
  tokenEstimate: number;
  score: number;
  matchSource: "hybrid" | "fts" | "vector";
  ftsRank: number | null;
  vectorScore: number | null;
}

export interface RagSearchResult {
  query: string;
  hits: RagSearchHit[];
  formatted: string;
  mode: "hybrid" | "fts-only";
  totalChunksInWorkspace: number;
  indexedFilesInWorkspace: number;
}
