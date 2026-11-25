/**
 * Remembers, per agent session, that the host tried to send an error to the customer and
 * we cancelled it. The agent turn finishes normally from the host's point of view (the error
 * was just another reply), so this is how the dispatcher learns the turn actually failed.
 */
export function createFailureTracker() {
  const failures = new Map<string, string>();
  const UNKNOWN = "";

  return {
    /**
     * The first failure of a turn wins. After an error the host often adds a generic follow-up
     * ("OpenClaw couldn't produce or deliver a reply"); the first message is the useful one.
     */
    record(sessionKey: string | undefined, text: string | undefined): void {
      const key = sessionKey ?? UNKNOWN;
      if (!failures.has(key)) failures.set(key, text?.trim() || "agent reported an error");
    },
    /** Returns and clears the failure for this session (or one recorded without a session key). */
    take(sessionKey: string): string | undefined {
      const text = failures.get(sessionKey) ?? failures.get(UNKNOWN);
      failures.delete(sessionKey);
      failures.delete(UNKNOWN);
      return text;
    },
  };
}

export type FailureTracker = ReturnType<typeof createFailureTracker>;

/**
 * Sentences the OpenClaw runtime sends as an ordinary reply, with no flag, when a turn produced
 * no answer. They are plumbing, never something to show a customer. These come from the
 * runtime itself (OpenClaw 2026.11.3, `SETTLED_TOOL_FINALIZATION_FALLBACK_TEXT` and
 * `GATEWAY_ASSISTANT_ERROR_FALLBACK_TEXT`); the lower-case fragments below are matched anywhere
 * in the text. If a later version words them differently the empty-turn rule in the handler
 * (a turn that sent nothing is handed to a human) still catches the result.
 */
const HOST_NOTICE_FRAGMENTS = [
  "no final summary was produced",
  "i did not repeat any completed actions",
  "the agent run failed before producing a reply",
];

/**
 * OpenClaw renders some failures as "⚠️ <explanation>" without any flag we can see, and some as
 * a plain sentence (see above). An agent answer that starts with ⚠️ or contains one of those
 * sentences is treated as a failed turn: that errs towards a human taking over, which is the safe side.
 */
export function looksLikeHostNotice(text: string | undefined): boolean {
  if (typeof text !== "string") return false;
  if (/^\s*⚠️/u.test(text)) return true;
  const lower = text.toLowerCase();
  return HOST_NOTICE_FRAGMENTS.some((f) => lower.includes(f));
}

/**
 * Status lines the runtime sends next to a normal answer when it switches models (OpenClaw
 * 2026.11.8, `buildFallbackNotice` and friends). The payload is flagged `isFallbackNotice`; the
 * text rule is for paths where the flag was stripped. Only a lone line starting with the arrow
 * counts, so an answer that merely mentions a fallback is still sent.
 */
const STATUS_LINE = /^\s*↪\uFE0F?\s*(model fallback|retried on)\b[^\n]*$/iu;

export function looksLikeStatusNotice(text: string | undefined): boolean {
  return typeof text === "string" && STATUS_LINE.test(text.trim());
}

export interface ReplyPayloadFlags {
  text?: string;
  isError?: boolean;
  isReasoning?: boolean;
  isCommentary?: boolean;
  isCompactionNotice?: boolean;
  isFallbackNotice?: boolean;
  isStatusNotice?: boolean;
}

export type ReplyVerdict = "send" | "drop" | "fail";

/** What to do with a reply on its way to a customer. */
export function judgeReply(payload: ReplyPayloadFlags): ReplyVerdict {
  // Reasoning, tool commentary and runtime status notices are internal. Drop them silently: a
  // model fallback is not a failure, the real answer arrives separately.
  if (payload.isReasoning || payload.isCommentary || payload.isCompactionNotice) return "drop";
  if (payload.isFallbackNotice || payload.isStatusNotice || looksLikeStatusNotice(payload.text)) return "drop";
  // Errors must never reach a customer. They become a handoff instead.
  if (payload.isError || looksLikeHostNotice(payload.text)) return "fail";
  return "send";
}

/**
 * Failures that mean the turn never really started, so running it again is safe and cannot
 * repeat tool actions or answer twice: the agent's session changed while the turn was starting
 * (OpenClaw's own message ends with "Retry."), or the gateway was restarting.
 */
export function isTransientDispatchError(e: unknown): boolean {
  const text = `${e instanceof Error ? `${e.name} ${e.message}` : String(e)}`.toLowerCase();
  return (
    text.includes("dispatchsessionrefreshrequired") ||
    text.includes("changed while starting work") ||
    text.includes("gatewaydraining") ||
    text.includes("gateway is temporarily unavailable")
  );
}
