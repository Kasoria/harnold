import type { ChatItem, Session } from "./db.ts";

/**
 * Switching the agent program inside a conversation: each program keeps its own thread (its context lives there).
 * Harnold remembers how far each thread has read and hands over what happened since – or everything, for a
 * program that joins for the first time.
 */

/** The program's thread of this conversation, if it has one. */
export const threadOf = (session: Session, backendId: string): string | null =>
  session.backendId === backendId ? session.agentSessionId : (session.agentThreads[backendId]?.agentSessionId ?? null);

const maxHandoverCharacters = 80_000;
const clip = (text: string, limit: number) => (text.length > limit ? `${text.slice(0, limit)} …` : text);

function describeToolUse(input: unknown): string {
  const fields = (input ?? {}) as Record<string, unknown>;
  const detail = fields.file_path ?? fields.command ?? fields.path ?? fields.url ?? fields.query ?? fields.description ?? fields.skill;
  return typeof detail === "string" ? detail : JSON.stringify(input ?? {});
}

function lineFor(chatItem: ChatItem): string[] {
  if (chatItem.kind === "user_text") {
    const attached = chatItem.attachments?.map((attachment) => attachment.path).join(", ");
    return [`Nutzer: ${chatItem.text}${attached ? `\n(angehängt: ${attached})` : ""}`];
  }
  if (chatItem.kind === "assistant_text") return [`Assistent: ${chatItem.text}`];
  if (chatItem.kind === "tool_use") return [`[Werkzeug ${chatItem.toolName}: ${clip(describeToolUse(chatItem.input), 300)}]`];
  if (chatItem.kind === "tool_result") return [`[${chatItem.isError ? "Fehler" : "Ergebnis"}: ${clip(chatItem.content.trim(), 400)}]`];
  return [];
}

const hasConversation = (chatItems: ChatItem[]) => chatItems.some((chatItem) => chatItem.kind === "user_text" || chatItem.kind === "assistant_text");

/**
 * The history the thread has not seen, as a preamble for the next message ("" = nothing to hand over).
 * `seenItemId`: last item the thread knows; "" = none; undefined = it has seen everything (never switched).
 */
export function handoverFor(chatItems: ChatItem[], agentSessionId: string | null, seenItemId: string | undefined, contextStartItemId: string | null = null): string {
  const contextItems = contextStartItemId ? chatItems.slice(chatItems.findIndex((chatItem) => chatItem.id === contextStartItemId) + 1) : chatItems;
  let unseen = contextItems;
  if (agentSessionId) {
    if (seenItemId === undefined) return "";
    const seenIndex = contextItems.findIndex((chatItem) => chatItem.id === seenItemId);
    if (seenIndex >= 0) unseen = contextItems.slice(seenIndex + 1);
  }
  if (!hasConversation(unseen)) return "";
  const transcript = unseen.flatMap(lineFor).join("\n\n");
  const shortened = transcript.length > maxHandoverCharacters ? `(Älterer Verlauf gekürzt.)\n…${transcript.slice(-maxHandoverCharacters)}` : transcript;
  const intro = agentSessionId
    ? "Das ist in dieser Unterhaltung passiert, seit du zuletzt geantwortet hast (ggf. mit einem anderen Agenten)"
    : "Bisheriger Verlauf dieser Unterhaltung";
  return `${intro} (zur Orientierung, nicht erneut ausführen):\n\n${shortened}\n\n---\nNeue Nachricht:`;
}
