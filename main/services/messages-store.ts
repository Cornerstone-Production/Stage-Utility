// messages-store.ts — the day's stage messages, so a restart mid-service keeps
// the thread.
//
// "runtime", not "config": a message is an observation about one day, so a restored
// backup must not bring last winter's "Walk now" back. Groups live in messaging-store.ts.

import {
  ALERT_MS,
  GROUP_ID,
  EVERYONE,
  MESSAGE_ID,
  type MessageReply,
  type StageMessage,
} from "../types/messages.js";
import { DataStore } from "./data-store.js";
import { plural } from "./plural.js";
import { scrub } from "./scrub.js";
import { isRecord } from "../types/is-record.js";

export interface MessagesFile {
  /** App-zone date the thread was last cleared, compared each minute so a server off at midnight clears on boot. */
  lastClearedDate: string | null;
  /** Oldest first. */
  messages: StageMessage[];
}

const isNumber = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);
const isText = (v: unknown): v is string => typeof v === "string";

function readReply(raw: unknown): MessageReply | null {
  const r = raw as Partial<MessageReply> | null;
  if (!r || typeof r !== "object") return null;
  if (!isText(r.id) || !MESSAGE_ID.test(r.id) || !isNumber(r.at) || !isText(r.from) || !isText(r.text)) return null;
  return { id: r.id, at: r.at, from: r.from, text: r.text };
}

/** One stored message, or null. Total: it runs on whatever the file held, and every client is sent the result. `alertUntil` is held to ALERT_MS from sending and from now. Adds the replies it left out to `left.replies`. */
function readMessage(raw: unknown, now: number, left: { replies: number }): StageMessage | null {
  const m = raw as Partial<StageMessage> | null;
  if (!m || typeof m !== "object") return null;
  if (!isText(m.id) || !MESSAGE_ID.test(m.id) || !isNumber(m.at) || !isText(m.text) || !isText(m.from)) return null;
  if (!Array.isArray(m.to) || m.to.length === 0 || !m.to.every((t) => isText(t) && (t === EVERYONE || GROUP_ID.test(t)))) return null;
  const alert = m.alert === true;
  const rawReplies = Array.isArray(m.replies) ? m.replies : [];
  const replies = rawReplies.map(readReply).filter((r): r is MessageReply => r !== null);
  left.replies += rawReplies.length - replies.length;
  return {
    id: m.id,
    at: m.at,
    to: [...m.to],
    text: m.text,
    alert,
    alertUntil: alert && isNumber(m.alertUntil) ? Math.min(m.alertUntil, m.at + ALERT_MS, now + ALERT_MS) : null,
    clearedAt: isNumber(m.clearedAt) ? m.clearedAt : null,
    from: m.from,
    replies,
  };
}

function readFile(parsed: unknown): MessagesFile {
  const raw = (isRecord(parsed) ? parsed : {}) as Partial<MessagesFile>;
  const rows = Array.isArray(raw.messages) ? raw.messages : [];
  const now = Date.now();
  const left = { replies: 0 };
  const messages = rows.map((row) => readMessage(row, now, left)).filter((m): m is StageMessage => m !== null);
  if (messages.length !== rows.length) {
    console.warn(
      `[messages] messages.json: left out ${scrub(rows.length - messages.length)} message(s) that could not be read`,
    );
  }
  if (left.replies > 0) {
    console.warn(`[messages] messages.json: left out ${scrub(plural(left.replies, "reply", "replies"))} that could not be read`);
  }
  // Runtime, and cleared every night, so not kept: said, so a field a newer
  // build or a hand edit put here is not gone without a word on the next write.
  const unknown = Object.keys(raw).filter((k) => k !== "lastClearedDate" && k !== "messages");
  if (unknown.length > 0) {
    console.warn(`[messages] messages.json: left out ${scrub(unknown.length)} field(s) this build does not read; the next write drops them`);
  }
  return {
    lastClearedDate: isText(raw.lastClearedDate) ? raw.lastClearedDate : null,
    messages,
  };
}

export const messagesStore = new DataStore<MessagesFile>(
  "messages.json",
  { lastClearedDate: null, messages: [] },
  "runtime",
  { normalize: readFile },
);
