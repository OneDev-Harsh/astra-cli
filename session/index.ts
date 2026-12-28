// ── Store (raw persistence layer) ─────────────────────────────────────────
export {
  listSessions,
  getSession,
  getMostRecentSession,
  createSession,
  updateSession,
  deleteSession,
  clearAllSessions,
  appendTranscript,
  readSessionActions,
  getSessionStats,
  flushSessionStore,
  searchSessions,
} from "./store";
export type {
  SessionMode,
  SessionStatus,
  SessionEntry,
  TranscriptMessage,
  SessionStoreIndex,
  SessionStats,
} from "./store";

// ── Cache stats ─────────────────────────────────────────────────────────────
export type { CacheStats } from "./session-cache";

// ── Context building ───────────────────────────────────────────────────────
export {
  captureSessionContext,
  buildContextSummary,
  buildSessionOneliner,
} from "./session-context";
export type { SessionContextData } from "./session-context";
export {
  buildSessionStartupContext,
  compactConversationWindow,
  buildRetrievalHint,
} from "./context-builder";
export type {
  SessionStartupContextOptions,
  CompactWindowOptions,
  RetrievalHintOptions,
} from "./context-builder";
export {
  getMemoryDb,
  getMemoryDbPath,
  closeMemoryDb,
  closeAllMemoryDbs,
  normalizeWorkspacePath,
} from "./db";
export {
  consumeSkipAutoResumeFlag,
  setSkipAutoResumeFlag,
  getPendingResumeSessionId,
  consumePendingResumeSessionId,
  setPendingResumeSessionId,
} from "./runtime-flags";

// ── Session lifecycle ──────────────────────────────────────────────────────
export {
  beginSession,
  endSession,
  endMultiSession,
  markSessionInterrupted,
  recordUserMessage,
  recordAgentMessage,
  getResumableSession,
  getSessionHistory,
  removeSession,
  formatSessionLine,
} from "./session-manager";
export type { BeginSessionResult } from "./session-manager";

// ── Agent tools ────────────────────────────────────────────────────────────
export { createSessionTools } from "./session-tools";
