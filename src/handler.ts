import { attachmentHint, downloadAttachments, pruneAttachments } from "./attachments.js";
import { chunkText, type ChatwootClient } from "./chatwoot-client.js";
import type { DedupeStore } from "./dedupe.js";
import { formatWithHumanContext, type HumanContextStore } from "./human-context.js";
import { isTransientDispatchError } from "./failures.js";
import { splitInternal, type InternalState } from "./internal.js";
import type { OwnMessageTracker } from "./own-messages.js";
import type { ActiveTurns } from "./active-turns.js";
import { mergeJobs, type MessageBatcher } from "./batch.js";
import { QueueExpiredError, type KeyedQueue } from "./queue.js";
import type { InboundJob, Logger, ReplyPayload, ResolvedChatwootConfig } from "./types.js";
import { classifyWebhook, parseBody, verifySignature } from "./webhook.js";

/** Runs one agent turn for a job and streams replies to `deliver`. Provided by the OpenClaw adapter. */
export type RunAgent = (job: InboundJob, deliver: (payload: ReplyPayload) => Promise<void>) => Promise<void>;

/** Pauses before each retry of a turn that failed before it started. */
const RETRY_DELAYS_MS = [1000, 3000];

/** Starts every private note made from an [[INTERNAL]] block. */
const INTERNAL_NOTE_PREFIX = "Catatan dari bot:\n";

/** Platinum fork: downloaded attachments are kept this long. */
const ATTACHMENT_RETENTION_MS = 24 * 60 * 60 * 1000;

/** Platinum fork: text of a turn that is only a voice note. */
const AUDIO_PLACEHOLDER = "[áudio]";
const AUDIO_UNTRANSCRIBED = "[áudio sem transcrição]";
const TRANSCRIPT_MAX_CHARS = 2000;

export interface HandlerDeps {
  config: ResolvedChatwootConfig;
  client: ChatwootClient;
  dedupe: DedupeStore;
  queue: KeyedQueue;
  /** Groups messages that arrive close together into one agent turn. */
  batcher: MessageBatcher;
  /** Agent turns that are really running, including ones that timed out and cannot be cancelled. */
  active: ActiveTurns;
  /** What human agents said while the bot was not in charge. */
  humanContext: HumanContextStore;
  /** Messages this plugin sent itself, so they are never mistaken for a human agent's. */
  ownMessages: OwnMessageTracker;
  runAgent: RunAgent;
  log: Logger;
  /** Used to download attachments (Platinum fork); tests replace it. */
  fetchFn?: typeof fetch;
  /**
   * Platinum fork: turns a downloaded voice note into text. When set, voice notes go into the
   * turn's text as `[áudio] …` instead of as media; when absent, they go as media as before.
   */
  transcribe?: (path: string, mime: string) => Promise<string | undefined>;
  now?: () => number;
  /** Pause used between retries; tests replace it. */
  sleep?: (ms: number) => Promise<void>;
  /**
   * Starts post-acknowledgement work. In the gateway this must be `runDetachedWebhookWork`,
   * otherwise work started after the HTTP response is rejected as outside any admitted request.
   */
  schedule?: (work: () => Promise<void>) => Promise<void>;
}

export interface WebhookRequest {
  rawBody: string;
  headers: Record<string, string | undefined>;
}

export interface WebhookResponse {
  status: number;
  body: { ok: boolean; action: string; reason?: string };
  /** Background processing. The HTTP response should not wait for it. */
  work?: Promise<void>;
}

function respond(status: number, action: string, reason?: string, work?: Promise<void>): WebhookResponse {
  return { status, body: { ok: status < 400, action, ...(reason ? { reason } : {}) }, ...(work ? { work } : {}) };
}

/**
 * Verify, filter and dedupe a Chatwoot webhook synchronously, then hand the real
 * work (agent turn, reply, handoff) back as `work` so the HTTP response is fast.
 */
