const TRUNCATION_MARKER = "\n…[truncated]";

const encoder = new TextEncoder();
const decoder = new TextDecoder();

export function truncateUtf8(text: string, maxBytes: number): { text: string; truncated: boolean } {
  const bytes = encoder.encode(text);
  if (bytes.byteLength <= maxBytes) return { text, truncated: false };

  const markerBytes = encoder.encode(TRUNCATION_MARKER);
  if (maxBytes <= markerBytes.byteLength) {
    return { text: decoder.decode(bytes.slice(0, maxBytes)), truncated: true };
  }
  return {
    text: decoder.decode(bytes.slice(0, maxBytes - markerBytes.byteLength)) + TRUNCATION_MARKER,
    truncated: true,
  };
}

export function redactText(text: string, secrets: Iterable<string>): string {
  let redacted = text;
  for (const secret of secrets) {
    if (secret.length >= 4) redacted = redacted.split(secret).join("[REDACTED]");
  }
  return redacted;
}
