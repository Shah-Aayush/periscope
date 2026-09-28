/**
 * extension/security.js: credential scrubbing for Periscope
 *
 * Scrubs sensitive data before it leaves the browser so secrets never
 * reach the native host, the MCP server, or the model.
 *
 * Rule: scrub FIRST, truncate SECOND. Truncation breaks detection:
 * a JWT cut to 500 chars loses its signature and evades the pattern.
 *
 * Loaded two ways: as a classic content script (before content-agent.js) and
 * as a side-effect ES module import in the service worker. Either way it only
 * publishes globalThis.PeriscopeSecurity, and it is safe to load twice.
 */

(() => {
  if (globalThis.PeriscopeSecurity) return;

  const REDACTED = "[REDACTED]";

  /** Header names whose value is always a credential (compared lower-case). */
  const SENSITIVE_HEADERS = new Set([
    "authorization",
    "proxy-authorization",
    "authentication",
    "cookie",
    "set-cookie",
    "x-api-key",
    "api-key",
    "apikey",
    "x-auth-token",
    "x-access-token",
    "x-session-token",
    "x-csrf-token",
    "x-xsrf-token",
    "x-amz-security-token",
    "x-goog-api-key",
    "x-functions-key",
    "x-secret",
  ]);

  /** High-confidence vendor-prefixed secret shapes. */
  const SECRET_PATTERNS = [
    // PEM private key blocks (multi-line, must run first).
    /-----BEGIN (?:[A-Z]+ )?PRIVATE KEY-----[\s\S]*?-----END (?:[A-Z]+ )?PRIVATE KEY-----/g,
    // Vendor session/client identifiers (Clerk etc.).
    /\b(?:sess|session|client|tok|token|auth|cred|secret|apikey)_[A-Za-z0-9]{16,}\b/gi,
    // AWS access key IDs.
    /\b(?:AKIA|ASIA|AGPA|AIDA|AROA|AIPA|ANPA|ANVA)[A-Z0-9]{16}\b/g,
    // GitHub tokens: classic and fine-grained.
    /\bgithub_pat_[A-Za-z0-9_]{20,}\b/g,
    /\bgh[pousr]_[A-Za-z0-9]{20,}\b/g,
    // AI service API keys (common prefixes).
    /\bsk-(?:ant-)?[A-Za-z0-9_-]{20,}\b/g,
    // Stripe and similar live/test keys.
    /\b(?:sk|pk|rk)_(?:live|test)_[A-Za-z0-9]{10,}\b/g,
    // Slack tokens.
    /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/g,
    // Google API keys.
    /\bAIza[A-Za-z0-9_-]{35}\b/g,
  ];

  /**
   * Base64url starting with '{"': many things look like this including
   * harmless Clerk image params. Each candidate is checked by isJwt().
   */
  const JWT_CANDIDATE = /\beyJ[A-Za-z0-9_-]{15,}(?:\.[A-Za-z0-9_-]+){0,2}/g;
  const JWT_HEADER_FIELDS = /"(?:alg|typ|kid)"/;

  function decodeBase64Prefix(value) {
    const usable = value.slice(0, 40);
    const aligned = usable.slice(0, usable.length - (usable.length % 4));
    if (!aligned) return "";
    try {
      return atob(aligned.replace(/-/g, "+").replace(/_/g, "/"));
    } catch {
      return "";
    }
  }

  function isJwt(candidate) {
    if (candidate.split(".").length >= 3) return true;
    return JWT_HEADER_FIELDS.test(decodeBase64Prefix(candidate.split(".")[0] ?? ""));
  }

  const AUTH_SCHEME = /\b(Bearer|Basic|Token|Digest)\s+[A-Za-z0-9._~+/=-]{16,}/gi;

  const SECRETISH_KEY =
    /("(?:[^"]*(?:password|passwd|secret|token|api[_-]?key|apikey|credential|private[_-]?key|auth)[^"]*)"\s*:\s*)"(?:[^"\\]|\\.)*"/gi;

  const SECRETISH_KEY_NAME =
    /(password|passwd|secret|api[_-]?key|apikey|credential|private[_-]?key|access[_-]?token|refresh[_-]?token)/i;

  /** Replace secret-shaped substrings in a single string. */
  function redactString(value) {
    if (typeof value !== "string" || value.length === 0) return value;
    let out = value;
    for (const pattern of SECRET_PATTERNS) out = out.replace(pattern, REDACTED);
    out = out.replace(JWT_CANDIDATE, (m) => (isJwt(m) ? REDACTED : m));
    out = out.replace(AUTH_SCHEME, (_m, scheme) => `${scheme} ${REDACTED}`);
    out = out.replace(SECRETISH_KEY, (_m, keyPart) => `${keyPart}"${REDACTED}"`);
    return out;
  }

  /** Scrub header object: sensitive names always redacted, others string-scrubbed. */
  function redactHeaders(headers) {
    const out = {};
    if (!headers || typeof headers !== "object") return out;
    for (const [name, value] of Object.entries(headers)) {
      if (SENSITIVE_HEADERS.has(name.toLowerCase())) {
        out[name] = REDACTED;
      } else {
        out[name] = typeof value === "string" ? redactString(value) : value;
      }
    }
    return out;
  }

  /** Recursively scrub an arbitrary value (used for network bodies, console args). */
  function redactValue(value, _seen) {
    const seen = _seen ?? new WeakSet();
    if (typeof value === "string") return redactString(value);
    if (value === null || typeof value !== "object") return value;
    if (seen.has(value)) return "[Circular]";
    seen.add(value);
    if (Array.isArray(value)) return value.map((item) => redactValue(item, seen));
    const out = {};
    for (const [key, item] of Object.entries(value)) {
      out[key] =
        SENSITIVE_HEADERS.has(key.toLowerCase()) || SECRETISH_KEY_NAME.test(key)
          ? REDACTED
          : redactValue(item, seen);
    }
    return out;
  }

  /** Scrub then truncate; order matters. */
  function scrubAndTruncate(value, limit = 2000) {
    if (typeof value !== "string") return value;
    const scrubbed = redactString(value);
    return scrubbed.length > limit ? scrubbed.slice(0, limit) + "…(truncated)" : scrubbed;
  }

  /** Scrub a network entry object (request + response headers and body). */
  function redactNetworkEntry(entry) {
    if (!entry || typeof entry !== "object") return entry;
    const out = { ...entry };
    if (out.requestHeaders) out.requestHeaders = redactHeaders(out.requestHeaders);
    if (out.responseHeaders) out.responseHeaders = redactHeaders(out.responseHeaders);
    if (typeof out.requestBody === "string") out.requestBody = redactString(out.requestBody);
    if (typeof out.responseBody === "string") out.responseBody = redactString(out.responseBody);
    return out;
  }

  globalThis.PeriscopeSecurity = { redactString, redactHeaders, redactValue, scrubAndTruncate, redactNetworkEntry };
})();
