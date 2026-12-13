// The provider's own web search on the Pi layer, as streamAiSdk runs it on
// the web: the provider's search tool is added to each request, the
// provider's search activity and sources are read off its raw events (Pi
// keeps neither), and the provider's search items are sent back intact on
// the turn's later steps (Pi drops them from the conversation).
//
// Pi turns a step into a message of text, thinking and tool-call blocks and
// skips every other block the provider sends. A search item is kept in that
// message as a placeholder text block holding a token, and the request patch
// puts the provider's own item back in its place.
import { randomUUID } from "node:crypto";
import type { WebSource } from "@mike/contracts";
import type { ProviderWebSearchEvent } from "../types";
import type { PiAi } from "./load";

/** The provider APIs with a search the web path also runs, plus OpenRouter's. */
export type ProviderSearchKind = "openai" | "anthropic" | "openrouter";

type Raw = Record<string, unknown>;

const isRecord = (value: unknown): value is Raw =>
  !!value && typeof value === "object" && !Array.isArray(value);

/** A search event placed among the step's blocks: before Pi's block `before`. */
type Placed = { before: number; event: ProviderWebSearchEvent };

/** One step's search activity, read off the provider's raw events. */
export interface StepSearch {
  /** Reads one raw provider event; true when it is search activity. */
  observe(event: unknown): boolean;
  /** Events that come before Pi's block `index`, in order; each is handed over once. */
  take(index: number): ProviderWebSearchEvent[];
  /**
   * The step has ended: every event not yet handed over, and the step's
   * message with a placeholder where each search item stood.
   */
  finish(message: PiAi.AssistantMessage): ProviderWebSearchEvent[];
}

const PLACEHOLDER_PREFIX = "mike-provider-search-item:";

/** Sources with a URL, as webSourcesFrom reads them on the web. */
function sourcesOf(items: unknown): WebSource[] {
  if (!Array.isArray(items)) return [];
  return items.flatMap((item) => {
    const { url, title } = (isRecord(item) ? item : {}) as { url?: unknown; title?: unknown };
    if (typeof url !== "string") return [];
    return [{ url, ...(typeof title === "string" ? { title } : {}) }];
  });
}

/** What an OpenAI search looked for, as webSearchQueryFrom reads its action. */
function openAIQuery(action: unknown): string | undefined {
  if (!isRecord(action)) return undefined;
  const candidates = [
    action.query,
    Array.isArray(action.queries) ? action.queries.join(", ") : undefined,
    action.url,
  ];
  return candidates.find((value): value is string => typeof value === "string" && value !== "");
}

/**
 * A completed OpenAI search as @ai-sdk/openai sends it back when nothing is
 * stored: the call and its action, without the provider's other fields.
 */
function openAIReplayItem(item: Raw, stored: boolean): Raw | null {
  if (typeof item.id !== "string") return null;
  if (stored) return { type: "item_reference", id: item.id };
  if (item.status !== "completed" || !isRecord(item.action)) return null;
  const action = item.action;
  const replayed: Raw = { type: action.type };
  if (action.type === "search") {
    if (action.query != null) replayed.query = action.query;
    if (action.queries != null) replayed.queries = action.queries;
    if (action.sources != null) replayed.sources = action.sources;
  } else if (action.type === "open_page") {
    replayed.url = action.url;
  } else if (action.type === "find_in_page") {
    replayed.url = action.url;
    replayed.pattern = action.pattern;
  } else {
    return null;
  }
  return { type: "web_search_call", id: item.id, status: "completed", action: replayed };
}

export type TurnSearchOptions = {
  kind: ProviderSearchKind;
  maxSearches: number;
  /** The provider keeps responses (OpenAI with retention allowed): replay by reference. */
  stored: boolean;
  /** When non-empty, restrict provider web search to these domains only. */
  allowedDomains?: readonly string[];
};

/**
 * One turn's provider search: the tool each request defines, the search
 * items of its steps, and the step observers that report what was searched.
 */
export class TurnSearch {
  /** Placeholder token → the provider's items it stands for. */
  private readonly items = new Map<string, Raw[]>();
  /** Anthropic search calls' queries by id, for a result in a later step. */
  private readonly queries = new Map<string, string | undefined>();
  private searchedAny = false;

  constructor(private readonly options: TurnSearchOptions) {}

