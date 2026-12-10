import { join } from "node:path";
import type {
  ChatwootChannelConfig,
  ChatwootStatus,
  ResolvedChatwootConfig,
} from "./types.js";

export const DEFAULT_WEBHOOK_PATH = "/chatwoot/webhook";
export const DEFAULT_REPLY_TIMEOUT_MS = 120_000;
export const DEFAULT_MESSAGE_DEBOUNCE_MS = 3000;
const MAX_MESSAGE_DEBOUNCE_MS = 30_000;
export const DEFAULT_REPLAY_WINDOW_SECONDS = 300;
export const DEFAULT_HANDOFF_MARKER = "[[HANDOFF]]";
export const DEFAULT_ATTACHMENTS_MAX_BYTES = 8_000_000;

const STATUSES: readonly ChatwootStatus[] = ["pending", "open", "resolved", "snoozed"];

const DEFAULT_HANDOFF_KEYWORDS = [
  "bicara dengan manusia",
  "bicara dengan petugas",
  "hubungkan ke cs",
  "hubungkan ke agen",
  "minta cs",
  "talk to a human",
  "talk to human",
  "speak to a human",
  "speak to an agent",
  "human agent",
];

const DEFAULT_HANDOFF_MESSAGE =
  "Baik, kami hubungkan Anda dengan tim kami. Mohon tunggu sebentar ya.";
const DEFAULT_HANDOFF_NOTE =
  "Bot menyerahkan percakapan ini ke agen manusia. Alasan: {reason}.";
const DEFAULT_HANDOFF_LABEL = "bot-handoff";

export class ChatwootConfigError extends Error {
  constructor(message: string) {
    super(`chatwoot: ${message}`);
    this.name = "ChatwootConfigError";
  }
}

function toPositiveInt(value: unknown, field: string): number {
  const n = typeof value === "string" && value.trim() !== "" ? Number(value) : value;
  if (typeof n !== "number" || !Number.isInteger(n) || n <= 0) {
    throw new ChatwootConfigError(`${field} must be a positive integer`);
  }
  return n;
}

/**
 * `allowedInboxIds` as written in `openclaw.json`: an array (`[3, 5]`) or a comma-separated
 * string (`"3,5"`). The string form exists so the list can come from the environment through
 * OpenClaw's own substitution, `allowedInboxIds: "${CHATWOOT_ALLOWED_INBOX_IDS}"`.
 *
 * OpenClaw leaves a reference to a missing or empty variable in place as literal text. For an
 * allowlist that must stop the plugin: treating it as "no list" would silently answer every inbox.
 */
export function parseInboxIds(value: unknown): number[] {
  if (value === undefined || value === null) return [];
  if (Array.isArray(value)) return value.map((v) => toPositiveInt(v, "allowedInboxIds[]"));
  if (typeof value !== "string") {
    throw new ChatwootConfigError("allowedInboxIds must be a list of inbox ids or a comma-separated string");
  }
  if (/\$\{[^}]*\}/.test(value)) {
    throw new ChatwootConfigError(
      "allowedInboxIds still contains an environment reference (" +
        value.trim() +
        "). The variable is missing or empty in the gateway's environment; set it, or use a fallback like ${NAME:-3}",
    );
  }
  return value
    .split(",")
    .map((part) => part.trim())
    .filter((part) => part !== "")
    .map((part) => toPositiveInt(part, "allowedInboxIds"));
}

function readSection(cfg: unknown): ChatwootChannelConfig | undefined {
  const channels = (cfg as { channels?: Record<string, unknown> } | undefined)?.channels;
  const section = channels?.["chatwoot"];
  return section && typeof section === "object" ? (section as ChatwootChannelConfig) : undefined;
}

const ISOLATING_DM_SCOPES = ["per-peer", "per-channel-peer", "per-account-channel-peer"];

/**
 * OpenClaw's default `session.dmScope: "main"` puts every direct message in one rolling
 * session. For customer support that would let one customer's context surface in another's
 * conversation, so the plugin requires a scope that separates peers.
 */
export function checkSessionIsolation(cfg: unknown): { isolated: boolean; dmScope: string } {
  const scope = (cfg as { session?: { dmScope?: string } } | undefined)?.session?.dmScope ?? "main";
  return { isolated: ISOLATING_DM_SCOPES.includes(scope), dmScope: scope };
}

/** True for hosts that are this machine: traffic to them never leaves it. */
export function isLoopbackHost(hostname: string): boolean {
  const h = hostname.toLowerCase().replace(/^\[|\]$/g, "");
  return h === "localhost" || h.endsWith(".localhost") || h === "::1" || /^127(?:\.\d{1,3}){3}$/.test(h);
}

/** Cheap check used by setup and status surfaces. Never throws, never exposes secrets. */
export function inspectChatwootConfig(cfg: unknown): {
  configured: boolean;
  tokenStatus: "available" | "missing";
} {
  const s = readSection(cfg);
  const hasToken = Boolean(s?.apiToken && s.apiToken.trim() !== "");
  const configured = Boolean(s?.baseUrl && s.accountId !== undefined && hasToken);
  return { configured, tokenStatus: hasToken ? "available" : "missing" };
}

