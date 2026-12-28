export interface SecretDetectionResult {
  hasSecret: boolean;
  rule?: string;
  reason?: string;
}

const SECRET_PATTERNS: Array<{ rule: string; pattern: RegExp; reason: string }> = [
  {
    rule: "private_key_block",
    pattern: /-----BEGIN\s+(?:[A-Z0-9]+\s+)?PRIVATE\s+KEY-----/i,
    reason: "Detected PEM/PKCS private key block",
  },
  {
    rule: "openrouter_key",
    pattern: /\bsk-or-v1-[A-Za-z0-9_-]{12,}/,
    reason: "Detected OpenRouter API key (sk-or-v1-...)",
  },
  {
    rule: "sk_prefixed_key",
    pattern: /\bsk-(?:ant-|proj-|live-|test-|unsloth-|svcacct-)?[A-Za-z0-9_-]{16,}/,
    reason: "Detected secret API key (sk-...)",
  },
  {
    rule: "github_token",
    pattern: /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9_]{16,}|\bgithub_pat_[A-Za-z0-9_]{20,}/,
    reason: "Detected GitHub personal access or OAuth token",
  },
  {
    rule: "aws_access_key",
    pattern: /\b(?:AKIA|ASIA|AROA|AIDA)[0-9A-Z]{16}\b/,
    reason: "Detected AWS IAM access key ID",
  },
  {
    rule: "slack_token_or_webhook",
    pattern: /\bxox[baprs]-[A-Za-z0-9-]{10,}|https:\/\/hooks\.slack\.com\/services\/[A-Za-z0-9_/-]+/,
    reason: "Detected Slack token or incoming webhook URL",
  },
  {
    rule: "google_api_key",
    pattern: /\bAIza[0-9A-Za-z_-]{25,}/,
    reason: "Detected Google/Firebase API key",
  },
  {
    rule: "npm_or_pypi_token",
    pattern: /\b(?:npm_[A-Za-z0-9]{20,}|pypi-[A-Za-z0-9_-]{20,})/,
    reason: "Detected npm or PyPI registry token",
  },
  {
    rule: "service_prefix_token",
    pattern: /\b(?:fc-[A-Za-z0-9]{20,}|hf_[A-Za-z0-9]{20,})/,
    reason: "Detected Firecrawl or Hugging Face API token",
  },
  {
    rule: "bearer_token",
    pattern: /\bBearer\s+[A-Za-z0-9._~+/=-]{20,}/i,
    reason: "Detected HTTP Bearer authorization token",
  },
  {
    rule: "connection_string_password",
    pattern: /\b(?:postgres(?:ql)?|mysql|mongodb(?:\+srv)?|redis|amqp):\/\/[^:\s/]+:[^@\s]{4,}@/i,
    reason: "Detected database/broker connection URL with embedded credentials",
  },
];

const ENV_ASSIGNMENT_RE =
  /\b([A-Z][A-Z0-9_]*(?:API_KEY|SECRET_KEY|ACCESS_KEY|SECRET|TOKEN|PASSWORD|PASSWD|PRIVATE_KEY))\s*[:=]\s*["']?([^\s"']{8,})["']?/gi;

const SAFE_PLACEHOLDER_PREFIXES = [
  "{env:",
  "<",
  "changeme",
  "your_",
  "your-",
  "placeholder",
  "example",
  "dummy",
  "test_",
  "***",
  "xxx",
];

function isPlaceholderValue(val: string): boolean {
  const low = val.trim().toLowerCase();
  return SAFE_PLACEHOLDER_PREFIXES.some((prefix) => low.startsWith(prefix)) || /^[*x.]+$/i.test(low);
}

/**
 * Deterministic fail-closed secret detector.
 * Blocks API keys, private keys, Bearer tokens, connection passwords, and sensitive env assignments.
 */
export function detectSecret(text: string): SecretDetectionResult {
  if (!text) return { hasSecret: false };

  for (const item of SECRET_PATTERNS) {
    if (item.pattern.test(text)) {
      return {
        hasSecret: true,
        rule: item.rule,
        reason: item.reason,
      };
    }
  }

  ENV_ASSIGNMENT_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = ENV_ASSIGNMENT_RE.exec(text)) !== null) {
    const val = m[2] ?? "";
    if (!isPlaceholderValue(val)) {
      return {
        hasSecret: true,
        rule: "sensitive_env_assignment",
        reason: `Detected hardcoded secret value for ${m[1]}`,
      };
    }
  }

  return { hasSecret: false };
}

export function containsSecret(text: string): boolean {
  return detectSecret(text).hasSecret;
}