  /** Whether any step of the turn has searched. */
  get searched(): boolean {
    return this.searchedAny;
  }

  /** A new observer for one attempt at one step. */
  step(): StepSearch {
    switch (this.options.kind) {
      case "openai":
        return this.openAIStep();
      case "anthropic":
        return this.anthropicStep();
      case "openrouter":
        return this.openRouterStep();
    }
  }

  /** The tool definition this provider's search is asked for with. */
  private tool(): Raw {
    const allowedDomains = this.options.allowedDomains?.length
      ? [...this.options.allowedDomains]
      : undefined;
    switch (this.options.kind) {
      case "openai":
        return allowedDomains
          ? { type: "web_search", filters: { allowed_domains: allowedDomains } }
          : { type: "web_search" };
      case "anthropic":
        return {
          type: "web_search_20250305",
          name: "web_search",
          max_uses: this.options.maxSearches,
          ...(allowedDomains ? { allowed_domains: allowedDomains } : {}),
        };
      case "openrouter":
        if (allowedDomains?.length) {
          throw new Error(
            "OpenRouter provider web search does not support trusted website domain restrictions.",
          );
        }
        return { type: "openrouter:web_search", parameters: { max_uses: this.options.maxSearches } };
    }
  }

  /**
   * The request with the search tool defined (when `defineTool`) and each
   * placeholder replaced by the provider's items.
   */
  patch(payload: Raw, defineTool: boolean): Raw {
    let body = this.restore(payload);
    if (!defineTool) return body;
    const tools = Array.isArray(body.tools) ? body.tools : [];
    body = { ...body, tools: [...tools, this.tool()] };
    if (this.options.kind === "openai") {
      const sources = "web_search_call.action.sources";
      const include = Array.isArray(body.include) ? body.include.filter((entry) => entry !== sources) : [];
      body.include = [sources, ...include];
    }
    return body;
  }

  private restore(payload: Raw): Raw {
    if (!this.items.size) return payload;
    if (this.options.kind === "anthropic" && Array.isArray(payload.messages)) {
      return {
        ...payload,
        messages: payload.messages.map((message: unknown) => {
          if (!isRecord(message) || message.role !== "assistant" || !Array.isArray(message.content)) {
            return message;
          }
          return {
            ...message,
            content: message.content.flatMap((block: unknown) => {
              const token = isRecord(block) && block.type === "text" ? block.text : undefined;
              return typeof token === "string" && this.items.has(token) ? this.items.get(token)! : [block];
            }),
          };
        }),
      };
    }
    if (this.options.kind === "openai" && Array.isArray(payload.input)) {
      return {
        ...payload,
        input: payload.input.flatMap((item: unknown) => {
          if (!isRecord(item) || item.type !== "message" || item.role !== "assistant") return [item];
          const [part] = Array.isArray(item.content) ? item.content : [];
          const token = isRecord(part) ? part.text : undefined;
          return typeof token === "string" && this.items.has(token) ? this.items.get(token)! : [item];
        }),
      };
    }
    return payload;
  }

  /** Placeholders for the step's items, each before Pi's block at `before`. */
  private placeholders(message: PiAi.AssistantMessage, kept: Array<{ before: number; item: Raw }>) {
    if (!kept.length) return;
    // Consecutive items at one position share a placeholder.
    const groups: Array<{ before: number; items: Raw[] }> = [];
    for (const { before, item } of kept) {
      const last = groups.at(-1);
      if (last && last.before === before) last.items.push(item);
      else groups.push({ before, items: [item] });
    }
    for (const group of [...groups].reverse()) {
      const token = `${PLACEHOLDER_PREFIX}${randomUUID()}`;
      this.items.set(token, group.items);
      message.content.splice(Math.min(group.before, message.content.length), 0, { type: "text", text: token });
    }
  }

  private queue() {
    const placed: Placed[] = [];
    return {
      add: (before: number, event: ProviderWebSearchEvent) => {
        if (event.kind === "search_started") this.searchedAny = true;
        placed.push({ before, event });
      },
      take: (index: number) => {
        const ready: ProviderWebSearchEvent[] = [];
        while (placed.length && placed[0].before <= index) ready.push(placed.shift()!.event);
        return ready;
      },
      rest: () => placed.splice(0).map((entry) => entry.event),
    };
  }

