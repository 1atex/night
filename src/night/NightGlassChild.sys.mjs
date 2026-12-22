import {glassColor} from "resource:///modules/night/GlassModel.mjs";

const BARS = ["body > header", ":is(#root,#app,#__next,#__nuxt) > header", "[role=banner]"];
const ROOTS = ["body", "#root", "#app", "#__next", "#__nuxt", "main", "[role=main]", ...BARS];

export class NightGlassChild extends JSWindowActorChild {
  #sheet = null;
  #observer;
  #frame;
  #media;
  #page;

  receiveMessage(message) {
    if (message.name === "NightGlass:Hide") {
      this.#clear();
      return;
    }
    if (message.name !== "NightGlass:Show" || this.#page) return;
    this.#page = message.data;
    const win = this.contentWindow;
    if (this.#page === "site") {
      this.#media = win.matchMedia("(prefers-color-scheme: dark)");
      this.#media.addEventListener("change", this);
      this.#observer = new win.MutationObserver(() => this.#schedule());
      if (this.document.readyState === "loading") win.addEventListener("DOMContentLoaded", this, {once:true});
    }
    this.#apply();
  }

  handleEvent() { this.#schedule(); }

  #schedule() {
    if (!this.#page || this.#frame) return;
    this.#frame = this.contentWindow.requestAnimationFrame(() => {
      this.#frame = null;
      this.#apply();
    });
  }

  #siteSheet() {
    const doc = this.document, win = this.contentWindow;
    const root = doc.documentElement;
    if (!root || !doc.body || doc.contentType !== "text/html") return null;
    const bg = node => win.getComputedStyle(node).backgroundColor;
    const style = node => win.getComputedStyle(node);
    const candidates = ROOTS.map(selector => [selector,doc.querySelector(selector)]).filter(([,el]) => el);
    const transparent = "rgba(0, 0, 0, 0)";
    const canvas = candidates.find(([selector,el]) => !BARS.includes(selector)
      && bg(el) !== transparent && el.clientWidth >= win.innerWidth * .6)?.[1] ?? root;
    const background = bg(canvas);
    const media = style(root).colorScheme;
    const dark = media === "dark" || media !== "light" && this.#media.matches;
    const color = glassColor(background, style(canvas === root ? doc.body : canvas).color, dark);
    const rules = [`:root:not(:fullscreen){background-color:${color}!important}`];
    for (const [selector,el] of candidates) {
      const bar = BARS.includes(selector);
      if ((!bar && bg(el) !== background) || style(el).backgroundImage !== "none" || el.clientWidth < win.innerWidth * .6) continue;
      const fill = bar ? glassColor(bg(el) === transparent ? background : bg(el), style(el).color, dark) : "transparent";
      rules.push(`:root:not(:fullscreen) ${selector}{background-color:${fill}!important;${bar ? "backdrop-filter:blur(16px)!important" : ""}}`);
    }
    this.#observer.disconnect();
    for (const node of new Set([root, doc.body, canvas, ...candidates.filter(([key]) => BARS.includes(key)).map(([,node]) => node)]))
      this.#observer.observe(node,{attributes:true,attributeFilter:["class","data-theme","data-color-mode","dark"]});
    return "data:text/css;charset=utf-8," + encodeURIComponent(rules.join("\n"));
  }

  #apply() {
    this.#remove();
    const sheet = this.#page === "site" ? this.#siteSheet() :
      "chrome://browser/content/night/" + (this.#page === "home" ? "glass-home.css" : "glass-youtube.css");
    if (!sheet) return;
    const utils = this.contentWindow.windowUtils;
    utils.loadSheetUsingURIString(sheet, utils.USER_SHEET);
    this.#sheet = sheet;
  }

  #remove() {
    if (!this.#sheet) return;
    const utils = this.contentWindow.windowUtils;
    utils.removeSheetUsingURIString(this.#sheet, utils.USER_SHEET);
    this.#sheet = null;
  }

  #clear() {
    this.#observer?.disconnect();
    this.#media?.removeEventListener("change", this);
    this.contentWindow.removeEventListener("DOMContentLoaded", this);
    if (this.#frame) this.contentWindow.cancelAnimationFrame(this.#frame);
    this.#page = this.#frame = this.#media = this.#observer = null;
    this.#remove();
  }
}
