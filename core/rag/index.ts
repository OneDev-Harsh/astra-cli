export {
  DEFAULT_RAG_CONFIG,
  type Embedder,
  type ExistingIndexedFileMeta,
  type FileChunk,
  type IndexWorkspaceStats,
  type RagConfig,
  type RagDevice,
  type RagEmbeddingConfig,
  type RagEmbeddingProvider,
  type RagSearchHit,
  type RagSearchResult,
  type ScanWorkspaceResult,
  type ScannedFile,
  type ScannedFileType,
  type WorkspaceIndexStatus,
} from "./types.ts";

export { isSecretBlockedFile, scanWorkspace } from "./scanner.ts";
export { chunkFile, estimateTokens } from "./chunker.ts";
export {
  NoopEmbedder,
  OllamaEmbedder,
  OpenAICompatibleEmbedder,
  cosineSimilarityNormalized,
  createEmbedder,
  deserializeEmbedding,
  l2Normalize,
  serializeEmbedding,
} from "./embedder.ts";
export { clearWorkspaceIndex, getWorkspaceIndexStatus, indexWorkspace } from "./indexer.ts";
export { formatRagResults, searchWorkspace } from "./retriever.ts";