/** Validate the `channels.chatwoot` section and apply defaults. Throws on bad config. */
export function resolveChatwootConfig(cfg: unknown): ResolvedChatwootConfig {
  const s = readSection(cfg);
  if (!s) throw new ChatwootConfigError("channels.chatwoot is missing");

  if (!s.baseUrl) throw new ChatwootConfigError("baseUrl is required");
  let baseUrl: URL;
  try {
    baseUrl = new URL(s.baseUrl);
  } catch {
    throw new ChatwootConfigError("baseUrl is not a valid URL");
  }
  if (baseUrl.protocol !== "https:" && baseUrl.protocol !== "http:") {
    throw new ChatwootConfigError("baseUrl must be http(s)");
  }
  if (baseUrl.username !== "" || baseUrl.password !== "") {
    throw new ChatwootConfigError("baseUrl must not contain credentials; use apiToken");
  }
  // The API token travels in a header on every request, so plain http is only accepted for this
  // machine, or when the operator has said the network between the two is trusted.
  const insecureHttp = baseUrl.protocol === "http:" && !isLoopbackHost(baseUrl.hostname);
  if (insecureHttp && s.allowInsecureHttp !== true) {
    throw new ChatwootConfigError(
      `baseUrl uses plain http to ${baseUrl.hostname}, which would send the API token unencrypted. ` +
        "Use https, or set allowInsecureHttp: true if this is a private network you trust (for example a Docker or VPC network).",
    );
  }

  if (!s.apiToken || s.apiToken.trim() === "") {
    throw new ChatwootConfigError("apiToken is required");
  }
  if (s.accountId === undefined) throw new ChatwootConfigError("accountId is required");

  const allowUnsigned = s.allowUnsignedWebhooks === true;
  if (!s.webhookSecret && !allowUnsigned) {
    throw new ChatwootConfigError(
      "webhookSecret is required (or set allowUnsignedWebhooks: true for local development only)",
    );
  }

  const respondStatuses = (s.respondStatuses ?? ["pending"]) as ChatwootStatus[];
  for (const st of respondStatuses) {
    if (!STATUSES.includes(st)) throw new ChatwootConfigError(`unknown status "${String(st)}"`);
  }

  const debounce = s.messageDebounceMs ?? DEFAULT_MESSAGE_DEBOUNCE_MS;
  if (!Number.isInteger(debounce) || debounce < 0 || debounce > MAX_MESSAGE_DEBOUNCE_MS) {
    throw new ChatwootConfigError(`messageDebounceMs must be a whole number from 0 to ${MAX_MESSAGE_DEBOUNCE_MS}`);
  }

  const attachments = resolveAttachments(s, baseUrl);

  const marker = s.handoff?.marker ?? DEFAULT_HANDOFF_MARKER;
  if (marker.trim() === "") throw new ChatwootConfigError("handoff.marker must not be empty");

  return {
    baseUrl: baseUrl.toString().replace(/\/+$/, ""),
    accountId: toPositiveInt(s.accountId, "accountId"),
    apiToken: s.apiToken.trim(),
    webhookSecret: s.webhookSecret?.trim() || undefined,
    allowUnsignedWebhooks: allowUnsigned,
    insecureHttp,
    webhookPath: s.webhookPath ?? DEFAULT_WEBHOOK_PATH,
    allowedInboxIds: parseInboxIds(s.allowedInboxIds),
    respondStatuses,
    replyTimeoutMs: s.replyTimeoutMs ?? DEFAULT_REPLY_TIMEOUT_MS,
    messageDebounceMs: debounce,
    replayWindowSeconds: s.replayWindowSeconds ?? DEFAULT_REPLAY_WINDOW_SECONDS,
    stateDir: s.stateDir,
    allowSharedSession: s.allowSharedSession === true,
    includeHumanReplies: s.includeHumanReplies !== false,
    attachments,
    handoff: {
      keywords: (s.handoff?.keywords ?? DEFAULT_HANDOFF_KEYWORDS).map((k) => k.toLowerCase()),
      marker,
      message: s.handoff?.message ?? DEFAULT_HANDOFF_MESSAGE,
      note: s.handoff?.note ?? DEFAULT_HANDOFF_NOTE,
      label: s.handoff?.label ?? DEFAULT_HANDOFF_LABEL,
    },
  };
}

/**
 * Platinum fork: OpenClaw only reads (and so transcribes) local media under its own media roots,
 * such as `<OpenClaw state>/media`. Returns a warning when attachments are on and `dir` has no
 * `media` folder segment, otherwise undefined.
 */
export function attachmentsDirWarning(cfg: ResolvedChatwootConfig): string | undefined {
  const { enabled, dir } = cfg.attachments;
  if (!enabled || /[\\/]media[\\/]/.test(`${dir}/`)) return undefined;
  return (
    `chatwoot: attachments.dir (${dir}) is not under a media folder. OpenClaw only transcribes files under its ` +
    `media roots (e.g. <OpenClaw state>/media); set attachments.dir to something like <OpenClaw state>/media/chatwoot.`
  );
}

/** Platinum fork: `attachments` with defaults (off, host of `baseUrl`, 8 MB, `<stateDir>/anexos`). */
function resolveAttachments(s: ChatwootChannelConfig, baseUrl: URL): ResolvedChatwootConfig["attachments"] {
  const a = s.attachments ?? {};
  const enabled = a.enabled === true;
  const allowedHosts = a.allowedHosts ?? [baseUrl.host];
  if (!Array.isArray(allowedHosts) || allowedHosts.some((h) => typeof h !== "string" || h.trim() === "")) {
    throw new ChatwootConfigError("attachments.allowedHosts must be a list of host names");
  }
  const maxBytes = a.maxBytes ?? DEFAULT_ATTACHMENTS_MAX_BYTES;
  if (!Number.isInteger(maxBytes) || maxBytes <= 0) {
    throw new ChatwootConfigError("attachments.maxBytes must be a positive integer");
  }
  const dir = a.dir?.trim() || (s.stateDir ? join(s.stateDir, "anexos") : "");
  if (enabled && dir === "") {
    throw new ChatwootConfigError("attachments.dir is required when attachments are enabled and stateDir is not set");
  }
  return { enabled, allowedHosts: allowedHosts.map((h) => h.trim().toLowerCase()), maxBytes, dir };
}
