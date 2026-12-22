import {PrivateBrowsingUtils} from "resource://gre/modules/PrivateBrowsingUtils.sys.mjs";

const HOME = "night.ui.glass-home";
const VIDEO = "night.ui.glass-youtube";
const MICA = "widget.windows.mica";
const BACKDROP = "widget.windows.mica.toplevel-backdrop";
const EVENTS = ["TabSelect", "fullscreenchange", "TabSplitViewActivate", "TabSplitViewDeactivate"];
const MEDIA = "(-moz-windows-mica) and (prefers-reduced-transparency: no-preference) and (forced-colors: none)";
let original;

function updateBackdrop() {
  const branch = Services.prefs.getDefaultBranch("");
  const enabled = Services.prefs.getBoolPref(HOME, false) || Services.prefs.getBoolPref(VIDEO, false);
  if (enabled && !original) {
    original = [branch.getBoolPref(MICA, false), branch.getIntPref(BACKDROP, 0)];
    branch.setIntPref(BACKDROP, 2);
    branch.setBoolPref(MICA, true);
  } else if (!enabled && original) {
    branch.setBoolPref(MICA, original[0]);
    branch.setIntPref(BACKDROP, original[1]);
    original = null;
  }
}

export function glassPage(uri) {
  if (uri?.spec === "about:home" || uri?.spec === "about:newtab") return "home";
  if (uri?.schemeIs("https") && ["youtube.com", "www.youtube.com"].includes(uri.asciiHostPort)
      && !uri.userPass && !uri.filePath.startsWith("/embed/")) return "youtube";
  return null;
}

export class NightGlassParent extends JSWindowActorParent {
  receiveMessage(message) {
    if (message.name !== "NightGlass:Ready" || this.browsingContext.parent || !this.manager.isCurrentGlobal) return;
    const browser = this.browsingContext.top.embedderElement;
    const win = browser?.ownerDocument.defaultView;
    if (browser && win?.gBrowser?.selectedBrowser === browser) win.gNightBrowser?.shell?.glass?.refresh();
  }
}

export class NightGlass {
  #window;
  #media;
  #active;
  #progress;

  constructor(window, media = window.matchMedia(MEDIA)) {
    this.#window = window;
    this.#media = media;
    this.#media.addEventListener("change", this);
    for (const event of EVENTS) window.addEventListener(event, this);
    this.#progress = {onLocationChange: progress => {
      if (progress?.isTopLevel) this.refresh();
    }};
    window.gBrowser.addProgressListener(this.#progress);
    for (const pref of [HOME, VIDEO]) Services.prefs.addObserver(pref, this);
    this.observe();
  }

  observe() {
    updateBackdrop();
    this.refresh();
  }

  handleEvent() { this.refresh(); }

  refresh() {
    const win = this.#window;
    if (!original || !this.#media.matches || win.document.fullscreenElement ||
        Services.prefs.getIntPref(BACKDROP, 0) !== 2 ||
        PrivateBrowsingUtils.isWindowPrivate(win) || win.gBrowser.selectedTab?.splitview) {
      this.#clear();
      return;
    }
    const browser = win.gBrowser.selectedBrowser;
    const page = glassPage(browser?.currentURI);
    if (!page || !Services.prefs.getBoolPref(page === "home" ? HOME : VIDEO, false)) {
      this.#clear();
      return;
    }
    const global = browser.browsingContext?.currentWindowGlobal;
    if (!global?.isCurrentGlobal || glassPage(global.documentURI) !== page) {
      this.#clear();
      return;
    }
    if (this.#active?.global === global && this.#active.browser === browser) return;
    this.#clear();
    try {
      const actor = global.getActor("NightGlass");
      actor.sendAsyncMessage("NightGlass:Show", page);
      this.#active = {browser, global, actor, transparent: browser.hasAttribute("transparent")};
      browser.setAttribute("transparent", "true");
      win.document.documentElement.setAttribute("night-glass", page);
    } catch { this.#clear(); }
  }

  #clear() {
    if (!this.#active) return;
    const {browser, actor, transparent} = this.#active;
    this.#active = null;
    this.#window.document.documentElement.removeAttribute("night-glass");
    if (!transparent) browser.removeAttribute("transparent");
    try { actor.sendAsyncMessage("NightGlass:Hide"); } catch {}
  }

  destroy() {
    this.#clear();
    for (const pref of [HOME, VIDEO]) Services.prefs.removeObserver(pref, this);
    this.#media.removeEventListener("change", this);
    for (const event of EVENTS) this.#window.removeEventListener(event, this);
    this.#window.gBrowser.removeProgressListener(this.#progress);
  }
}
