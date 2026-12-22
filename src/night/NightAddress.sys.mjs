import {matchesSite, parseSiteRules} from "resource:///modules/night/MemoryPolicy.mjs";
import { displayIcon, loadIcon } from "resource:///modules/night/NightFavicon.sys.mjs";
import {internalPage} from "resource:///modules/night/InternalPages.mjs";

const ICONS = "chrome://browser/content/night/icons/";

function docIcon(doc) {
  const image = doc.createElementNS("http://www.w3.org/1999/xhtml", "img");
  image.id = "night-address-icon";
  image.alt = "";
  image.setAttribute("aria-hidden", "true");
  return image;
}

export class NightAddress {
  #window;
  #icon;
  #source = "";
  #bar;
  #label;
  #animation = null;
  #closing = false;
  #timer = null;
  #progress;
  #actions;
  #popup;

  #motion() {
    return Services.prefs.getBoolPref("night.ui.animations", true) && !this.#window.matchMedia("(prefers-reduced-motion: reduce)").matches &&
      this.#window.document.documentElement.getAttribute("data-island-motion") !== "false";
  }

  #expand() {
    this.#window.clearTimeout(this.#timer);
    this.#bar.setAttribute("night-address-editing", "true");
    if (!this.#window.document.documentElement.hasAttribute("night-sidebar-navigation")) return;
    if (this.#bar.hasAttribute("night-address-expanded") && !this.#closing) return;
    this.#closing = false;
    this.#animation?.cancel();
    this.#bar.setAttribute("night-address-expanded", "true");
    if (this.#motion()) this.#animation = this.#bar.animate(
      [{transform: "translateY(-9px) scale(.985)", opacity: .35}, {transform: "none", opacity: 1}],
      {duration: 155, easing: "cubic-bezier(.16,1,.3,1)"},
    );
  }

  #collapse() {
    this.#window.clearTimeout(this.#timer);
    if (this.#closing) return;
    this.#animation?.cancel();
    const finish = () => {
      this.#closing = false;
      this.#bar.removeAttribute("night-address-editing");
      this.#bar.removeAttribute("night-address-expanded");
    };
    if (!this.#bar.hasAttribute("night-address-expanded") || !this.#motion()) { finish(); return; }
    this.#closing = true;
    this.#animation = this.#bar.animate(
      [{opacity: 1}, {transform: "translateY(-5px)", opacity: 0}],
      {duration: 100, easing: "ease-in"},
    );
    this.#animation.onfinish = finish;
  }

  constructor(window) {
    this.#window = window;
    const doc = window.document;
    this.#icon = docIcon(doc);
    this.#bar = doc.getElementById("urlbar");
    for (const type of ["pointerdown", "input", "focusin", "focusout"]) this.#bar.addEventListener(type, this);
    window.addEventListener("keydown", this, true);
    const input = doc.querySelector("#urlbar .urlbar-input-box");
    this.#label = doc.createElementNS("http://www.w3.org/1999/xhtml", "span");
    this.#label.id = "night-address-page";
    this.#label.setAttribute("aria-hidden", "true");
    input.before(this.#icon);
    input.append(this.#label);
    this.#actions = doc.createXULElement("toolbarbutton");
    this.#actions.id = "night-page-actions";
    this.#actions.className = "urlbar-icon";
    this.#actions.setAttribute("tooltiptext", "Действия со страницей");
    this.#actions.setAttribute("aria-label", "Действия со страницей");
    this.#actions.setAttribute("aria-haspopup", "dialog");
    this.#actions.addEventListener("command", () => this.#showActions());
    doc.getElementById("page-action-buttons").append(this.#actions);
    this.#popup = doc.createXULElement("panel");
    this.#popup.id = "night-page-menu";
    this.#popup.setAttribute("type", "arrow");
    this.#popup.setAttribute("role", "dialog");
    this.#popup.setAttribute("aria-label", "Действия со страницей");
    doc.getElementById("mainPopupSet").append(this.#popup);
    this.#popup.addEventListener("popuphidden", () => {
      this.#actions.setAttribute("aria-expanded", "false");
      this.#popup.replaceChildren();
    });
    for (const event of ["TabSelect", "TabAttrModified", "SSTabRestored"])
      window.gBrowser.tabContainer.addEventListener(event, this);
    this.#progress = {
      onLocationChange: progress => {
        if (progress?.isTopLevel) this.update();
      },
    };
    window.gBrowser.addProgressListener(this.#progress);
    this.update();
  }

  handleEvent(event) {
    if (event.type === "keydown") {
      const key = ({KeyK: "k", KeyL: "l", KeyD: "d"})[event.code] ?? event.key.toLowerCase();
      if (((event.ctrlKey || event.metaKey) && ["l", "k"].includes(key)) ||
          (event.altKey && key === "d") || event.key === "F6") {
        if (this.#window.document.documentElement.hasAttribute("night-sidebar-navigation"))
          this.#window.gNightBrowser.shell.edge.show();
        this.#bar.setAttribute("night-address-editing", "true");
        this.#timer = this.#window.setTimeout(() => { if (this.#window.gURLBar.focused) this.#expand(); }, 0);
      }
      if (event.key === "Escape" && !event.isComposing && this.#bar.contains(this.#window.document.activeElement)) {
        event.preventDefault(); event.stopPropagation();
        this.#window.gURLBar.handleRevert();
        this.#window.gURLBar.view.close();
        this.#window.gBrowser.selectedBrowser.focus();
        this.#collapse();
      }
    } else if (event.type === "focusin") {
      if (this.#bar.hasAttribute("night-address-editing")) this.#expand();
    } else if (["pointerdown", "input"].includes(event.type)) {
      if (event.target.closest?.("#page-action-buttons, #identity-box, #trust-icon-container, #identity-permission-box, .searchmode-switcher")) return;
      this.#expand();
    } else if (event.type === "focusout") {
      if (!this.#bar.contains(event.relatedTarget)) {
        this.#timer = this.#window.setTimeout(() => {
          if (!this.#bar.contains(this.#window.document.activeElement)) this.#collapse();
        }, 0);
      }
    } else if (event.type === "TabSelect" || event.target === this.#window.gBrowser.selectedTab) {
      if (event.type === "TabSelect") this.#collapse();
      this.update();
    }
  }

  #showActions() {
    if (this.#popup.state !== "closed") { this.#popup.hidePopup(); return; }
    const w = this.#window, doc = w.document;
    const body = doc.createElementNS("http://www.w3.org/1999/xhtml", "div");
    body.className = "night-menu-body";
    const add = (icon, label, action) => {
      const button = doc.createElementNS("http://www.w3.org/1999/xhtml", "button");
      button.type = "button";
      const glyph = doc.createElementNS("http://www.w3.org/1999/xhtml", "span");
      glyph.className = "night-menu-icon";
      glyph.style.setProperty("--menu-icon", "url(" + ICONS + icon + ".svg)");
      button.append(glyph, label);
      button.addEventListener("click", event => { this.#popup.hidePopup(); action(event); });
      body.append(button);
    };
    add("shield", "Разрешения сайта", event => {
      w.gPermissionPanel.setAnchor(this.#actions, "bottomright topright");
      w.gPermissionPanel.openPopup(event);
      doc.getElementById("permission-popup")?.addEventListener("popuphidden", () => w.gPermissionPanel.setAnchor(null, "bottomleft topleft"), {once: true});
    });
    add("bookmark", doc.getElementById("star-button").hasAttribute("starred") ? "Изменить закладку" : "Добавить в закладки", () => w.gNightBrowser.shell.quick.show("edit"));
    const zoom = Math.round(w.ZoomManager.zoom * 100);
    add("search", `Масштаб ${zoom}% · сбросить`, () => doc.getElementById("cmd_fullZoomReset").doCommand());
    add("globe", "Информация о странице", () => w.BrowserCommands.pageInfo());
    const uri = w.gBrowser.selectedBrowser.currentURI;
    if (Services.appinfo.OS === "WINNT" && /^https?:/.test(uri.spec)) {
      const {glassPage} = ChromeUtils.importESModule("resource:///modules/night/NightGlassParent.sys.mjs");
      const page = glassPage(uri);
      if (page && Services.prefs.getBoolPref(page === "youtube" ? "night.ui.glass-youtube" : "night.ui.glass-sites", false)) {
        const pref = "night.ui.glass-exceptions";
        const host = uri.asciiHost.replace(/\.$/, "");
        const rules = parseSiteRules(Services.prefs.getStringPref(pref, ""));
        const excluded = matchesSite(uri.spec, rules);
        if (excluded && matchesSite(uri.spec, rules.filter(rule => rule !== host))) {
          add("window", "Исключения размытия", () => w.openPreferences("appearance"));
        } else {
          add("window", excluded ? "Вернуть размытие сайта" : "Без размытия на этом сайте", () => {
            const next = excluded ? rules.filter(rule => rule !== host) : [...rules, host];
            Services.prefs.setStringPref(pref, next.join(" "));
          });
        }
      }
    }
    this.#popup.replaceChildren(body);
    this.#actions.setAttribute("aria-expanded", "true");
    this.#popup.openPopup(this.#actions, "bottomright topright");
  }

  update() {
    const tab = this.#window.gBrowser.selectedTab;
    const uri = tab.linkedBrowser.currentURI;
    const url = uri.spec;
    const home = /^(?:about:home|about:newtab)(?:[?#]|$)/.test(url);
    const internal = home ? ["Поиск", "search"] : internalPage(url);
    this.#bar.toggleAttribute("night-home-search", home);
    const domain = uri.schemeIs("https") && !uri.userPass ? uri.asciiHostPort : "";
    this.#bar.toggleAttribute("night-domain", !!domain);
    const page = url === "chrome://browser/content/night/welcome.xhtml" ? "Первый запуск" : internal?.[0] ?? domain;
    if (this.#label.textContent !== page) this.#label.textContent = page;
    this.#bar.toggleAttribute("night-internal-page", !!page && !domain);
    const source = displayIcon(tab, url, internal?.[1] ?? (url === "about:blank" ? "search" : null));
    if (source !== this.#source) {
      this.#source = source;
      const next = docIcon(this.#window.document);
      this.#icon.replaceWith(loadIcon(next, source));
      this.#icon = next;
    }
  }

  destroy() {
    this.#window.clearTimeout(this.#timer);
    this.#animation?.cancel();
    this.#bar.removeAttribute("night-address-expanded");
    for (const event of ["TabSelect", "TabAttrModified", "SSTabRestored"])
      this.#window.gBrowser.tabContainer.removeEventListener(event, this);
    for (const type of ["pointerdown", "input", "focusin", "focusout"]) this.#bar.removeEventListener(type, this);
    this.#window.removeEventListener("keydown", this, true);
    this.#window.gBrowser.removeProgressListener(this.#progress);
    this.#bar.removeAttribute("night-domain");
    this.#icon.remove();
    this.#label.remove();
    this.#popup.remove();
    this.#actions.remove();
    this.#bar.removeAttribute("night-internal-page");
    this.#bar.removeAttribute("night-home-search");
  }
}
