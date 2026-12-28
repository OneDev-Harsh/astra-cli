interface AstraSessionGlobals {
  __ASTRA_SKIP_AUTO_RESUME__?: boolean;
  __ASTRA_RESUME_SESSION__?: string;
}

const g = globalThis as AstraSessionGlobals;

export function consumeSkipAutoResumeFlag(): boolean {
  const skip = Boolean(g.__ASTRA_SKIP_AUTO_RESUME__);
  if (skip) {
    delete g.__ASTRA_SKIP_AUTO_RESUME__;
  }
  return skip;
}

export function setSkipAutoResumeFlag(value: boolean): void {
  if (value) {
    g.__ASTRA_SKIP_AUTO_RESUME__ = true;
  } else {
    delete g.__ASTRA_SKIP_AUTO_RESUME__;
  }
}

export function getPendingResumeSessionId(): string | undefined {
  return g.__ASTRA_RESUME_SESSION__;
}

export function consumePendingResumeSessionId(): string | undefined {
  const id = g.__ASTRA_RESUME_SESSION__;
  if (id !== undefined) {
    delete g.__ASTRA_RESUME_SESSION__;
  }
  return id;
}

export function setPendingResumeSessionId(sessionId: string | undefined): void {
  if (sessionId) {
    g.__ASTRA_RESUME_SESSION__ = sessionId;
  } else {
    delete g.__ASTRA_RESUME_SESSION__;
  }
}
