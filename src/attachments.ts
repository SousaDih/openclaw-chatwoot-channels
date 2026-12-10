import { lstat, mkdir, readdir, rmdir, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { InboundAttachment, InboundMedia } from "./types.js";

/**
 * Platinum fork: download a customer's image and audio attachments before the agent turn.
 *
 * - Only `image` and `audio` are downloaded; other kinds keep the original URL hint.
 * - A file is fetched only from `allowedHosts`, redirects included (each hop is checked, at most
 *   three), and refused above `maxBytes` or when its content type is not of the expected kind.
 *   No token is sent: Chatwoot's attachment URLs are signed.
 * - Photos are saved as `<dir>/<conversationId>/<messageId>-<k>.<ext>` and named in the text,
 *   so the agent can hand the path to a tool. Voice notes are saved as
 *   `<messageId>-audio-<k>.<ext>` and returned as media only (OpenClaw transcribes them).
 * - Sets `path` on each attachment of `list` that was saved.
 */
export interface DownloadOptions {
  allowedHosts: string[];
  maxBytes: number;
  dir: string;
  fetchFn?: typeof fetch;
  /** Per-file time limit. Default 30 s. */
  timeoutMs?: number;
}

export interface DownloadResult {
  media: InboundMedia[];
  /** Lines for the agent's text, in attachment order. */
  hints: string[];
}

const MAX_REDIRECTS = 3;
const DEFAULT_TIMEOUT_MS = 30_000;

const EXTENSIONS: Record<string, string> = {
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/jpg": "jpg",
  "image/webp": "webp",
  "image/gif": "gif",
  "image/heic": "heic",
  "image/heif": "heif",
  "audio/ogg": "ogg",
  "audio/opus": "opus",
  "audio/mpeg": "mp3",
  "audio/mp3": "mp3",
  "audio/mp4": "m4a",
  "audio/x-m4a": "m4a",
  "audio/aac": "aac",
  "audio/wav": "wav",
  "audio/x-wav": "wav",
  "audio/wave": "wav",
  "audio/webm": "webm",
  "audio/amr": "amr",
};

/** The line the original plugin puts in the text for an attachment it does not download. */
export function attachmentHint(a: InboundAttachment): string {
  return `[Attachment: ${a.type} ${a.url}]`;
}

/** `image` / `audio` for the kinds this module downloads, otherwise undefined. */
function kindOf(type: string): "image" | "audio" | undefined {
  const t = type.toLowerCase();
  if (t === "image" || t.startsWith("image/")) return "image";
  if (t === "audio" || t.startsWith("audio/")) return "audio";
  return undefined;
}

function isAllowed(url: URL, allowedHosts: string[]): boolean {
  if (url.protocol !== "https:" && url.protocol !== "http:") return false;
  if (url.username !== "" || url.password !== "") return false;
  const host = url.host.toLowerCase();
  const hostname = url.hostname.toLowerCase();
  return allowedHosts.some((h) => {
    const want = h.trim().toLowerCase();
    return want !== "" && (want === host || want === hostname);
  });
}

function extensionFor(mime: string): string {
  const known = EXTENSIONS[mime];
  if (known) return known;
  const sub = (mime.split("/")[1] ?? "").replace(/^x-/, "").replace(/[^a-z0-9]/g, "");
  return sub !== "" && sub.length <= 8 ? sub : "bin";
}

/** Reads the body up to `maxBytes`; undefined when it is larger. */
async function readCapped(res: Response, maxBytes: number): Promise<Buffer | undefined> {
  const declared = Number(res.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > maxBytes) {
    await res.body?.cancel().catch(() => undefined);
    return undefined;
  }
  if (!res.body) return Buffer.alloc(0);
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel().catch(() => undefined);
      return undefined;
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks);
}