export function handleWebhook(req: WebhookRequest, deps: HandlerDeps): WebhookResponse {
  const { config, log } = deps;
  const nowMs = (deps.now ?? Date.now)();

  if (config.webhookSecret) {
    const sig = verifySignature({
      secret: config.webhookSecret,
      rawBody: req.rawBody,
      signature: req.headers["x-chatwoot-signature"],
      timestamp: req.headers["x-chatwoot-timestamp"],
      nowMs,
      windowSeconds: config.replayWindowSeconds,
    });
    if (!sig.ok) {
      log.warn(`chatwoot: webhook rejected (${sig.reason})`);
      return respond(401, "rejected", sig.reason);
    }
  } else if (!config.allowUnsignedWebhooks) {
    return respond(401, "rejected", "no_secret_configured");
  }

  const payload = parseBody(req.rawBody);
  if (payload === undefined) return respond(400, "rejected", "invalid_json");

  const verdict = classifyWebhook(payload, config);
  if (verdict.kind === "ignore") return respond(200, "ignored", verdict.reason);

  const delivery = req.headers["x-chatwoot-delivery"];

  if (verdict.kind === "human_reply") {
    const r = verdict.reply;
    if (delivery && !deps.dedupe.claim(`delivery:${delivery}`)) return respond(200, "duplicate", "delivery");
    if (!deps.dedupe.claim(`msg:${r.accountId}:${r.messageId}`)) return respond(200, "duplicate", "message");
    if (deps.ownMessages.matches(r.conversationId, r.messageId, r.text)) return respond(200, "ignored", "own_message");
    deps.humanContext.add(`${r.accountId}:${r.conversationId}`, { id: r.messageId, name: r.senderName, text: r.text });
    return respond(200, "recorded");
  }

  const { job } = verdict;

  // Check the backlog first, before anything is written to disk: a flood from one customer (or a
  // slow model) must not grow memory or storage without limit. A dropped message is logged; the
  // customer can simply write again, and a human can always see the conversation in Chatwoot.
  const queueKey = `${job.accountId}:${job.conversationId}`;
  const admit = deps.batcher.check(queueKey, () => deps.queue.tryAdmit(queueKey));
  if (!admit.ok) {
    log.warn(`chatwoot: dropped message ${job.messageId} for conversation ${job.conversationId} (${admit.reason})`);
    return respond(200, "dropped", admit.reason);
  }

  if (delivery && !deps.dedupe.claim(`delivery:${delivery}`)) return respond(200, "duplicate", "delivery");
  if (!deps.dedupe.claim(`msg:${job.accountId}:${job.messageId}`)) return respond(200, "duplicate", "message");

  // Platinum fork: downloaded attachments are kept for a day; clearing is cheap and never blocks.
  if (config.attachments.enabled) {
    pruneAttachments(config.attachments.dir, ATTACHMENT_RETENTION_MS, nowMs).catch((e: unknown) =>
      log.warn(`chatwoot: could not prune old attachments in ${config.attachments.dir}: ${String(e)}`),
    );
  }

  // Messages from the same customer that arrive close together become one turn, so two quick
  // messages get one answer instead of two. `take` hands the turn everything collected by the
  // time it actually starts. `add` runs inside `schedule` on purpose: the gateway only allows
  // work that was started under `runDetachedWebhookWork`, and the batch's timer, and so the turn
  // that follows it, inherit that context from where it is created.
  const schedule = deps.schedule ?? ((fn: () => Promise<void>) => fn());
  const work = schedule(() =>
    deps.batcher.add(job, queueKey, (take) =>
      deps.queue.run(queueKey, async () => {
        const jobs = await Promise.all(take().map((j) => withAttachments(j, deps)));
        await processJob(mergeJobs(jobs), deps);
      }).catch(async (e: unknown) => {
        if (!(e instanceof QueueExpiredError)) throw e;
        // The turn waited too long and never started, so nobody has answered these messages.
        // Leaving the customer in silence is worse than a human taking over; do it once for the
        // whole batch. `take` also clears the batch so the conversation is not blocked.
        const expired = mergeJobs(take());
        log.warn(`chatwoot: handing conversation ${expired.conversationId} to a human (${e.message})`);
        await safeHandoff(expired, "bot was too busy to answer in time", deps);
      }),
    ),
  ).catch((e) => log.error(`chatwoot: unhandled error for conversation ${job.conversationId}: ${String(e)}`));

  return respond(200, "accepted", undefined, work);
}

