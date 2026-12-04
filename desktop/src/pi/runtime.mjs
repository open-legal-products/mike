import path from "node:path";
import { mkdir } from "node:fs/promises";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import { lazyStream } from "@earendil-works/pi-ai/api/lazy";
import { createModels } from "@earendil-works/pi-ai/models";
import { openaiProvider } from "@earendil-works/pi-ai/providers/openai";
import {
  AssistantEntry, configure, ConversationBusy, createRegistry, defineDoc,
  Harness, LiveDoc, ROOT_CONVERSATION_ID, UserEntry,
} from "@earendil-works/pi-durable";
import { openNodeJsonlStorage } from "@earendil-works/pi-durable/storage/jsonl/node";

export class PiInputError extends Error {}

const DEFAULT_ENDPOINT = "https://api.openai.com/v1";
const REQUEST_ID = /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i;
const ChatIndex = defineDoc({
  kind: "mike.desktop.chats",
  version: 1,
  scope: "session",
  initial: () => ({ selected: ROOT_CONVERSATION_ID, chats: [{ id: ROOT_CONVERSATION_ID, title: "" }] }),
  checkpointWhen: (_value, _ops, info) => info.deltasSinceBase >= 32,
});

function providerEndpoint(value) {
  if (!value || value === DEFAULT_ENDPOINT) return DEFAULT_ENDPOINT;
  const url = URL.parse(value);
  if (!url || !["http:", "https:"].includes(url.protocol) ||
      !["localhost", "127.0.0.1", "[::1]"].includes(url.hostname) ||
      url.username || url.password || url.search || url.hash) {
    return null;
  }
  return url.href.replace(/\/+$/, "");
}

// An authentication error from a provider can quote the credential it rejected.
// Remove it before Durable journals the error, retaining status and retry signals.
async function* redactKeyFromErrors(events, key) {
  for await (const event of events) {
    const message = event.type === "error" && event.error.errorMessage;
    if (key && message && message.includes(key)) {
      yield { ...event, error: { ...event.error, errorMessage: message.replaceAll(key, "[redacted]") } };
    } else {
      yield event;
    }
  }
}

function appendText(messages, message) {
  if (!message || !["user", "assistant"].includes(message.role)) return;
  if (["error", "aborted"].includes(message.stopReason)) return;
  const text = typeof message.content === "string"
    ? message.content
    : message.content.filter((block) => block.type === "text").map((block) => block.text).join("\n");
  if (text) messages.push({ role: message.role, text });
}

