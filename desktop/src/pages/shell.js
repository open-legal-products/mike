// Draws the window's top row from the state main.js sends, and sends back
// what the person does to it. It keeps no state of its own beyond a drag in
// progress: the tabs, their order and the one in front all live in main.js.

const shell = window.mikeShell;
const root = document.documentElement;
const tabList = document.getElementById("tabs");
const historyButtons = document.getElementById("history");
const back = document.getElementById("back");
const forward = document.getElementById("forward");
const newTab = document.getElementById("new-tab");
const menu = document.getElementById("menu");
const stage = document.getElementById("stage");
const stageSpinner = document.getElementById("stage-spinner");
const stageHeading = document.getElementById("stage-heading");
const stageDetail = document.getElementById("stage-detail");
const stageRetry = document.getElementById("stage-retry");

// Where the web app serves each icon a tab can show.
const ICON_PATHS = {
  chat: "/icons/features/chat.svg",
  ide: "/icons/features/ide-new.svg",
  project: "/icons/file-system/project-closed.svg",
  library: "/icons/features/library-new.svg",
  "tabular-review": "/icons/features/tabular-review.svg",
  skill: "/icons/features/skill.svg",
  playbook: "/icons/features/playbook.svg",
  history: "/icons/features/history.svg",
  settings: "/icons/settings.svg",
  document: "/icons/file-types/word.svg",
};

const DRAG_THRESHOLD = 5;
const CLOSE_ICON = '<svg viewBox="0 0 10 10" aria-hidden="true"><path d="M1.5 1.5l7 7M8.5 1.5l-7 7" /></svg>';

let state = null;
let drag = null;
const elements = new Map();

function tabElement(tab) {
  let element = elements.get(tab.id);
  if (element) return element;
  element = document.createElement("div");
  element.className = "tab";
  element.setAttribute("role", "presentation");
  element.dataset.id = String(tab.id);

  const select = document.createElement("button");
  select.type = "button";
  select.className = "tab-select";
  select.setAttribute("role", "tab");
  const title = document.createElement("span");
  title.className = "tab-title";
  select.append(title);

  const close = document.createElement("button");
  close.type = "button";
  close.className = "tab-close";
  close.tabIndex = -1;
  close.innerHTML = CLOSE_ICON;

  element.append(select, close);
  elements.set(tab.id, element);

  select.addEventListener("pointerdown", (event) => {
    if (event.button !== 0) return;
    shell.activateTab(tab.id);
    drag = { id: tab.id, element, startX: event.clientX, moved: false, pointerId: event.pointerId };
  });
  // A click with no pointer behind it is the keyboard's.
  select.addEventListener("click", (event) => {
    if (event.detail === 0) shell.activateTab(tab.id);
  });
  select.addEventListener("keydown", (event) => onTabKey(event, tab.id));
  element.addEventListener("auxclick", (event) => {
    if (event.button === 1) shell.closeTab(tab.id);
  });
  element.addEventListener("contextmenu", (event) => {
    event.preventDefault();
    shell.tabMenu(tab.id);
  });
  close.addEventListener("click", () => shell.closeTab(tab.id));
  return element;
}

function onTabKey(event, id) {
  const ids = state.tabs.map((tab) => tab.id);
  const at = ids.indexOf(id);
  let target = null;
  if (event.key === "ArrowRight") target = ids[(at + 1) % ids.length];
  else if (event.key === "ArrowLeft") target = ids[(at - 1 + ids.length) % ids.length];
  else if (event.key === "Home") target = ids[0];
  else if (event.key === "End") target = ids.at(-1);
  else if (event.key === "Delete" || event.key === "Backspace") {
    event.preventDefault();
    shell.closeTab(id);
    return;
  } else return;
  event.preventDefault();
  shell.activateTab(target, { keepRowFocus: true });
  elements.get(target)?.querySelector(".tab-select")?.focus();
}

