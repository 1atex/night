import { SessionStore } from "moz-src:///browser/components/sessionstore/SessionStore.sys.mjs";
import { getMozRemoteImageURL } from "moz-src:///toolkit/modules/FaviconUtils.sys.mjs";
import { validIcon } from "resource:///modules/night/WorkspaceModel.mjs";

const lazy = {};
ChromeUtils.defineESModuleGetters(lazy, {PlacesUtils: "resource://gre/modules/PlacesUtils.sys.mjs"});

const ICONS = "chrome://browser/content/night/icons/";
const GLOBE = ICONS + "globe.svg";
const CHATGPT = /^https:\/\/(?:(?:www\.)?chatgpt\.com|chat\.openai\.com)(?::443)?(?:[/?#]|$)/i;

const remembered = new WeakMap();
const WEB = /^https?:\/\//i;

export function tabURL(tab) {
  const url = tab.linkedBrowser.currentURI.spec;
  if (!tab.hasAttribute("pending") && !tab.hasAttribute("discarded")) return url;
  const lazy = SessionStore.getLazyTabValue(tab, "url");
  if (WEB.test(lazy)) return lazy;
  if (url !== "about:blank") return url;
  const typed = SessionStore.getLazyTabValue(tab, "userTypedValue");
  if (WEB.test(typed)) return typed;
  const page = SessionStore.getCustomTabValue(tab, "night-favicon-page");
  if (WEB.test(page) && localIcon(SessionStore.getCustomTabValue(tab, "night-favicon"))) return page;
  return remembered.get(tab)?.url || url;
}

function localIcon(source) {
  if (source?.startsWith("moz-remote-image:")) {
    try {
      const inner = new URL(source).searchParams.get("url");
      return inner?.startsWith("data:image/") ? source : null;
    } catch { return null; }
  }
  return source?.startsWith("data:image/") ? source : null;
}

export function tabIcon(tab, url) {
  const sleeping = tab.hasAttribute("pending") || tab.hasAttribute("discarded");
  const native = tab.getAttribute("image");
  let source;
  if (sleeping) {
    const saved = remembered.get(tab);
    source = localIcon(native) || (saved?.url === url ? saved.source : null);
    if (!source && SessionStore.getCustomTabValue(tab, "night-favicon-page") === url)
      source = localIcon(SessionStore.getCustomTabValue(tab, "night-favicon"));
    if (source?.startsWith("moz-remote-image:")) return source;
  } else {
    const current = tab.linkedBrowser.mIconURL;
    if (!current) {
      if (!tab.hasAttribute("busy") && url !== "about:blank") remembered.delete(tab);
      return null;
    }
    source = native?.startsWith("moz-remote-image:") ? native : current;
    const last = remembered.get(tab);
    if (WEB.test(url) && (last?.source !== source || last?.url !== url) && localIcon(source))
      remembered.set(tab, {url, source});
    if (source?.startsWith("moz-remote-image:")) return source;
  }
  return renderableIcon(source, tab);
}

function iconPixels(tab) {
  const view = tab.ownerDocument.defaultView;
  const size = tab.pinned ? 20 : view.document.documentElement.hasAttribute("night-rail") ? 19 : 16;
  return Math.ceil(size * view.devicePixelRatio);
}

function renderableIcon(source, tab) {
  if (!validIcon(source)) return null;
  if (/^data:image\/svg\+xml/i.test(source)) {
    const view = tab.ownerDocument.defaultView;
    return getMozRemoteImageURL(source, {
      size: iconPixels(tab),
      colorScheme: view.matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light",
    });
  }
  return source;
}

export function displayIcon(tab, url, internal) {
  if (internal) return ICONS + internal + ".svg";
  const source = tabIcon(tab, url);
  if (CHATGPT.test(url)) return "chrome://browser/content/night/sites/chatgpt.svg";
  if (source) return source;
  return /^https?:/.test(url) ? "page-icon:" + url : GLOBE;
}

export async function sleepingIcon(tab, container, url, label) {
  let host = "";
  try {
    const uri = Services.io.newURI(url);
    host = uri.asciiHost.replace(/^www\./, "");
    if (host) {
      const result = await lazy.PlacesUtils.favicons.getFaviconForPage(uri, iconPixels(tab));
      if (container.dataset.sleepURL !== url) return;
      const source = renderableIcon(result?.dataURI?.spec, tab);
      if (source) {
        const image = new tab.ownerDocument.defaultView.Image(16, 16);
        image.alt = "";
        image.src = source;
        await image.decode();
        if (container.dataset.sleepURL === url) container.replaceChildren(image);
        return;
      }
    }
  } catch {}
  if (container.dataset.sleepURL !== url) return;
  const name = host.split(".")[0] || label;
  const letters = name.replace(/[^\p{L}\p{N}]/gu, "").slice(0, 2).toLocaleUpperCase();
  if (letters) container.textContent = letters;
}

export function loadIcon(image, source) {
  image.referrerPolicy = "no-referrer";
  image.addEventListener("error", () => { image.src = GLOBE; }, {once: true});
  image.src = source;
  return image;
}