/** One writer per Electron userData directory, owned by the main process's singleton. */
export async function openPiRuntime(userData, env = process.env) {
  const modelId = env.MIKE_PI_MODEL?.trim() || "gpt-4o-mini";
  const endpoint = providerEndpoint(env.MIKE_PI_BASE_URL?.trim());
  const keyEnv = endpoint === DEFAULT_ENDPOINT ? "OPENAI_API_KEY" : "MIKE_PI_API_KEY";
  let key = env[keyEnv]?.trim() || "";
  const provider = openaiProvider();
  const models = createModels();
  models.setProvider({
    ...provider,
    auth: {
      apiKey: {
        name: "OpenAI API key",
        async resolve() {
          if (key && endpoint) return { auth: { apiKey: key, baseUrl: endpoint } };
        },
      },
    },
    streamSimple(model, transcript, options) {
      return lazyStream(model, async () => redactKeyFromErrors(
        provider.streamSimple(model, transcript, options), options.apiKey,
      ), undefined, options.signal);
    },
  });
  const model = models.getModel(provider.id, modelId);
  const directory = path.join(userData, "pi");
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const storage = await openNodeJsonlStorage(directory, context, { fsync: true });
  const harness = await Harness.open(storage, {
    models,
    registry: createRegistry(),
    settings: { stream: { timeoutMs: 120_000, maxRetries: 0 } },
  }, context);
  const agent = {
    instructions: "You are Mike, a legal assistant. Work from the conversation and identify information you need from the user.",
    model: model ? { provider: provider.id, modelId } : undefined,
  };
  let recoveryNotice = null;
  try {
    await harness.root(context, { agent });
    // All chats share one scheduler and this process uses exactly one endpoint.
    // A submit starts the scheduler too, including work left by a prior launch.
    // Bind that work to its recipient before any operation can start it.
    const pending = await harness.inspect(context);
    if (pending.tasks.length || pending.submissions.length) {
      const index = await harness.snapshot(ChatIndex, context);
      if (index?.lastEndpoint !== endpoint) {
        recoveryNotice = index?.lastEndpoint === DEFAULT_ENDPOINT
          ? "An interrupted reply was addressed to OpenAI. Remove MIKE_PI_BASE_URL and restart Mike to resume."
          : `An interrupted reply was addressed to ${index?.lastEndpoint || "a different endpoint"}. Restore the original MIKE_PI_BASE_URL and restart Mike to resume.`;
      }
    }
    // A GUI-entered key lasts for one process. Keep an interrupted request
    // paused until its credentials are available again.
    if (model && endpoint && key && !recoveryNotice) harness.resume();
  } catch (error) {
    await harness.close(context);
    throw error;
  }

  async function state() {
    // Snapshot the transcript and current turn on the same transaction line so
    // a poll can't return "idle" with the answer still missing.
    return harness.commit(async (tx) => {
      const index = await tx.doc(ChatIndex);
      const chatId = index.selected;
      const live = await tx.doc(LiveDoc, chatId);
      const messages = [];
      const query = { conversationId: chatId, order: "ascending" };
      let cursor;
      do {
        const page = await tx.scanEntries(query, 200, cursor);
        for (const entry of page.items) {
          if (UserEntry.is(entry) || AssistantEntry.is(entry)) appendText(messages, entry.model?.[0]);
        }
        cursor = page.next;
      } while (cursor);
      if (!live.generation?.retry) appendText(messages, live.generation?.message);

      const ready = Boolean(model && endpoint && key && !recoveryNotice);
      let notice = null;
      if (recoveryNotice) notice = recoveryNotice;
      else if (!endpoint) notice = "Set MIKE_PI_BASE_URL to a loopback URL or remove it, then restart Mike.";
      else if (!model) notice = "Choose a supported OpenAI chat model in MIKE_PI_MODEL, then restart Mike.";
      else if (!key && live.run) notice = "Enter your API key to resume the interrupted reply.";
      else if (live.generation?.retry) notice = "The provider is temporarily unavailable. Mike is retrying.";
      else if (live.runFailure && !live.run) notice = "Mike could not complete the last reply. Check your API key and connection, then send your message again.";
      return {
        chatId,
        chats: index.chats.map(({ id, title }) => ({ id, title: title || "New chat" })).reverse(),
        messages, busy: Boolean(ready && live.run), ready, notice,
        model: model?.id ?? "Unavailable", provider: provider.name, keyEnv, endpoint: endpoint ?? "",
      };
    }, context);
  }

  return {
    state,
    async newChat() {
      await harness.createConversation({
        ownership: { kind: "ownerless" }, agent,
        init: async (tx, id) => {
          const index = await tx.doc(ChatIndex);
          index.chats.push({ id, title: "" });
          index.selected = id;
        },
      }, context);
      return state();
    },
    async selectChat(id) {
      await harness.commit(async (tx) => {
        const index = await tx.doc(ChatIndex);
        if (!index.chats.some((chat) => chat.id === id)) throw new PiInputError("Choose an existing chat.");
        index.selected = id;
      }, context);
      return state();
    },
    async setKey(value) {
      if (typeof value !== "string" || !/^[\x21-\x7e]{1,4096}$/.test(value.trim())) {
        throw new PiInputError("Enter a valid API key.");
      }
      key = value.trim();
      if (model && endpoint && !recoveryNotice) harness.resume();
      return state();
    },
    async send(input) {
      if (recoveryNotice) throw new PiInputError(recoveryNotice);
      if (!model || !endpoint) throw new PiInputError("Check the model and endpoint configuration.");
      if (!key) throw new PiInputError("Enter your API key to send a message.");
      if (typeof input?.text !== "string" || !input.text.trim() || input.text.length > 32_000) {
        throw new PiInputError("Enter a message of up to 32,000 characters.");
      }
      if (typeof input.requestId !== "string" || !REQUEST_ID.test(input.requestId)) {
        throw new PiInputError("The message could not be identified. Try sending it again.");
      }
      const chat = Number.isSafeInteger(input.chatId) && input.chatId > 0 && await harness.conversation(input.chatId, context);
      if (!chat) throw new PiInputError("Choose an existing chat.");
      const text = input.text.trim();
      try {
        await chat.commit(async (tx) => {
          // Check selection, admit the input and label its chat atomically. A retry
          // from a page displaying a different matter must never send there.
          const index = await tx.doc(ChatIndex);
          if (index.selected !== chat.id) throw new PiInputError("Open the original chat to send this message.");
          await configure(tx, chat.id, { model: agent.model });
          await chat.admit(tx, { type: "input", content: text, requestId: input.requestId, whenBusy: "reject" });
          index.lastEndpoint = endpoint;
          const item = index.chats.find((item) => item.id === chat.id);
          if (!item.title) item.title = Array.from(text.replace(/\s+/g, " ")).slice(0, 72).join("");
        }, context);
      } catch (error) {
        if (error instanceof ConversationBusy) throw new PiInputError("Wait for the current reply before sending another message.");
        throw error;
      }
      return state();
    },
    async close() {
      try {
        await harness.close(context);
      } finally {
        key = "";
      }
    },
  };
}
