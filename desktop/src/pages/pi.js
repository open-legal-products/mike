"use strict";

const byId = (id) => document.getElementById(id);
const pi = window.mikeDesktop.pi;
const messages = byId("messages");
const transcript = byId("transcript");
const promptBox = byId("prompt");
const keyBox = byId("key");
const settings = byId("settings");
const send = byId("send");
const status = byId("status");
const refresh = byId("refresh");
const historyDialog = byId("history-dialog");
const drafts = new Map();

let state;
let pendingDraft;
let working = false;
let refreshing = false;
let poll;
let selectionVersion = 0;

function updateControls() {
  promptBox.disabled = !state?.ready || working;
  send.disabled = promptBox.disabled || refreshing || state.busy || !promptBox.value.trim();
  keyBox.disabled = working || Boolean(state?.busy);
  byId("use-key").disabled = keyBox.disabled || refreshing || !keyBox.value.trim();
  refresh.disabled = working || refreshing;
  byId("new-chat").disabled = !state || working;
  byId("history").disabled = !state || working;
}

function renderMessages(next, switched) {
  const previous = !switched && state ? state.messages : [];
  const followsTail = switched || !state || transcript.scrollHeight - transcript.clientHeight - transcript.scrollTop < 50;
  // Only replace the changed tail, so a streamed reply preserves selection
  // and screen-reader position in earlier messages.
  let kept = 0;
  while (kept < previous.length && kept < next.length &&
      previous[kept].role === next[kept].role && previous[kept].text === next[kept].text) kept++;
  while (messages.childElementCount > kept) messages.lastElementChild.remove();
  for (const msg of next.slice(kept)) {
    const item = document.createElement("li");
    item.className = msg.role === "user" ? "user" : "assistant";
    const speaker = document.createElement("span");
    speaker.className = "speaker";
    speaker.textContent = msg.role === "user" ? "You" : "Mike";
    const body = document.createElement("p");
    body.className = "message";
    body.textContent = msg.text;
    item.append(speaker, body);
    messages.append(item);
  }
  byId("empty").hidden = next.length !== 0;
  if (followsTail) transcript.scrollTop = transcript.scrollHeight;
}

function render(next) {
  const switched = state && state.chatId !== next.chatId;
  if (switched) {
    if (promptBox.value) drafts.set(state.chatId, { text: promptBox.value, pendingDraft });
    const draft = drafts.get(next.chatId);
    promptBox.value = draft?.text || "";
    pendingDraft = draft?.pendingDraft;
    drafts.delete(next.chatId);
  }
  renderMessages(next.messages, switched);
  const title = next.chats.find((chat) => chat.id === next.chatId)?.title || "Pi workspace";
  byId("chat-title").textContent = title;
  document.title = `${title} · Mike`;
  settings.hidden = false;
  if (!next.ready) settings.open = true;
  byId("model").textContent = `${next.provider} · ${next.model} · Model settings`;
  const destination = next.endpoint ? `Messages are sent to ${next.endpoint}.` : "";
  byId("privacy").textContent = `This conversation is saved on this device. ${destination}`.trim();
  byId("key-hint").textContent = `${destination} Enter a key for this session, or set ${next.keyEnv} before opening Mike.`.trim();
  status.textContent = next.notice || (next.busy ? "Mike is responding…" : "");
  state = next;
  refresh.hidden = true;
  updateControls();
  clearTimeout(poll);
  if (next.busy) poll = setTimeout(readState, 700);
}

function showError(message) {
  status.textContent = message;
  refresh.hidden = false;
}

async function readState() {
  const version = selectionVersion;
  clearTimeout(poll);
  refreshing = true;
  updateControls();
  try {
    const first = !state;
    const next = await pi.state();
    if (version !== selectionVersion) return;
    render(next);
    if (first && document.activeElement === document.body) {
      (state.ready ? promptBox : keyBox).focus();
    }
  } catch {
    if (version === selectionVersion) showError("Mike couldn’t open the conversation. Try loading it again.");
  } finally {
    if (version === selectionVersion) {
      refreshing = false;
      updateControls();
    }
  }
}