/**
 * Platinum fork: one line of text for a voice note. The transcript is what the customer said, so
 * it gets the same distrust as typed text: folded to one line and with every `[` escaped, so
 * speech cannot forge the `[telefone: …]` line or an `[anexo: …]` file. Failure or silence gives
 * `[áudio sem transcrição]`, and the agent asks the customer to type.
 */
async function transcriptLine(path: string, mime: string, messageId: number, deps: HandlerDeps): Promise<string> {
  let said: string | undefined;
  try {
    said = await deps.transcribe!(path, mime);
  } catch (e) {
    deps.log.warn(`chatwoot: could not transcribe the voice note of message ${messageId}: ${String(e)}`);
  }
  let clean = (said ?? "").replace(/\s+/g, " ").trim();
  if (clean === "") return AUDIO_UNTRANSCRIBED;
  if (clean.length > TRANSCRIPT_MAX_CHARS) clean = `${clean.slice(0, TRANSCRIPT_MAX_CHARS)}…`;
  return `${AUDIO_PLACEHOLDER} ${clean.replaceAll("[", "\\[")}`;
}

/**
 * Platinum fork: download a job's image and audio attachments before the turn. The URL hints are
 * replaced by the download's lines (a file path for a photo, the transcript for a voice note when
 * `transcribe` is set, otherwise nothing and the voice note goes as media, or "[anexo recusado: …]").
 * Off, or on any unexpected error, the job is unchanged.
 */
async function withAttachments(job: InboundJob, deps: HandlerDeps): Promise<InboundJob> {
  const cfg = deps.config.attachments;
  if (!cfg.enabled || job.attachments.length === 0) return job;
  try {
    const { media, hints } = await downloadAttachments(
      job.attachments,
      { allowedHosts: cfg.allowedHosts, maxBytes: cfg.maxBytes, dir: cfg.dir, ...(deps.fetchFn ? { fetchFn: deps.fetchFn } : {}) },
      { conversationId: job.conversationId, messageId: job.messageId },
    );
    const original = new Set(job.attachments.map(attachmentHint));
    const lines = job.text.split("\n").filter((line) => !original.has(line));
    let rest = media;
    const spoken: string[] = [];
    if (deps.transcribe && media.length > 0) {
      for (const m of media) spoken.push(await transcriptLine(m.path, m.type, job.messageId, deps));
      rest = [];
    }
    // A voice note alone would leave the turn with an empty body: give it a placeholder.
    const text =
      [...lines, ...hints, ...spoken].filter((l) => l !== "").join("\n") || (rest.length > 0 ? AUDIO_PLACEHOLDER : "");
    return { ...job, text, media: [...job.media, ...rest] };
  } catch (e) {
    deps.log.warn(`chatwoot: could not download attachments of message ${job.messageId}: ${String(e)}`);
    return job;
  }
}

export function wantsHuman(text: string, keywords: string[]): boolean {
  const lower = text.toLowerCase();
  return keywords.some((k) => k !== "" && lower.includes(k));
}

/** Hand the conversation to a human: tell the customer, leave a note, label it, set status to open. */
export async function handoff(job: InboundJob, reason: string, deps: HandlerDeps): Promise<void> {
  const { client, config, log } = deps;
  const h = config.handoff;
  const id = job.conversationId;

  // Set the status first: it is the step that actually stops the bot, so it must not be skipped
  // when a nicer-to-have step (message, note, label) fails.
  await client.setStatus(id, "open");

  const steps: Array<[string, () => Promise<unknown>]> = [];
  if (h.message !== "") steps.push(["message", () => sendOwn(deps, id, h.message)]);
  if (h.note !== "") steps.push(["note", () => sendOwnNote(deps, id, h.note.replace("{reason}", reason))]);
  if (h.label !== "") steps.push(["label", () => client.addLabels(id, [h.label])]);

  for (const [name, step] of steps) {
    try {
      await step();
    } catch (e) {
      log.warn(`chatwoot: handoff ${name} failed for conversation ${id}: ${String(e)}`);
    }
  }
  log.info(`chatwoot: conversation ${id} handed to human (${reason})`);
}

