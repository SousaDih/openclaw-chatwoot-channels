import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { downloadAttachments, pruneAttachments } from "../src/attachments.js";
import { attachmentsDirWarning } from "../src/config.js";
import { mediaExtraContext } from "../src/dispatch.js";
import { makeConfig } from "./helpers.js";

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4]);
const OGG = Buffer.from("OggS\0fake-opus-audio");
const ids = { conversationId: 77, messageId: 4 };

function fakeFetch(body: Uint8Array<ArrayBuffer>, contentType: string, extra: Record<string, string> = {}) {
  return vi.fn(async (_url: string | URL | Request, _init?: RequestInit) => new Response(body, { headers: { "content-type": contentType, ...extra } }));
}

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "chatwoot-anexos-"));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const opts = (fetchFn: typeof fetch, over: Partial<{ allowedHosts: string[]; maxBytes: number }> = {}) => ({
  allowedHosts: ["chat.example.com"],
  maxBytes: 8_000_000,
  dir,
  fetchFn,
  ...over,
});

describe("downloadAttachments", () => {
  it("refuses a host outside the list without fetching or writing anything", async () => {
    const fetchFn = fakeFetch(PNG, "image/png");
    const r = await downloadAttachments([{ type: "image", url: "https://evil.example.net/a.png" }], opts(fetchFn), ids);
    expect(r).toEqual({ media: [], hints: ["[anexo recusado: image]"] });
    expect(fetchFn).not.toHaveBeenCalled();
    expect(readdirSync(dir)).toEqual([]);
  });

  it("refuses an image over the size limit", async () => {
    const fetchFn = fakeFetch(new Uint8Array(9_000_000), "image/png");
    const r = await downloadAttachments([{ type: "image", url: "https://chat.example.com/a.png" }], opts(fetchFn), ids);
    expect(r).toEqual({ media: [], hints: ["[anexo recusado: image]"] });
    expect(existsSync(join(dir, "77"))).toBe(false);
  });

  it("refuses early when Content-Length already says it is too big", async () => {
    const fetchFn = fakeFetch(PNG, "image/png", { "content-length": "9000000" });
    const r = await downloadAttachments([{ type: "image", url: "https://chat.example.com/a.png" }], opts(fetchFn), ids);
    expect(r.hints).toEqual(["[anexo recusado: image]"]);
    expect(existsSync(join(dir, "77"))).toBe(false);
  });

  it("saves a PNG under <dir>/<conversation>/<message>-<k>.png and points the agent at it", async () => {
    const fetchFn = fakeFetch(PNG, "image/png");
    const r = await downloadAttachments([{ type: "image", url: "https://chat.example.com/rails/a.png" }], opts(fetchFn), ids);
    const file = join(dir, "77", "4-1.png");
    expect(readFileSync(file)).toEqual(PNG);
    expect(r).toEqual({ media: [], hints: [`[anexo: foto 1 de 1 — arquivo ${file}]`] });
    expect(fetchFn).toHaveBeenCalledWith("https://chat.example.com/rails/a.png", expect.objectContaining({ redirect: "manual" }));
  });

  it("numbers several photos of one message", async () => {
    const fetchFn = fakeFetch(PNG, "image/jpeg");
    const r = await downloadAttachments(
      [
        { type: "image", url: "https://chat.example.com/1.jpg" },
        { type: "image", url: "https://chat.example.com/2.jpg" },
      ],
      opts(fetchFn),
      ids,
    );
    expect(r.hints).toEqual([
      `[anexo: foto 1 de 2 — arquivo ${join(dir, "77", "4-1.jpg")}]`,
      `[anexo: foto 2 de 2 — arquivo ${join(dir, "77", "4-2.jpg")}]`,
    ]);
  });

  it("hands a valid OGG voice note over as media, with no line in the text", async () => {
    const fetchFn = fakeFetch(OGG, "audio/ogg; codecs=opus");
    const r = await downloadAttachments([{ type: "audio", url: "https://chat.example.com/v.ogg" }], opts(fetchFn), ids);
    expect(r.hints).toEqual([]);
    expect(r.media).toEqual([{ path: join(dir, "77", "4-audio-1.ogg"), type: "audio/ogg" }]);
    expect(readFileSync(r.media[0]!.path)).toEqual(OGG);
  });

  it("refuses a file whose content type does not match its kind", async () => {
    const fetchFn = fakeFetch(Buffer.from("<html>login</html>"), "text/html");
    const r = await downloadAttachments([{ type: "image", url: "https://chat.example.com/a.png" }], opts(fetchFn), ids);
    expect(r).toEqual({ media: [], hints: ["[anexo recusado: image]"] });
  });

  it("follows a redirect only to an allowed host", async () => {
    const fetchFn = vi.fn(async (url: string | URL | Request, _init?: RequestInit) =>
      String(url).includes("/redirect")
        ? new Response(null, { status: 302, headers: { location: "/disk/a.png" } })
        : new Response(PNG, { headers: { "content-type": "image/png" } }),
    );
    const ok = await downloadAttachments([{ type: "image", url: "https://chat.example.com/redirect/a" }], opts(fetchFn), ids);
    expect(ok.hints[0]).toContain("foto 1 de 1");
    expect(fetchFn).toHaveBeenLastCalledWith("https://chat.example.com/disk/a.png", expect.anything());

    const away = vi.fn(async (_url: string | URL | Request, _init?: RequestInit) =>
      new Response(null, { status: 302, headers: { location: "https://bucket.example.org/a.png" } }),
    );
    const refused = await downloadAttachments([{ type: "image", url: "https://chat.example.com/redirect/b" }], opts(away), { conversationId: 77, messageId: 5 });
    expect(refused.hints).toEqual(["[anexo recusado: image]"]);
    expect(away).toHaveBeenCalledTimes(1);
  });

  it("refuses when the download fails", async () => {
    const fetchFn = vi.fn(async (_url: string | URL | Request, _init?: RequestInit) => new Response("nope", { status: 404 }));
    const r = await downloadAttachments([{ type: "audio", url: "https://chat.example.com/v.ogg" }], opts(fetchFn), ids);
    expect(r).toEqual({ media: [], hints: ["[anexo recusado: audio]"] });
  });

  it("keeps the original hint for kinds it does not download", async () => {
    const fetchFn = fakeFetch(PNG, "application/pdf");
    const r = await downloadAttachments([{ type: "file", url: "https://chat.example.com/a.pdf" }], opts(fetchFn), ids);
    expect(r).toEqual({ media: [], hints: ["[Attachment: file https://chat.example.com/a.pdf]"] });
    expect(fetchFn).not.toHaveBeenCalled();
  });
});