  /**
   * OpenAI Responses as @ai-sdk/openai streams it: a search starts when its
   * web_search_call item is added and finishes when the item is done, with
   * the sources it read; the answer's url_citation annotations count as
   * cited sources only when no search reported its sources.
   */
  private openAIStep(): StepSearch {
    const queue = this.queue();
    // Pi makes a block of each reasoning, message and function call item.
    const blockItems = new Set<number>();
    const kept: Array<{ before: number; item: Raw }> = [];
    const annotations: WebSource[] = [];
    let actionSources = false;
    const BLOCK_ITEMS = new Set(["reasoning", "message", "function_call", "custom_tool_call"]);
    return {
      observe: (event) => {
        if (!isRecord(event)) return false;
        const item = isRecord(event.item) ? event.item : undefined;
        const index = typeof event.output_index === "number" ? event.output_index : -1;
        if (
          (event.type === "response.output_item.added" || event.type === "response.output_item.done") &&
          item &&
          typeof item.type === "string" &&
          BLOCK_ITEMS.has(item.type)
        ) {
          blockItems.add(index);
          return false;
        }
        if (event.type === "response.output_item.added" && item?.type === "web_search_call") {
          queue.add(blockItems.size, { kind: "search_started", id: String(item.id) });
          return true;
        }
        if (event.type === "response.output_item.done" && item?.type === "web_search_call") {
          const id = String(item.id);
          const action = isRecord(item.action) ? item.action : undefined;
          if (item.status === "completed") {
            queue.add(blockItems.size, {
              kind: "search_finished",
              id,
              query: openAIQuery(action),
              results: sourcesOf(action?.sources),
              failed: false,
            });
            if (action?.type === "search" && Array.isArray(action.sources)) {
              for (const source of action.sources) {
                if (isRecord(source) && source.type === "url" && typeof source.url === "string") {
                  actionSources = true;
                  queue.add(blockItems.size, { kind: "cited_source", source: { url: source.url } });
                }
              }
            }
          } else {
            queue.add(blockItems.size, { kind: "search_finished", id, results: [], failed: true });
          }
          const replayed = openAIReplayItem(item, this.options.stored);
          if (replayed) kept.push({ before: blockItems.size, item: replayed });
          return true;
        }
        if (event.type === "response.output_text.annotation.added" && isRecord(event.annotation)) {
          const annotation = event.annotation;
          if (annotation.type === "url_citation" && typeof annotation.url === "string") {
            annotations.push({
              url: annotation.url,
              ...(typeof annotation.title === "string" && annotation.title ? { title: annotation.title } : {}),
            });
          }
        }
        return false;
      },
      take: queue.take,
      finish: (message) => {
        this.placeholders(message, kept);
        const rest = queue.rest();
        if (!actionSources) {
          for (const source of annotations) rest.push({ kind: "cited_source", source });
        }
        return rest;
      },
    };
  }