/**
 * The id of a public outgoing message posted after the customer's latest message, if any: proof
 * that the customer got an answer this turn even though none came through the plugin. Message
 * ids only grow, so comparing ids avoids trusting two servers' clocks. Any failure to look counts
 * as "no answer", which errs towards a human taking over.
 */
async function answeredElsewhere(job: InboundJob, deps: HandlerDeps): Promise<number | undefined> {
  try {
    const messages = await deps.client.listMessages(job.conversationId);
    const found = messages.find(
      (m) => m.id > job.messageId && !m.private && (m.messageType === 1 || m.messageType === "outgoing"),
    );
    return found?.id;
  } catch (e) {
    deps.log.warn(`chatwoot: could not check conversation ${job.conversationId} for replies sent outside the plugin: ${String(e)}`);
    return undefined;
  }
}

async function processJob(job: InboundJob, deps: HandlerDeps): Promise<void> {
  const { config, client, log } = deps;
  const id = job.conversationId;

  if (wantsHuman(job.text, config.handoff.keywords)) {
    await safeHandoff(job, "customer asked for a human", deps);
    return;
  }

  // What human agents wrote since the bot last answered goes in front of this message, so the
  // bot knows what was promised or decided while it was not in charge. The keyword check above
  // used the customer's own words only.
  const humanKey = `${job.accountId}:${id}`;
  const humanReplies = deps.humanContext.peek(humanKey);
  const agentJob: InboundJob = humanReplies.length > 0 ? { ...job, text: formatWithHumanContext(humanReplies, job.text) } : job;

  let handedOff = false;
  let replied = false; // something customer-visible went out during this turn
  const marker = config.handoff.marker;

  const internalState: InternalState = { open: false };

  const deliver = async (payload: ReplyPayload): Promise<void> => {
    if (handedOff) return; // A late reply must not talk over the human who took over.
    // Text inside [[INTERNAL]]...[[/INTERNAL]] is for the human agents: it goes to a private
    // note and never to the customer. The handoff marker is looked for in the customer text only.
    const split = splitInternal(payload.text ?? "", internalState);
    let text = split.customer;
    const wantsHandoff = text.includes(marker);
    if (wantsHandoff) text = text.split(marker).join("").trim();

    const media = [...(payload.mediaUrls ?? []), ...(payload.mediaUrl ? [payload.mediaUrl] : [])];
    const body = [text, ...media].filter((s) => s !== "").join("\n");
    if (body !== "") {
      for (const part of chunkText(body)) await sendOwn(deps, id, part);
      replied = true;
    }
    if (split.internal.length > 0) {
      try {
        for (const part of chunkText(`${INTERNAL_NOTE_PREFIX}${split.internal.join("\n\n")}`)) {
          await sendOwnNote(deps, id, part);
        }
      } catch (e) {
        log.warn(`chatwoot: could not post the internal note for conversation ${id}: ${String(e)}`);
      }
    }
    if (wantsHandoff) {
      handedOff = true;
      await safeHandoff(job, "agent requested a human", deps);
    }
  };

  // One attempt at the agent turn. The host cannot cancel a turn, so one that times out keeps
  // running; it stays counted until it really settles, and no new turn starts while the limit is
  // reached or this conversation still has one running.
  const attemptTurn = async (): Promise<void> => {
    const turn = deps.active.tryBegin(humanKey);
    if (!turn.ok) {
      throw new Error(
        turn.reason === "turn_still_running"
          ? "a previous agent turn for this conversation is still running"
          : "too many agent turns are still running",
      );
    }
    internalState.open = false; // a failed earlier attempt must not leave a block open
    let timedOut = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const dispatch = (async () => deps.runAgent(agentJob, deliver))();
    dispatch.then(
      () => {
        turn.end();
        if (timedOut) log.info(`chatwoot: the timed-out agent turn for conversation ${id} has now finished (${deps.active.count()} still active)`);
      },
      (e: unknown) => {
        turn.end();
        if (timedOut) log.info(`chatwoot: the timed-out agent turn for conversation ${id} has now ended with an error: ${String(e)}`);
      },
    );
    try {
      await Promise.race([
        dispatch,
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => {
            timedOut = true;
            log.warn(
              `chatwoot: agent turn for conversation ${id} is still running after ${config.replyTimeoutMs}ms; ` +
                `it cannot be cancelled and stays counted (${deps.active.count()} active)`,
            );
            reject(new Error(`agent did not finish within ${config.replyTimeoutMs}ms`));
          }, config.replyTimeoutMs);
        }),
      ]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  };

  try {
    // Retry only when the failure says the turn never really started (the session changed under
    // it, the gateway was restarting) and nothing has been sent to the customer yet. Anything else
    // (a timeout, a model error, an empty answer) is not retried: the turn may already have run
    // tools, and repeating them or answering twice is worse than a human taking over.
    const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
    for (let attempt = 0; ; attempt++) {
      try {
        await attemptTurn();
        break;
      } catch (e) {
        const delay = RETRY_DELAYS_MS[attempt];
        if (delay === undefined || replied || handedOff || !isTransientDispatchError(e)) throw e;
        log.warn(`chatwoot: agent turn for conversation ${id} failed before starting (${String(e)}); retrying in ${delay}ms (${attempt + 1}/${RETRY_DELAYS_MS.length})`);
        await sleep(delay);
      }
    }
    // A turn that ends without sending the customer anything (for example the model stopped after
    // its tool calls, or the runtime's own "no answer" notice was withheld) would leave the
    // customer waiting in silence. Hand it to a human instead, unless the customer did get an
    // answer another way: some agents post through the Chatwoot API or the message tool and then
    // end the turn with no text. Handing off then would add a second, confusing message.
    if (!replied && !handedOff) {
      const other = await answeredElsewhere(job, deps);
      if (other === undefined) throw new Error("agent produced no reply");
      log.warn(
        `chatwoot: agent turn for conversation ${id} ended without a reply, but message ${other} was already sent to the customer ` +
          `outside the plugin (Chatwoot API or message tool); not handing off. Ask the agent to answer with its reply text instead.`,
      );
    }
    // Only now has the bot seen them. After a failed turn they stay for the next attempt.
    deps.humanContext.commit(humanKey, humanReplies);
  } catch (e) {
    log.error(`chatwoot: agent failed for conversation ${id}: ${String(e)}`);
    if (!handedOff) {
      handedOff = true;
      await safeHandoff(job, `bot error: ${e instanceof Error ? e.message : String(e)}`, deps);
    }
  }
}

/** Send a customer-visible message and remember it as the plugin's own, announcing it before it goes out. */
async function sendOwn(deps: HandlerDeps, conversationId: number, text: string): Promise<void> {
  deps.ownMessages.expect(conversationId, text);
  deps.ownMessages.add((await deps.client.sendMessage(conversationId, text)).id);
}

/**
 * Platinum fork: same for a private note. Operators' private notes now reach the bot as context,
 * so with a user token the plugin's own notes must not be taken for an operator's.
 */
async function sendOwnNote(deps: HandlerDeps, conversationId: number, text: string): Promise<void> {
  deps.ownMessages.expect(conversationId, text);
  deps.ownMessages.add((await deps.client.sendMessage(conversationId, text, { private: true })).id);
}

async function safeHandoff(job: InboundJob, reason: string, deps: HandlerDeps): Promise<void> {
  try {
    await handoff(job, reason, deps);
  } catch (e) {
    // Last line of defence: the customer is left waiting, so make it loud.
    deps.log.error(`chatwoot: HANDOFF FAILED for conversation ${job.conversationId} (${reason}): ${String(e)}`);
  }
}