function renderTab(tab) {
  const element = tabElement(tab);
  const active = tab.id === state.activeId;
  element.dataset.active = String(active);
  const select = element.querySelector(".tab-select");
  select.setAttribute("aria-selected", String(active));
  select.tabIndex = active ? 0 : -1;
  select.title = tab.title;
  select.setAttribute(
    "aria-label",
    tab.busy ? `${tab.title}, answer in progress` : tab.attention ? `${tab.title}, answer ready` : tab.title,
  );

  let leading = select.querySelector(".tab-icon, .tab-spinner");
  const wanted = tab.busy ? "tab-spinner" : "tab-icon";
  if (!leading || !leading.classList.contains(wanted)) {
    leading?.remove();
    leading = document.createElement(tab.busy ? "span" : "img");
    leading.className = wanted;
    if (!tab.busy) {
      leading.alt = "";
      leading.draggable = false;
    }
    select.prepend(leading);
  }
  if (!tab.busy) {
    const src = `${state.origin}${ICON_PATHS[tab.icon] ?? ICON_PATHS.chat}`;
    if (leading.getAttribute("src") !== src) leading.setAttribute("src", src);
  }
  select.querySelector(".tab-title").textContent = tab.title;

  let dot = element.querySelector(".tab-dot");
  if (tab.attention && !dot) {
    dot = document.createElement("span");
    dot.className = "tab-dot";
    element.insertBefore(dot, element.querySelector(".tab-close"));
  } else if (!tab.attention && dot) {
    dot.remove();
  }
  element.querySelector(".tab-close").setAttribute("aria-label", `Close ${tab.title}`);
  return element;
}

function render(next) {
  state = next;
  root.classList.toggle("dark", Boolean(state.dark));
  root.style.setProperty("--controls-start", `${state.controlsStart}px`);
  root.style.setProperty("--right-reserve", `${state.rightReserve}px`);
  menu.hidden = state.platform !== "win32";

  const showTabs = state.tabs.length > 0;
  historyButtons.hidden = !showTabs;
  newTab.hidden = !showTabs;
  back.disabled = !state.canGoBack;
  forward.disabled = !state.canGoForward;

  const wanted = new Set(state.tabs.map((tab) => tab.id));
  for (const [id, element] of elements) {
    if (wanted.has(id)) continue;
    element.remove();
    elements.delete(id);
  }
  state.tabs.forEach((tab, index) => {
    const element = renderTab(tab);
    if (tabList.children[index] !== element) tabList.insertBefore(element, tabList.children[index] ?? null);
  });

  // The page beside the sidebar starts at state.tabsStart; the tabs line up
  // with it unless Back and Forward are already past that point.
  const controlsEnd = showTabs ? historyButtons.getBoundingClientRect().right : 0;
  root.style.setProperty("--tabs-start", `${Math.round(state.tabsStart - controlsEnd)}px`);
  if (!drag?.moved) elements.get(state.activeId)?.scrollIntoView({ block: "nearest", inline: "nearest" });

  const stageState = state.stage;
  stage.hidden = !stageState;
  if (stageState) {
    stageSpinner.hidden = stageState.kind !== "starting";
    stageHeading.textContent = stageState.heading;
    stageDetail.textContent = stageState.detail ?? "";
    stageRetry.hidden = !stageState.retry;
  }
}

// Dragging a tab along the row reorders it when it is let go.
window.addEventListener("pointermove", (event) => {
  if (!drag || event.pointerId !== drag.pointerId) return;
  const offset = event.clientX - drag.startX;
  if (!drag.moved && Math.abs(offset) < DRAG_THRESHOLD) return;
  if (!drag.moved) {
    drag.moved = true;
    drag.element.dataset.dragging = "true";
  }
  drag.element.style.transform = `translateX(${offset}px)`;
});

function endDrag(event, commit) {
  if (!drag || (event && event.pointerId !== drag.pointerId)) return;
  const { element, id, moved } = drag;
  drag = null;
  if (!moved) return;
  const rect = element.getBoundingClientRect();
  const centre = rect.left + rect.width / 2;
  element.style.transform = "";
  delete element.dataset.dragging;
  if (!commit) return;
  let index = 0;
  for (const [otherId, other] of elements) {
    if (otherId === id) continue;
    const box = other.getBoundingClientRect();
    if (box.left + box.width / 2 < centre) index += 1;
  }
  shell.moveTab(id, index);
}

window.addEventListener("pointerup", (event) => endDrag(event, true));
window.addEventListener("pointercancel", (event) => endDrag(event, false));
window.addEventListener("blur", () => endDrag(null, false));

back.addEventListener("click", () => shell.goHistory(-1));
forward.addEventListener("click", () => shell.goHistory(1));
newTab.addEventListener("click", () => shell.newTab());
menu.addEventListener("click", () => {
  const box = menu.getBoundingClientRect();
  shell.appMenu({ x: Math.round(box.left), y: Math.round(box.bottom) });
});
stageRetry.addEventListener("click", () => shell.retry());
window.addEventListener("resize", () => state && render(state));

shell.onState(render);
void shell.ready().then((initial) => initial && render(initial));