  /**
   * Anthropic Messages as @ai-sdk/anthropic streams it: a search starts when
   * its server_tool_use block ends (its query is then known) and finishes
   * with its web_search_tool_result; the answer's web citations count as
   * cited sources only when no search returned results.
   */
  private anthropicStep(): StepSearch {
    const queue = this.queue();
    // Pi makes a block of each of these; it skips every other type.
    const BLOCK_TYPES = new Set(["text", "thinking", "redacted_thinking", "tool_use"]);
    let blocks = 0;
    const open = new Map<number, { block: Raw; input: string; before: number }>();
    const kept: Array<{ before: number; item: Raw }> = [];
    const citations: WebSource[] = [];
    // A text block's citations by Pi's block index: Pi keeps only the text.
    const textBlocks = new Map<number, number>();
    const cited = new Map<number, Raw[]>();
    let results = false;
    return {
      observe: (event) => {
        if (!isRecord(event)) return false;
        const index = typeof event.index === "number" ? event.index : -1;
        if (event.type === "content_block_start" && isRecord(event.content_block)) {
          const block = event.content_block;
          if (typeof block.type === "string" && BLOCK_TYPES.has(block.type)) {
            if (block.type === "text") textBlocks.set(index, blocks);
            blocks += 1;
            return false;
          }
          if (block.type === "server_tool_use") {
            open.set(index, { block, input: "", before: blocks });
            return true;
          }
          if (block.type === "web_search_tool_result") {
            const id = String(block.tool_use_id);
            const query = this.queries.get(id);
            if (Array.isArray(block.content)) {
              if (block.content.length) results = true;
              queue.add(blocks, {
                kind: "search_finished",
                id,
                ...(query !== undefined ? { query } : {}),
                results: sourcesOf(block.content),
                failed: false,
              });
            } else {
              queue.add(blocks, {
                kind: "search_finished",
                id,
                ...(query !== undefined ? { query } : {}),
                results: [],
                failed: true,
              });
            }
            kept.push({ before: blocks, item: block });
            return true;
          }
          return false;
        }
        if (event.type === "content_block_delta" && isRecord(event.delta)) {
          const delta = event.delta;
          const server = open.get(index);
          if (server && delta.type === "input_json_delta" && typeof delta.partial_json === "string") {
            server.input += delta.partial_json;
            return true;
          }
          if (delta.type === "citations_delta" && isRecord(delta.citation)) {
            const citation = delta.citation;
            const block = textBlocks.get(index);
            if (block !== undefined) cited.set(block, [...(cited.get(block) ?? []), citation]);
            if (citation.type === "web_search_result_location" && typeof citation.url === "string") {
              citations.push({
                url: citation.url,
                ...(typeof citation.title === "string" && citation.title ? { title: citation.title } : {}),
              });
            }
          }
          return false;
        }
        if (event.type === "content_block_stop") {
          const server = open.get(index);
          if (!server) return false;
          open.delete(index);
          let input: unknown = isRecord(server.block.input) ? server.block.input : {};
          if (server.input.trim()) {
            try {
              input = JSON.parse(server.input);
            } catch {
              input = {};
            }
          }
          const id = String(server.block.id);
          const block = { ...server.block, input };
          kept.push({ before: server.before, item: block });
          if (server.block.name !== "web_search") return true;
          const query = isRecord(input) && typeof input.query === "string" && input.query ? input.query : undefined;
          this.queries.set(id, query);
          queue.add(server.before, { kind: "search_started", id, ...(query !== undefined ? { query } : {}) });
          return true;
        }
        return false;
      },
      take: queue.take,
      finish: (message) => {
        // A cited text block goes back with its citations, as the web sends
        // it; Pi would send its text alone.
        for (const [index, list] of cited) {
          const block = message.content[index];
          if (block?.type !== "text") continue;
          const token = `${PLACEHOLDER_PREFIX}${randomUUID()}`;
          this.items.set(token, [{ type: "text", text: block.text, citations: list }]);
          message.content[index] = { type: "text", text: token };
        }
        // Placed in stream order: a result after its call at one position.
        kept.sort((a, b) => a.before - b.before);
        this.placeholders(message, kept);
        const rest = queue.rest();
        if (!results) {
          for (const source of citations) rest.push({ kind: "cited_source", source });
        }
        return rest;
      },
    };
  }

  /**
   * OpenRouter's server tool on Chat Completions runs inside the request and
   * streams no search activity, only url_citation annotations on the
   * answer. A step that cites the web is reported as one search, when it
   * ends, with the sources it cited.
   */
  private openRouterStep(): StepSearch {
    const sources = new Map<string, WebSource>();
    return {
      observe: (event) => {
        if (!isRecord(event) || !Array.isArray(event.choices)) return false;
        for (const choice of event.choices) {
          if (!isRecord(choice)) continue;
          const carrier = isRecord(choice.delta) ? choice.delta : isRecord(choice.message) ? choice.message : undefined;
          if (!carrier || !Array.isArray(carrier.annotations)) continue;
          for (const annotation of carrier.annotations) {
            if (!isRecord(annotation) || annotation.type !== "url_citation") continue;
            const citation = isRecord(annotation.url_citation) ? annotation.url_citation : undefined;
            if (typeof citation?.url !== "string" || sources.has(citation.url)) continue;
            sources.set(citation.url, {
              url: citation.url,
              ...(typeof citation.title === "string" && citation.title ? { title: citation.title } : {}),
            });
          }
        }
        return false;
      },
      take: () => [],
      finish: () => {
        if (!sources.size) return [];
        this.searchedAny = true;
        const id = `openrouter-search-${randomUUID()}`;
        const results = [...sources.values()];
        return [
          { kind: "search_started", id },
          { kind: "search_finished", id, results, failed: false },
        ];
      },
    };
  }
}