describe("pruneAttachments", () => {
  it("deletes only what is older than the limit", async () => {
    const day = 24 * 60 * 60 * 1000;
    const now = Date.now();
    mkdirSync(join(dir, "77"), { recursive: true });
    mkdirSync(join(dir, "78"), { recursive: true });
    const old = join(dir, "77", "1-1.png");
    const fresh = join(dir, "77", "2-1.png");
    const lonely = join(dir, "78", "3-1.png");
    for (const f of [old, fresh, lonely]) writeFileSync(f, PNG);
    const past = new Date(now - day - 60 * 60 * 1000);
    utimesSync(old, past, past);
    utimesSync(lonely, past, past);

    await pruneAttachments(dir, day, now);

    expect(existsSync(old)).toBe(false);
    expect(existsSync(fresh)).toBe(true);
    expect(existsSync(join(dir, "78"))).toBe(false); // an emptied conversation folder goes too
  });

  it("touches only the plugin's own files, never other names or symlinks", async () => {
    const day = 24 * 60 * 60 * 1000;
    const now = Date.now();
    const past = new Date(now - 2 * day);
    const outside = mkdtempSync(join(tmpdir(), "chatwoot-outside-"));
    try {
      const target = join(outside, "9-1.png");
      writeFileSync(target, PNG);
      utimesSync(target, past, past);
      mkdirSync(join(dir, "77"), { recursive: true });
      mkdirSync(join(dir, "telegram"), { recursive: true });
      const ours = join(dir, "77", "1-1.png");
      const ourAudio = join(dir, "77", "1-audio-1.ogg");
      const foreignName = join(dir, "77", "notes.txt");
      const foreignDir = join(dir, "telegram", "1-1.png");
      const topLevel = join(dir, "5-1.png");
      for (const f of [ours, ourAudio, foreignName, foreignDir, topLevel]) {
        writeFileSync(f, PNG);
        utimesSync(f, past, past);
      }
      const fileLink = join(dir, "77", "2-1.png");
      const dirLink = join(dir, "78");
      // Windows without symlink rights cannot make the file link; a junction always works.
      const tryLink = (from: string, to: string, type: "file" | "junction") => {
        try {
          symlinkSync(from, to, type);
          return true;
        } catch {
          return false;
        }
      };
      const fileLinked = tryLink(target, fileLink, "file");
      const dirLinked = tryLink(outside, dirLink, "junction");
      const outsideOld = join(outside, "1-1.png"); // reachable only through the folder link "78"
      writeFileSync(outsideOld, PNG);
      utimesSync(outsideOld, past, past);

      await pruneAttachments(dir, day, now);

      expect(existsSync(ours)).toBe(false);
      expect(existsSync(ourAudio)).toBe(false);
      expect(existsSync(foreignName)).toBe(true);
      expect(existsSync(foreignDir)).toBe(true);
      expect(existsSync(topLevel)).toBe(true);
      expect(existsSync(target)).toBe(true);
      expect(existsSync(outsideOld)).toBe(true);
      if (fileLinked) expect(lstatSync(fileLink).isSymbolicLink()).toBe(true);
      if (dirLinked) expect(lstatSync(dirLink).isSymbolicLink()).toBe(true);
      expect(fileLinked || dirLinked).toBe(true);
    } finally {
      rmSync(outside, { recursive: true, force: true });
    }
  });

  it("does nothing when the folder does not exist yet", async () => {
    await expect(pruneAttachments(join(dir, "missing"), 1000)).resolves.toBeUndefined();
  });
});

