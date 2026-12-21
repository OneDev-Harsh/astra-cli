/**
 * Error Classification Module
 *
 * Analyzes errors to determine if they are retryable and
 * suggests appropriate retry delays.
 */

import { ErrorCategory, type ClassifiedError } from './retry-config';

/**
 * HTTP status codes that indicate rate limiting
 */
const RATE_LIMIT_STATUS_CODES = [429, 503];

/**
 * HTTP status codes that indicate server errors (potentially transient)
 */
const SERVER_ERROR_STATUS_CODES = [500, 502, 504];

/**
 * HTTP status codes that indicate authentication failures
 */
const AUTH_STATUS_CODES = [401, 403];

/**
 * Network error codes that indicate connectivity issues
 */
const NETWORK_ERROR_CODES = [
    'ECONNRESET',
    'ECONNREFUSED',
    'ETIMEDOUT',
    'ENOTFOUND',
    'EAI_AGAIN',
    'ENETUNREACH',
    'EHOSTUNREACH',
    'EPIPE',
    'ECONNABORTED',
];

/**
 * Error message patterns that indicate specific error categories
 */
const ERROR_PATTERNS: { pattern: RegExp; category: ErrorCategory }[] = [
    // Rate limiting
    { pattern: /rate\s*limit/i, category: ErrorCategory.RATE_LIMIT },
    { pattern: /too\s*many\s*requests/i, category: ErrorCategory.RATE_LIMIT },
    { pattern: /throttl/i, category: ErrorCategory.RATE_LIMIT },
    { pattern: /quota\s*exceeded/i, category: ErrorCategory.RATE_LIMIT },

    // Network errors
    { pattern: /network\s*error/i, category: ErrorCategory.NETWORK },
    { pattern: /connection\s*refused/i, category: ErrorCategory.NETWORK },
    { pattern: /connection\s*reset/i, category: ErrorCategory.NETWORK },
    { pattern: /dns\s*error/i, category: ErrorCategory.NETWORK },
    { pattern: /socket\s*hang\s*up/i, category: ErrorCategory.NETWORK },

    // Timeout errors
    { pattern: /timeout/i, category: ErrorCategory.TIMEOUT },
    { pattern: /timed?\s*out/i, category: ErrorCategory.TIMEOUT },
    { pattern: /deadline\s*exceeded/i, category: ErrorCategory.TIMEOUT },

    // Authentication errors
    { pattern: /unauthorized/i, category: ErrorCategory.AUTH },
    { pattern: /forbidden/i, category: ErrorCategory.AUTH },
    { pattern: /invalid\s*api\s*key/i, category: ErrorCategory.AUTH },
    { pattern: /authentication\s*failed/i, category: ErrorCategory.AUTH },
    { pattern: /api\s*key\s*invalid/i, category: ErrorCategory.AUTH },

    // Permanent errors
    { pattern: /not\s*found/i, category: ErrorCategory.PERMANENT },
    { pattern: /invalid\s*request/i, category: ErrorCategory.PERMANENT },
    { pattern: /bad\s*request/i, category: ErrorCategory.PERMANENT },
    { pattern: /malformed/i, category: ErrorCategory.PERMANENT },
    { pattern: /unsupported/i, category: ErrorCategory.PERMANENT },
];

/**
 * Unwrap nested error causes cleanly without infinite loops.
 */
function collectErrorChain(error: Error): Error[] {
    const chain: Error[] = [];
    const seen = new Set<unknown>();
    let current: unknown = error;
    while (current instanceof Error && !seen.has(current) && chain.length < 6) {
        seen.add(current);
        chain.push(current);
        current = (current as { cause?: unknown }).cause;
    }
    return chain;
}

function isLocalEndpointTarget(message: string): boolean {
    return /\b(?:127\.0\.0\.1|localhost|\[::1\]|0\.0\.0\.0)(?::\d+)?\b/i.test(message);
}

function isLocalProviderErrorObject(error: Error): {
    isLocal: boolean;
    code?: string;
    statusCode?: number;
    hint?: string;
} {
    for (const err of collectErrorChain(error)) {
        const rec = err as unknown as Record<string, unknown>;
        if (err.name === "LocalProviderError" || rec.isLocalError === true) {
            const rawCode =
                typeof rec.originalCode === "string"
                    ? rec.originalCode
                    : typeof rec.code === "string"
                      ? rec.code
                      : undefined;
            return {
                isLocal: true,
                code: rawCode,
                statusCode: typeof rec.statusCode === "number" ? rec.statusCode : undefined,
                hint: typeof rec.hint === "string" ? rec.hint : undefined,
            };
        }
    }
    return { isLocal: false };
}

/**
 * Extract status code from various error formats
 */
function extractStatusCode(error: Error): number | undefined {
    for (const err of collectErrorChain(error)) {
        if ('status' in err && typeof err.status === 'number') {
            return err.status;
        }
        if ('statusCode' in err && typeof err.statusCode === 'number') {
            return err.statusCode;
        }

        // Extract explicit HTTP status codes only (avoid matching line numbers, counts, etc.)
        const explicitMatch = err.message.match(
            /\b(?:http(?:\/\d\.\d)?\s+|status(?:\s*code)?[:=\s]+)([1-5]\d{2})\b/i,
        );
        if (explicitMatch) {
            return parseInt(explicitMatch[1]!, 10);
        }

        const trailingStatusMatch = err.message.match(
            /\b([45]\d{2})\s+(?:bad\s+request|unauthorized|forbidden|not\s+found|too\s+many\s+requests|internal\s+server\s+error|bad\s+gateway|service\s+unavailable|gateway\s+timeout)\b/i,
        );
        if (trailingStatusMatch) {
            return parseInt(trailingStatusMatch[1]!, 10);
        }
    }

    return undefined;
}

