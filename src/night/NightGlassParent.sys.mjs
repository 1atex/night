import {PrivateBrowsingUtils} from "resource://gre/modules/PrivateBrowsingUtils.sys.mjs";

import {matchesSite,parseSiteRules} from "resource:///modules/night/MemoryPolicy.mjs";

const HOME = "night.ui.glass-home";
const VIDEO = "night.ui.glass-youtube";
const SITES = "night.ui.glass-sites";
const EXCLUSIONS = "night.ui.glass-exceptions";
const PREFS = [HOME,VIDEO,SITES,EXCLUSIONS];
const MICA = "widget.windows.mica";
const BACKDROP = "widget.windows.mica.toplevel-backdrop";
const EVENTS = ["TabSelect", "fullscreenchange", "TabSplitViewActivate", "TabSplitViewDeactivate"];
const MEDIA = "(-moz-windows-mica) and (prefers-reduced-transparency: no-preference) and (forced-colors: none)";
let original;

function updateBackdrop() {
  const branch = Services.prefs.getDefaultBranch("");
  const enabled = [HOME, VIDEO, SITES].some(pref=>Services.prefs.getBoolPref(pref, false));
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
  if (!(uri?.schemeIs("https") || uri?.schemeIs("http")) || uri.userPass) return null;
  if (["youtube.com", "www.youtube.com"].includes(uri.asciiHost))
    return uri.schemeIs("https") && uri.port === -1 && !uri.filePath.startsWith("/embed/") ? "youtube" : null;
  return "site";
}

export class NightGlassParent extends JSWindowActorParent {}

export class NightGlass {
  #window;
  #media;
  #active;
  #progress;
  #excluded = [];
  #startup;

  constructor(window, media = window.matchMedia(MEDIA)) {
    this.#window = window;
    this.#media = media;
    this.#media.addEventListener("change", this);
    for (const event of EVENTS) window.addEventListener(event, this);
    this.#progress = {
      onLocationChange: progress => { if (progress?.isTopLevel) this.refresh(); },
      onStateChange: (progress,request,flags) => {
        if (progress?.isTopLevel && flags & Ci.nsIWebProgressListener.STATE_STOP && flags & Ci.nsIWebProgressListener.STATE_IS_WINDOW) this.refresh();
      },
    };
    window.gBrowser.addProgressListener(this.#progress);
    for (const pref of PREFS) Services.prefs.addObserver(pref, this);
    if (window.document.documentElement.hasAttribute("night-starting")) {
      this.#startup = window.requestAnimationFrame(() => {
        this.#startup = window.requestAnimationFrame(() => {
          this.#startup = null;
          this.observe();
        });
      });
    } else this.observe();
  }

  observe() {
    if (this.#startup) return;
    try { this.#excluded = parseSiteRules(Services.prefs.getStringPref(EXCLUSIONS, "")); }
    catch { this.#excluded = null; }
    updateBackdrop();
    this.refresh();
  }

  handleEvent() { this.refresh(); }

  refresh() {
    const win = this.#window;
    if (this.#startup || !original || !this.#media.matches || win.document.fullscreenElement ||
        Services.prefs.getIntPref(BACKDROP, 0) !== 2 ||
        PrivateBrowsingUtils.isWindowPrivate(win) || win.gBrowser.selectedTab?.splitview) {
      this.#clear();
      return;
    }
    const browser = win.gBrowser.selectedBrowser;
    const page = glassPage(browser?.currentURI);
    const pref = page === "home" ? HOME : page === "youtube" ? VIDEO : SITES;
    if (!page || !Services.prefs.getBoolPref(pref, false) ||
        (page !== "home" && (!this.#excluded || matchesSite(browser.currentURI.spec,this.#excluded)))) {
      this.#clear();
      return;
    }
    const global = browser.browsingContext?.currentWindowGlobal;
    if (!global?.isCurrentGlobal || glassPage(global.documentURI) !== page ||
        (page !== "home" && global.documentURI.prePath !== browser.currentURI.prePath)) {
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
    if (this.#startup) this.#window.cancelAnimationFrame(this.#startup);
    this.#clear();
    for (const pref of PREFS) Services.prefs.removeObserver(pref, this);
    this.#media.removeEventListener("change", this);
    for (const event of EVENTS) this.#window.removeEventListener(event, this);
    this.#window.gBrowser.removeProgressListener(this.#progress);
  }
}
