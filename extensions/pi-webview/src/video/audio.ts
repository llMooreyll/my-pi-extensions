import { open, stat } from "node:fs/promises";
import { extname } from "node:path";

const AUDIO_MIME: Record<string, string> = {
  ".m4a": "audio/mp4",
  ".mp4": "audio/mp4",
  ".mp3": "audio/mpeg",
  ".aac": "audio/aac",
  ".ogg": "audio/ogg",
  ".opus": "audio/ogg",
  ".wav": "audio/wav",
  ".flac": "audio/flac",
};

export const AUDIO_EXT_LIST = Object.keys(AUDIO_MIME).join(", ");
const DEFAULT_AUDIO_CHUNK_BYTES = 1024 * 1024; // 1 MiB per Range response
const MAX_FULL_RESPONSE_BYTES = 32 * 1024 * 1024;

export function audioMimeFor(path: string): string | undefined {
  return AUDIO_MIME[extname(path).toLowerCase()];
}

export function isAudioFile(path: string): boolean {
  return audioMimeFor(path) !== undefined;
}

type ByteRange =
  | { kind: "ok"; start: number; end: number }
  | { kind: "unsatisfiable" };

/** Parse a single HTTP `Range: bytes=...` header, clamping the returned slice to `maxChunkBytes`. */
export function parseByteRange(
  header: string | undefined,
  size: number,
  maxChunkBytes = DEFAULT_AUDIO_CHUNK_BYTES,
): ByteRange | null {
  if (!header) return null;
  const trimmed = header.trim();
  const m = /^bytes=(\d*)-(\d*)$/i.exec(trimmed);
  if (!m) return null;
  const [, rawStart = "", rawEnd = ""] = m;
  if (!rawStart && !rawEnd) return { kind: "unsatisfiable" };
  if (!Number.isFinite(size) || size <= 0) return { kind: "unsatisfiable" };

  let start: number;
  let requestedEnd: number;
  if (!rawStart) {
    const suffix = Number(rawEnd);
    if (!Number.isInteger(suffix) || suffix <= 0) return { kind: "unsatisfiable" };
    start = Math.max(0, size - suffix);
    requestedEnd = size - 1;
  } else {
    start = Number(rawStart);
    if (!Number.isInteger(start) || start < 0 || start >= size) return { kind: "unsatisfiable" };
    if (!rawEnd) {
      requestedEnd = size - 1;
    } else {
      requestedEnd = Number(rawEnd);
      if (!Number.isInteger(requestedEnd) || requestedEnd < start) return { kind: "unsatisfiable" };
      requestedEnd = Math.min(requestedEnd, size - 1);
    }
  }

  const end = Math.min(requestedEnd, start + Math.max(1, maxChunkBytes) - 1);
  return { kind: "ok", start, end };
}

async function readAudioSlice(path: string, start: number, end: number): Promise<Buffer> {
  const len = Math.max(0, end - start + 1);
  if (len === 0) return Buffer.alloc(0);
  const fh = await open(path, "r");
  try {
    const buf = Buffer.allocUnsafe(len);
    let offset = 0;
    while (offset < len) {
      const { bytesRead } = await fh.read(buf, offset, len - offset, start + offset);
      if (bytesRead === 0) return buf.subarray(0, offset);
      offset += bytesRead;
    }
    return buf;
  } finally {
    await fh.close();
  }
}

interface CdpAudioResponse {
  responseCode: number;
  responseHeaders: Array<{ name: string; value: string }>;
  body?: string;
}

function getHeader(headers: Record<string, unknown> | undefined, name: string): string | undefined {
  if (!headers) return undefined;
  const target = name.toLowerCase();
  for (const [k, v] of Object.entries(headers)) {
    if (k.toLowerCase() === target && typeof v === "string") return v;
  }
  return undefined;
}

/** Build a CDP `Fetch.fulfillRequest` payload for a local audio file request (with Range support). */
export async function buildAudioHttpResponse(
  path: string,
  mime: string,
  method: string,
  headers?: Record<string, unknown>,
  maxChunkBytes = DEFAULT_AUDIO_CHUNK_BYTES,
): Promise<CdpAudioResponse> {
  let size: number;
  try {
    const st = await stat(path);
    if (!st.isFile()) {
      return {
        responseCode: 404,
        responseHeaders: [{ name: "Cache-Control", value: "no-store" }],
      };
    }
    size = st.size;
  } catch {
    return {
      responseCode: 404,
      responseHeaders: [{ name: "Cache-Control", value: "no-store" }],
    };
  }

  const baseHeaders = [
    { name: "Content-Type", value: mime },
    { name: "Accept-Ranges", value: "bytes" },
    { name: "Cache-Control", value: "no-store" },
  ];

  if (method.toUpperCase() === "HEAD") {
    return {
      responseCode: 200,
      responseHeaders: [...baseHeaders, { name: "Content-Length", value: String(size) }],
    };
  }

  const rangeHeader = getHeader(headers, "range");
  const parsed = parseByteRange(rangeHeader, size, maxChunkBytes);
  if (parsed?.kind === "unsatisfiable") {
    return {
      responseCode: 416,
      responseHeaders: [
        { name: "Content-Range", value: `bytes */${size}` },
        { name: "Accept-Ranges", value: "bytes" },
        { name: "Cache-Control", value: "no-store" },
      ],
    };
  }

  if (parsed?.kind === "ok") {
    const buf = await readAudioSlice(path, parsed.start, parsed.end);
    const actualEnd = parsed.start + buf.length - 1;
    return {
      responseCode: 206,
      responseHeaders: [
        ...baseHeaders,
        { name: "Content-Range", value: `bytes ${parsed.start}-${actualEnd}/${size}` },
        { name: "Content-Length", value: String(buf.length) },
      ],
      body: buf.toString("base64"),
    };
  }

  if (size > MAX_FULL_RESPONSE_BYTES) {
    const end = Math.min(size - 1, maxChunkBytes - 1);
    const buf = await readAudioSlice(path, 0, end);
    return {
      responseCode: 206,
      responseHeaders: [
        ...baseHeaders,
        { name: "Content-Range", value: `bytes 0-${buf.length - 1}/${size}` },
        { name: "Content-Length", value: String(buf.length) },
      ],
      body: buf.toString("base64"),
    };
  }

  const buf = await readAudioSlice(path, 0, size - 1);
  return {
    responseCode: 200,
    responseHeaders: [...baseHeaders, { name: "Content-Length", value: String(buf.length) }],
    body: buf.toString("base64"),
  };
}
