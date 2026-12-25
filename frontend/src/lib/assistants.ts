export const ASSISTANT_TEXT_LIMIT = 240;
export const ASSISTANT_JOURNAL_LIMIT = 8;
export const DEMO_ASSISTANTS = {
  alice: { name: "Алиса", example: "Алиса, подскажи время", reply: "Алиса получила текстовое обращение." },
  max: { name: "Макс", example: "Макс, предложи игру", reply: "Макс принял запрос в текстовом демо." },
} as const;

type Assistant = keyof typeof DEMO_ASSISTANTS;
type RoutingError = "missing" | "unknown" | "ambiguous" | "tooLong";

export interface AssistantRequest { assistant: Assistant; text: string }

const WAKE_WORD = /^(алиса|макс)(?=$|[\s\p{P}+])/iu;
const LEADING_DELIMITERS = /^[\s\p{P}]+/u;
const COADDRESS_CONNECTOR = /^(?:(?:или|и)(?=[\s\p{P}])|\+)[\s\p{P}]*/iu;
// Remove separators used after a name without dropping a leading quote or a sign in the message.
const ADDRESS_SEPARATOR = /^\s*(?:(?:(?!["'])\p{Po}|[—–])+|-(?=\s))\s*/u;

export function parseAssistantInput(raw: string): { request: AssistantRequest } | { error: RoutingError } {
  const input = raw.trim();
  if (Array.from(input).length > ASSISTANT_TEXT_LIMIT) return { error: "tooLong" };
  if (!input) return { error: "missing" };
  const wake = WAKE_WORD.exec(input);
  if (!wake) return { error: "unknown" };
  const remainder = input.slice(wake[0].length);
  const nextWord = remainder.replace(LEADING_DELIMITERS, "");
  if (!nextWord) return { error: "missing" };
  if (WAKE_WORD.test(nextWord.replace(COADDRESS_CONNECTOR, ""))) return { error: "ambiguous" };
  return {
    request: {
      assistant: wake[0].toLowerCase() === "алиса" ? "alice" : "max",
      text: remainder.replace(ADDRESS_SEPARATOR, "").trim(),
    },
  };
}

export interface AssistantExchange extends AssistantRequest { id: number; reply: string }

export function recordAssistantReply(journal: readonly AssistantExchange[], request: AssistantRequest): AssistantExchange[] {
  const id = (journal[0]?.id ?? 0) + 1;
  const exchange = { ...request, id, reply: DEMO_ASSISTANTS[request.assistant].reply };
  return [exchange, ...journal].slice(0, ASSISTANT_JOURNAL_LIMIT);
}