/**
 * Extract error code from various error formats
 */
function extractErrorCode(error: Error): string | undefined {
    for (const err of collectErrorChain(error)) {
        if ('code' in err && typeof err.code === 'string') {
            return err.code;
        }
    }
    return undefined;
}

/**
 * Determine if an error category is retryable
 */
function isRetryableCategory(category: ErrorCategory): boolean {
    switch (category) {
        case ErrorCategory.TRANSIENT:
        case ErrorCategory.RATE_LIMIT:
        case ErrorCategory.NETWORK:
        case ErrorCategory.TIMEOUT:
        case ErrorCategory.UNKNOWN:
            return true;
        case ErrorCategory.PERMANENT:
        case ErrorCategory.AUTH:
            return false;
    }
}

/**
 * Get suggested delay for an error category
 */
function getSuggestedDelay(category: ErrorCategory): number {
    switch (category) {
        case ErrorCategory.RATE_LIMIT:
            return 5000; // 5 seconds for rate limits
        case ErrorCategory.NETWORK:
            return 2000; // 2 seconds for network issues
        case ErrorCategory.TIMEOUT:
            return 3000; // 3 seconds for timeouts
        case ErrorCategory.TRANSIENT:
        case ErrorCategory.UNKNOWN:
            return 1000; // 1 second for transient/unknown
        case ErrorCategory.PERMANENT:
        case ErrorCategory.AUTH:
            return 0; // No delay for permanent errors
    }
}

/**
 * Classify an error to determine retry behavior
 */
export function classifyError(error: Error): ClassifiedError {
    const chain = collectErrorChain(error);
    const combinedMessage = chain.map((e) => e.message || '').join(' | ');
    const message = error.message || 'Unknown error';
    const localInfo = isLocalProviderErrorObject(error);
    const statusCode = localInfo.statusCode ?? extractStatusCode(error);
    const errorCode = localInfo.code ?? extractErrorCode(error);
    const isLocalTarget = localInfo.isLocal || isLocalEndpointTarget(combinedMessage);

    let category: ErrorCategory = ErrorCategory.UNKNOWN;

    // Explicit fast-fail checks for local endpoints:
    // keep timeouts and 503 (model loading) retryable, fail fast on ECONNREFUSED, local ENOTFOUND, 401/403, 404.
    if (isLocalTarget) {
        if (errorCode === 'ETIMEDOUT' || error.name === 'TimeoutError' || /timed?\s*out/i.test(combinedMessage)) {
            category = ErrorCategory.TIMEOUT;
        } else if (statusCode === 503) {
            category = ErrorCategory.RATE_LIMIT;
        } else if (statusCode === 401 || statusCode === 403) {
            category = ErrorCategory.AUTH;
        } else if (
            statusCode === 404 ||
            errorCode === 'ECONNREFUSED' ||
            errorCode === 'LOCAL_ECONNREFUSED' ||
            errorCode === 'ConnectionRefused' ||
            errorCode === 'ENOTFOUND' ||
            errorCode === 'LOCAL_ENOTFOUND' ||
            /ECONNREFUSED|connection\s*refused|unable to connect|ENOTFOUND|model.*not found/i.test(combinedMessage)
        ) {
            category = ErrorCategory.PERMANENT;
        }
    }

    // Check HTTP status codes
    if (category === ErrorCategory.UNKNOWN && statusCode) {
        if (RATE_LIMIT_STATUS_CODES.includes(statusCode)) {
            category = ErrorCategory.RATE_LIMIT;
        } else if (AUTH_STATUS_CODES.includes(statusCode)) {
            category = ErrorCategory.AUTH;
        } else if (SERVER_ERROR_STATUS_CODES.includes(statusCode)) {
            category = ErrorCategory.TRANSIENT;
        } else if (statusCode >= 400 && statusCode < 500) {
            category = ErrorCategory.PERMANENT;
        }
    }

    // Check error codes
    if (category === ErrorCategory.UNKNOWN && errorCode && NETWORK_ERROR_CODES.includes(errorCode)) {
        category = ErrorCategory.NETWORK;
    }

    // Check error message patterns (if not already classified)
    if (category === ErrorCategory.UNKNOWN) {
        for (const { pattern, category: cat } of ERROR_PATTERNS) {
            if (pattern.test(message)) {
                category = cat;
                break;
            }
        }
    }

    const isRetryable = isRetryableCategory(category);
    const suggestedDelayMs = getSuggestedDelay(category);

    return {
        originalError: error,
        category,
        message,
        statusCode,
        isRetryable,
        suggestedDelayMs,
    };
}

/**
 * Check if an error is retryable
 */
export function isRetryable(error: Error): boolean {
    return classifyError(error).isRetryable;
}

/**
 * Get retry delay for an error
 */
export function getRetryDelay(error: Error): number {
    return classifyError(error).suggestedDelayMs;
}