/** Fetches one file, following redirects by hand so every hop stays on an allowed host. */
async function fetchAllowed(
  start: string,
  kind: "image" | "audio",
  opts: DownloadOptions,
): Promise<{ bytes: Buffer; mime: string } | undefined> {
  const fetchFn = opts.fetchFn ?? fetch;
  let url: URL;
  try {
    url = new URL(start);
  } catch {
    return undefined;
  }
  const signal = AbortSignal.timeout(opts.timeoutMs ?? DEFAULT_TIMEOUT_MS);
  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    if (!isAllowed(url, opts.allowedHosts)) return undefined;
    const res = await fetchFn(url.toString(), { redirect: "manual", signal });
    if (res.status >= 300 && res.status < 400) {
      const location = res.headers.get("location");
      await res.body?.cancel().catch(() => undefined);
      if (!location) return undefined;
      url = new URL(location, url);
      continue;
    }
    if (!res.ok) {
      await res.body?.cancel().catch(() => undefined);
      return undefined;
    }
    const mime = (res.headers.get("content-type") ?? "").split(";")[0]!.trim().toLowerCase();
    if (!mime.startsWith(`${kind}/`)) {
      await res.body?.cancel().catch(() => undefined);
      return undefined;
    }
    const bytes = await readCapped(res, opts.maxBytes);
    return bytes && bytes.length > 0 ? { bytes, mime } : undefined;
  }
  return undefined;
}

export async function downloadAttachments(
  list: InboundAttachment[],
  opts: DownloadOptions,
  ids: { conversationId: number; messageId: number },
): Promise<DownloadResult> {
  const media: InboundMedia[] = [];
  const hints: string[] = [];
  const folder = join(opts.dir, String(ids.conversationId));
  const photos = list.filter((a) => kindOf(a.type) === "image").length;
  let photo = 0;
  let audio = 0;

  for (const a of list) {
    const kind = kindOf(a.type);
    if (!kind) {
      hints.push(attachmentHint(a));
      continue;
    }
    const k = kind === "image" ? ++photo : ++audio;
    let got: { bytes: Buffer; mime: string } | undefined;
    try {
      got = await fetchAllowed(a.url, kind, opts);
    } catch {
      got = undefined; // network error, timeout: same as refused
    }
    if (!got) {
      hints.push(`[anexo recusado: ${a.type}]`);
      continue;
    }
    const name = kind === "image" ? `${ids.messageId}-${k}` : `${ids.messageId}-audio-${k}`;
    const path = join(folder, `${name}.${extensionFor(got.mime)}`);
    await mkdir(folder, { recursive: true });
    await writeFile(path, got.bytes);
    a.path = path;
    if (kind === "image") hints.push(`[anexo: foto ${k} de ${photos} — arquivo ${path}]`);
    else media.push({ path, type: got.mime });
  }
  return { media, hints };
}

/** Folder names this module creates (`<conversationId>`) and file names it writes. */
const CONVERSATION_DIR = /^\d+$/;
const SAVED_FILE = /^\d+-(audio-)?\d+\.[a-z0-9]+$/;

/**
 * Deletes files older than `olderThanMs` under `<dir>/<conversationId>/`, and folders left empty.
 * Only what this module writes is touched (numeric folders, `<messageId>-[audio-]<k>.<ext>`
 * files), and symlinks are skipped, so `dir` can sit inside a media folder other channels share.
 */
export async function pruneAttachments(dir: string, olderThanMs: number, now: number = Date.now()): Promise<void> {
  let conversations: string[];
  try {
    conversations = await readdir(dir);
  } catch {
    return; // nothing saved yet
  }
  const cutoff = now - olderThanMs;
  for (const c of conversations) {
    if (!CONVERSATION_DIR.test(c)) continue;
    const folder = join(dir, c);
    let files: string[];
    try {
      if (!(await lstat(folder)).isDirectory()) continue; // a symlink is not a directory to lstat
      files = await readdir(folder);
    } catch {
      continue;
    }
    let left = files.length;
    for (const f of files) {
      if (!SAVED_FILE.test(f)) continue;
      const file = join(folder, f);
      try {
        const s = await lstat(file);
        if (s.isFile() && s.mtimeMs < cutoff) {
          await unlink(file);
          left--;
        }
      } catch {
        // removed meanwhile or unreadable: leave it
      }
    }
    if (left === 0) await rmdir(folder).catch(() => undefined);
  }
}
