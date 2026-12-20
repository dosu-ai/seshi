import { setToken } from "./api";
import { renderBrowse } from "./browse";
import { renderConversation } from "./conversation";
import { h, replace } from "./dom";
import { renderInsights } from "./insights";
import { renderList } from "./list";
import { renderSession, type Tab } from "./session";

const TOKEN_STORAGE_KEY = "seshi_explore_token";
const root = document.getElementById("app") as HTMLElement;
const params = new URLSearchParams(location.search);
const urlToken = params.get("token");
let token: string | null = urlToken;
if (urlToken) {
  try {
    sessionStorage.setItem(TOKEN_STORAGE_KEY, urlToken);
  } catch {}
} else {
  try {
    token = sessionStorage.getItem(TOKEN_STORAGE_KEY);
  } catch {}
}

let generation = 0;

function route(): void {
  const mine = ++generation;
  const isCurrent = () => mine === generation;
  let parts: string[];
  try {
    parts = location.hash
      .replace(/^#\/?/, "")
      .split("/")
      .map((p) => decodeURIComponent(p));
  } catch {
    parts = [];
  }
  const view =
    parts[0] === "insights"
      ? "insights"
      : parts[0] === "capture" || parts[0] === "s"
        ? "capture"
        : "sessions";
  for (const link of document.querySelectorAll<HTMLAnchorElement>("nav.views a")) {
    if (link.dataset.view === view) link.setAttribute("aria-current", "page");
    else link.removeAttribute("aria-current");
  }
  if (parts[0] === "insights") {
    renderInsights(root, isCurrent);
  } else if (parts[0] === "capture") {
    renderList(root, isCurrent);
  } else if (parts[0] === "o" && parts[1] && parts[2]) {
    renderConversation(root, { kind: "archive", owner: parts[1], archiveId: parts[2] }, isCurrent);
  } else if (parts[0] === "c" && parts[1] && parts[2]) {
    renderConversation(
      root,
      {
        kind: "session",
        agent: parts[1],
        sessionId: parts[2],
        ...(parts[3] ? { owner: parts[3] } : {}),
      },
      isCurrent,
    );
  } else if (parts[0] === "s" && parts[1] && parts[2]) {
    const tab = (
      ["records", "timeline", "raw"].includes(parts[3] ?? "") ? parts[3] : "records"
    ) as Tab;
    renderSession(root, parts[1], parts[2], tab, isCurrent);
  } else {
    renderBrowse(root, isCurrent);
  }
  window.scrollTo(0, 0);
}

if (!token) {
  replace(
    root,
    h(
      "p",
      { role: "alert" },
      "This page needs the address `seshi explore` or `seshi local open` printed: it carries a token.",
    ),
  );
} else {
  setToken(token);
  if (urlToken) history.replaceState(null, "", `${location.pathname}${location.hash}`);
  window.addEventListener("hashchange", route);
  route();
}
