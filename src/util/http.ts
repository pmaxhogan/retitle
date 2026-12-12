const JSON_HEADERS = { "content-type": "application/json; charset=utf-8" };

export function json(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...JSON_HEADERS, "cache-control": "no-store", ...headers },
  });
}

export function errorJson(
  status: number,
  error: string,
  headers: Record<string, string> = {},
): Response {
  return json({ error }, status, headers);
}

/** Reads a request body as text. "too_large" when it is over `limit` bytes. */
export async function readBounded(
  request: Request,
  limit: number,
): Promise<{ text: string } | "too_large"> {
  const declared = Number(request.headers.get("content-length") ?? "0");
  if (declared > limit) return "too_large";
  if (request.body === null) return { text: "" };
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > limit) {
      await reader.cancel();
      return "too_large";
    }
    chunks.push(value);
  }
  const all = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    all.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return { text: new TextDecoder().decode(all) };
}

/** Reads a request body as text, refusing anything over `limit` bytes. */
export async function readLimited(request: Request, limit: number): Promise<string | null> {
  const body = await readBounded(request, limit);
  return body === "too_large" ? null : body.text;
}

/** Parses a JSON object body; null when it is too large, not JSON, or not an object. */
export async function readJsonObject(
  request: Request,
  limit: number,
): Promise<Record<string, unknown> | null> {
  const text = await readLimited(request, limit);
  if (text === null) return null;
  try {
    const value: unknown = JSON.parse(text);
    return value !== null && typeof value === "object" && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

export function bearerToken(request: Request): string | null {
  const header = request.headers.get("authorization");
  if (header === null) return null;
  const match = /^Bearer\s+(\S+)\s*$/i.exec(header);
  return match?.[1] ?? null;
}

export function parseIntVar(value: string | undefined, fallback: number): number {
  if (value === undefined) return fallback;
  const n = Number.parseInt(value, 10);
  return Number.isFinite(n) && n >= 0 ? n : fallback;
}

/** A positive decimal such as "3" or "2.5"; a missing, unparsable or non-positive value is the fallback. */
export function parsePositiveDecimalVar(value: string | undefined, fallback: number): number {
  if (value === undefined || !/^\s*\d+(\.\d+)?\s*$/.test(value)) return fallback;
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