describe("media handed to OpenClaw", () => {
  const job = (media: Array<{ path: string; type: string }>) => ({
    accountId: 1,
    conversationId: 77,
    inboxId: 5,
    messageId: 4,
    contactId: 9,
    contactName: "Budi",
    text: "",
    timestampMs: 0,
    attachments: [],
    media,
  });

  it("goes as the context's ordered `media` facts", () => {
    const r = mediaExtraContext(job([{ path: "/anexos/77/4-audio-1.ogg", type: "audio/ogg" }]));
    expect(r.extraContext?.["media"]).toEqual([
      expect.objectContaining({ path: "/anexos/77/4-audio-1.ogg", contentType: "audio/ogg", kind: "audio", messageId: "4" }),
    ]);
    expect(Object.keys(r.extraContext ?? {})).toEqual(["media"]);
  });

  it("adds nothing when there is no media", () => {
    expect(mediaExtraContext(job([]))).toEqual({});
  });
});

describe("attachments config", () => {
  it("is off by default, allows the Chatwoot host and keeps files under <stateDir>/anexos", () => {
    const c = makeConfig({ stateDir: join(dir, "state") });
    expect(c.attachments).toEqual({
      enabled: false,
      allowedHosts: ["chat.example.com"],
      maxBytes: 8_000_000,
      dir: join(dir, "state", "anexos"),
    });
  });

  it("takes explicit values", () => {
    const c = makeConfig({ attachments: { enabled: true, allowedHosts: ["files.example.com"], maxBytes: 1000, dir: "/x/anexos" } });
    expect(c.attachments).toEqual({ enabled: true, allowedHosts: ["files.example.com"], maxBytes: 1000, dir: "/x/anexos" });
  });

  it("warns when the folder is outside an OpenClaw media root", () => {
    expect(attachmentsDirWarning(makeConfig({ attachments: { enabled: true, dir: "/data/.openclaw/chatwoot/anexos" } }))).toMatch(/media/);
    expect(attachmentsDirWarning(makeConfig({ attachments: { enabled: true, dir: "/data/.openclaw/media/chatwoot" } }))).toBeUndefined();
    expect(attachmentsDirWarning(makeConfig({ attachments: { enabled: true, dir: "C:\\oc\\media\\chatwoot" } }))).toBeUndefined();
    expect(attachmentsDirWarning(makeConfig({ attachments: { dir: "/x/anexos" } }))).toBeUndefined(); // off
  });

  it("needs a folder when it is on", () => {
    expect(() => makeConfig({ attachments: { enabled: true } })).toThrow(/attachments\.dir/);
  });
});
