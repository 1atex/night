import { SessionStore } from "moz-src:///browser/components/sessionstore/SessionStore.sys.mjs";
import { getMozRemoteImageURL } from "moz-src:///toolkit/modules/FaviconUtils.sys.mjs";
import { validIcon } from "resource:///modules/night/WorkspaceModel.mjs";

const ICONS = "chrome://browser/content/night/icons/";
const GLOBE = ICONS + "globe.svg";

export function tabIcon(tab, url) {
  const sleeping = tab.hasAttribute("pending") || tab.hasAttribute("discarded");
  const native = tab.getAttribute("image");
  let source = native;
  if (sleeping) {
    if (native?.startsWith("moz-remote-image:")) return native;
    if (!source && SessionStore.getCustomTabValue(tab, "night-favicon-page") === url)
      source = SessionStore.getCustomTabValue(tab, "night-favicon");
  } else {
    const current = tab.linkedBrowser.mIconURL;
    if (!current) return null;
    if (native?.startsWith("moz-remote-image:")) return native;
    source = current;
  }
  if (!validIcon(source)) return null;
  if (/^data:image\/svg\+xml/i.test(source)) {
    const view = tab.ownerDocument.defaultView;
    return getMozRemoteImageURL(source, {
      size: Math.floor(16 * view.devicePixelRatio),
      colorScheme: view.matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light",
    });
  }
  return source;
}

export function displayIcon(tab, url, internal) {
  if (internal) return ICONS + internal + ".svg";
  const source = tabIcon(tab, url);
  if (source) return source;
  return /^https?:/.test(url) ? "page-icon:" + url : GLOBE;
}

export function loadIcon(image, source) {
  image.referrerPolicy = "no-referrer";
  image.addEventListener("error", () => { image.src = GLOBE; }, {once: true});
  image.src = source;
  return image;
}