async function switchChat(id) {
  if (!state || working) return;
  if (historyDialog.open) historyDialog.close();
  if (id === state.chatId) return;
  // An older asynchronous poll must never put the previous chat back on screen.
  selectionVersion++;
  clearTimeout(poll);
  refreshing = false;
  working = true;
  updateControls();
  status.textContent = "Opening conversation…";
  try {
    render(await (id === undefined ? pi.newChat() : pi.selectChat(id)));
  } catch {
    showError("Mike couldn’t open that conversation. Reload to see the active chat.");
  } finally {
    working = false;
    updateControls();
    (state.ready ? promptBox : keyBox).focus();
  }
}

function openHistory() {
  if (!state || working || historyDialog.open) return;
  const list = byId("chat-list");
  list.replaceChildren();
  for (const chat of state.chats) {
    const item = document.createElement("li");
    const choice = document.createElement("button");
    choice.type = "button";
    choice.textContent = chat.title;
    if (chat.id === state.chatId) choice.setAttribute("aria-current", "true");
    choice.addEventListener("click", () => switchChat(chat.id));
    item.append(choice);
    list.append(item);
  }
  historyDialog.showModal();
  list.querySelector('[aria-current="true"]')?.focus();
}

byId("composer").addEventListener("submit", async (event) => {
  event.preventDefault();
  if (send.disabled) return;
  const text = promptBox.value.trim();
  // A lost IPC response can follow a committed input. Reusing the request ID
  // for an unchanged draft lets the harness acknowledge that same submission.
  if (pendingDraft?.text !== text) pendingDraft = { chatId: state.chatId, text, requestId: crypto.randomUUID() };
  working = true;
  updateControls();
  status.textContent = "Sending…";
  try {
    const next = await pi.send(pendingDraft);
    pendingDraft = undefined;
    promptBox.value = "";
    render(next);
  } catch {
    showError("Mike couldn’t confirm delivery. Reload the conversation or retry this message.");
  } finally {
    working = false;
    updateControls();
    if (!promptBox.disabled) promptBox.focus();
  }
});

byId("credentials").addEventListener("submit", async (event) => {
  event.preventDefault();
  if (byId("use-key").disabled) return;
  working = true;
  updateControls();
  status.textContent = "Applying key…";
  try {
    const result = pi.setKey(keyBox.value.trim());
    keyBox.value = "";
    render(await result);
    if (state.ready) settings.open = false;
  } catch {
    showError("Mike couldn’t apply this key. Check the key and try again.");
  } finally {
    keyBox.value = "";
    working = false;
    updateControls();
    (state?.ready ? promptBox : keyBox).focus();
  }
});

promptBox.addEventListener("input", updateControls);
keyBox.addEventListener("input", updateControls);
promptBox.addEventListener("keydown", (event) => {
  if (event.key === "Enter" && !event.shiftKey && !event.isComposing) {
    event.preventDefault();
    if (!send.disabled) byId("composer").requestSubmit();
  }
});
refresh.addEventListener("click", readState);
byId("new-chat").addEventListener("click", () => switchChat());
byId("history").addEventListener("click", openHistory);
byId("close-history").addEventListener("click", () => historyDialog.close());
pi.onMenuAction((action) => {
  if (action === "newChat") switchChat();
  if (action === "history") openHistory();
});
// With the workspace bundled the button returns to it; without, it is the
// way to a server the person runs.
window.mikeDesktop.localAvailable().then((available) => {
  if (available) byId("workspace").textContent = "Open workspace";
}).catch(() => {});
byId("workspace").addEventListener("click", () => {
  window.mikeDesktop.openWorkspaces().catch(() => {
    showError("Mike couldn’t open that. Try again.");
  });
});

readState();
