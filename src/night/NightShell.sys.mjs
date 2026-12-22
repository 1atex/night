import {loadingPage} from "resource:///modules/night/NightLoading.sys.mjs";
import {NightQuickOpen} from "resource:///modules/night/NightQuickOpen.sys.mjs";
import {NightEdge} from "resource:///modules/night/NightEdge.sys.mjs";
import {NightTogether} from 'resource:///modules/night/NightTogether.sys.mjs';
import { NightWorkspaces } from "resource:///modules/night/NightWorkspaces.sys.mjs";
import {PrivateBrowsingUtils} from "resource://gre/modules/PrivateBrowsingUtils.sys.mjs";
import {NightIsland} from "resource:///modules/night/NightIsland.sys.mjs";
import {NightIslandView} from "resource:///modules/night/NightIslandView.sys.mjs";
import { NightToolbar } from "resource:///modules/night/NightToolbar.sys.mjs";

import { SessionStore } from "moz-src:///browser/components/sessionstore/SessionStore.sys.mjs";
import { displayIcon, loadIcon, tabURL, sleepingIcon } from "resource:///modules/night/NightFavicon.sys.mjs";
import {internalPage} from "resource:///modules/night/InternalPages.mjs";
import {NightTogetherView} from "resource:///modules/night/NightTogetherView.sys.mjs";
import {NightProfilesView} from "resource:///modules/night/NightProfilesView.sys.mjs";

const SPACE_ICONS = new Map([
  ["", ["space", "Слои"]], ["🌙", ["moon", "Луна"]], ["💻", ["code", "Код"]], ["🧪", ["flask", "Лаборатория"]],
  ["🎮", ["game", "Игры"]], ["🎧", ["headphones", "Музыка"]], ["📚", ["book", "Чтение"]], ["💼", ["case", "Работа"]],
  ["🏠", ["house", "Дом"]], ["🦊", ["fox", "Лиса"]], ["🐇", ["rabbit", "Кролик"]], ["⚡", ["flash", "Молния"]],
  ["🎬", ["film", "Фильмы"]], ["🛰️", ["orbit", "Орбита"]], ["🛠️", ["settings", "Инструменты"]], ["✨", ["spark", "Искра"]],
]);
const spaceIcon = item => (SPACE_ICONS.get(item.emoji) ?? SPACE_ICONS.get(""))[0];
const XHTML = "http://www.w3.org/1999/xhtml";
const setText = (node, value) => { if (node.textContent !== value) node.textContent = value; };
const setAttribute = (node, name, value) => { if (node.getAttribute(name) !== value) node.setAttribute(name, value); };
const ROW_ATTRIBUTES = new Set(["label", "image", "busy", "pending", "soundplaying", "muted", "undiscardable"]);
const EVENTS = [
  "TabOpen",
  "TabClose",
  "TabSelect",
  "TabAttrModified",
  "TabMove",
  "TabPinned",
  "TabUnpinned",
  "TabShow",
  "TabHide",
  "TabBrowserDiscarded",
  "SSTabRestored",
  "SplitViewCreated",
  "SplitViewRemoved",
  "NightWorkspacesChanged",
];

export class NightShell {
  #window;
  #island;
  #profiles;
  #together;
  #owner;
  #sidebar;
  #list;
  #pins;
  #tree;
  #folders = new Map();
  #folderVersion = null;
  #resize = null;
  #spaces;
  #menuAnchor;
  #status;
  #menu;
  #filter;
  #empty;
  #frame = null;
  #dragged = null;
  #rows = new Map();
  #renderedWorkspace = null;
  #dirtyTabs = new Set();
  #structureDirty = false;
  #revealSelection = true;
  workspaces;
  toolbar;

  constructor(window, owner) {
    this.#window = window;
    this.#owner = owner;
    this.workspaces = new NightWorkspaces(window);
    this.#build();
    this.toolbar = new NightToolbar(window);
    this.quick = new NightQuickOpen(window);
    this.edge = new NightEdge(window, this.#sidebar);
    if (Services.appinfo.OS === "WINNT") {
      const {NightGlass} = ChromeUtils.importESModule("resource:///modules/night/NightGlassParent.sys.mjs");
      this.glass = new NightGlass(window);
    }
    Services.prefs.addObserver("night.ui.", this);
    this.observe();
    for (const event of EVENTS) window.addEventListener(event, this);
    window.addEventListener("keydown", this, true);
    window.addEventListener("pointerdown", this, true);
    window.addEventListener("focusin", this, true);
    this.render();
  }

  #element(tag, text = "", attrs = {}) {
    const element = this.#window.document.createElementNS(XHTML, tag);
    element.textContent = text;
    for (const [key, value] of Object.entries(attrs))
      element.setAttribute(key, value);
    return element;
  }

  #button(text, title, action, attrs = {}) {
    const button = this.#element("button", text, {
      type: "button",
      title,
      "aria-label": title,
      ...attrs,
    });
    button.addEventListener("click", async (event) => {
      event.stopPropagation();
      try {
        await action(event);
      } catch (error) {
        this.#report(error.message);
      }
    });
    return button;
  }

  notify(message) { this.#report(message); }

  #report(message) {
    this.#status.textContent = message;
    this.#status.setAttribute("data-message", "true");
  }

  #prompt(title, current, callback) {
    const value = { value: current };
    if (Services.prompt.prompt(this.#window, "Рабочие области", title, value, null, {}))
      callback(value.value);
  }

  #build() {
    const doc = this.#window.document;
    this.#sidebar = this.#element("aside", "", {
      id: "night-sidebar",
      "aria-label": "Вкладки",
    });
    const heading = this.#element("header", "", { class: "night-sidebar-header" });
    heading.append(
      this.#button("Новая вкладка", "Новая вкладка · Ctrl+T", () => this.workspaces.newTab(), {
        id: "night-new-tab",
      }),
      this.#button("", "Найти вкладку · Alt+P", () => this.#searchTabs(), {
        id: "night-find-tab",
      }),
      this.#button("", "Только сайт · Alt+Shift+F", () => this.toolbar.toggleFocus(), {
        id: "night-focus-button",
        "aria-pressed": "false",
      }),
    );
    const workspace = this.#element("div", "", {
      class: "night-workspace-row",
    });
    this.#spaces = this.#element("div", "", {
      id: "night-spaces",
      role: "group",
      "aria-label": "Пространства",
    });
    workspace.append(
      this.#button("", "Свернуть пространство", () => this.workspaces.toggleCollapsed(), {
        id: "night-workspace-collapse", "aria-expanded": "true", "aria-controls": "night-folder-tree night-tab-list",
      }),
      this.#spaces,
      this.#button("", "Управление пространством", event => this.#workspaceMenu(event.currentTarget), {
        id: "night-space-options", "aria-haspopup": "menu",
      }),
    );
    this.#filter = this.#element("input", "", {
      id: "night-tab-search",
      type: "search",
      placeholder: "Найти вкладку  ·  Alt+P",
      "aria-label": "Найти вкладку",
    });
    this.#filter.addEventListener("input", () => this.render());
    this.#filter.addEventListener("keydown", event => {
      if (event.isComposing || !["ArrowDown", "Enter"].includes(event.key)) return;
      const match = this.#sidebar.querySelector(".night-tab-main");
      if (!match) return;
      event.preventDefault();
      if (event.key === "Enter") match.click();
      else match.focus();
    });
    this.#pins = this.#element("div", "", {
      id: "night-pinned-tabs",
      "aria-label": "Избранное во всех пространствах",
    });
    this.#tree = this.#element("div", "", {id: "night-folder-tree", "aria-label": "Папки и закрепления пространства"});
    this.#list = this.#element("div", "", {
      id: "night-tab-list",
      role: "tablist",
      "aria-orientation": "vertical",
      "aria-label": "Вкладки рабочей области",
    });
    this.#list.addEventListener("keydown", (event) => {
      const buttons = [...this.#list.querySelectorAll(".night-tab-main")];
      const index = buttons.indexOf(event.target);
      if (index < 0) return;
      if (["ArrowDown", "ArrowUp", "Home", "End"].includes(event.key)) {
        event.preventDefault();
        const next =
          event.key === "Home"
            ? 0
            : event.key === "End"
              ? buttons.length - 1
              : (index +
                  (event.key === "ArrowDown" ? 1 : -1) +
                  buttons.length) %
                buttons.length;
        buttons[next]?.focus();
      }
    });
    this.#empty = this.#element("div", "", { id: "night-tab-empty", hidden: "" });
    this.#empty.append(
      this.#element("p", "Вкладки не найдены"),
      this.#button("Сбросить поиск", "Сбросить поиск", () => {
        this.#filter.value = "";
        this.#filter.focus();
        this.render();
      }),
    );
    const footer = this.#element("footer");
    this.#together = new NightTogetherView(this.#window, footer);
    const actions = this.#element("div", "", { class: "night-footer-actions" });
    this.#profiles = new NightProfilesView(this.#window, actions);
    actions.append(
      this.#button("", "Разделить экран · Alt+S", () => this.split(), {
        id: "night-split-button",
      }),
      this.#button(
        "",
        "Запросы · Repeater и перехват",
        () => this.#owner.toggle("network"),
        { id: "night-network-button" },
      ),
      this.#button(
        "",
        "Управление памятью",
        () => this.#owner.toggle("memory"),
        { id: "night-tools-button" },
      ),
      this.#button(
        "",
        "Настройки браузера",
        () => this.#owner.openSettings("appearance"),
        { id: "night-settings-button" },
      ),
    );
    this.#status = this.#element("button", "", {
      type: "button",
      id: "night-memory-status",
      title: "Управление памятью",
    });
    this.#status.setAttribute("aria-live", "polite");
    this.#status.addEventListener("click", () => {this.#status.removeAttribute("data-message"); this.#owner.toggle("memory");});
    const islandTop = this.#element("div", "", {id: "night-island-top"});
    this.#island = new NightIslandView(this.#window, this.#owner, footer, islandTop);
    footer.append(actions, this.#status);
    if (!Services.prefs.getBoolPref("night.import.completed", false))
      footer.append(
        this.#button(
          "Импорт данных",
          "Перенести данные из другого браузера",
          () => this.#owner.openSettings("import"),
          { id: "night-import-button" },
        ),
      );
    const scroll = this.#element("div", "", {id: "night-tabs-scroll"});
    scroll.append(this.#pins, this.#tree, this.#empty, this.#list);
    const rail = this.#element("div", "", {id: "night-rail-controls"});
    rail.append(
      this.#button("", "Развернуть панель", () => this.#toggleRail(), {id: "night-rail-expand"}),
      this.#button("", "Адрес и поиск · Ctrl+L", () => {
        this.toolbar.reveal();
        this.#window.gURLBar.select();
      }, {id: "night-rail-address"}),
    );
    this.#sidebar.append(rail, islandTop, heading, this.#filter, workspace, scroll, footer);
    const resize = this.#element("div", "", {id: "night-sidebar-resizer", role: "separator", tabindex: "0", "aria-orientation": "vertical", "aria-label": "Ширина боковой панели", "aria-valuemin": "240", "aria-valuemax": "420"});
    const setWidth = value => Services.prefs.setIntPref("night.ui.sidebar-width", Math.max(240, Math.min(420, Math.round(value))));
    resize.addEventListener("pointerdown", event => {
      if (event.button !== 0) return;
      event.preventDefault();
      resize.setPointerCapture(event.pointerId);
      this.#resize = event.pointerId;
      doc.documentElement.setAttribute("night-resizing", "true");
    });
    resize.addEventListener("pointermove", event => {
      if (this.#resize === event.pointerId) setWidth(event.clientX - this.#sidebar.getBoundingClientRect().left);
    });
    resize.addEventListener("lostpointercapture", () => {this.#resize = null; doc.documentElement.removeAttribute("night-resizing");});
    resize.addEventListener("pointerup", event => {if (resize.hasPointerCapture(event.pointerId)) resize.releasePointerCapture(event.pointerId);});
    resize.addEventListener("keydown", event => {
      if (["ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key)) {
        event.preventDefault();
        const width = Services.prefs.getIntPref("night.ui.sidebar-width", 280);
        setWidth(event.key === "Home" ? 240 : event.key === "End" ? 420 : width + (event.key === "ArrowRight" ? 8 : -8));
      }
    });
    this.#sidebar.append(resize);
    this.#dropTarget(this.#tree, () => this.workspaces.move(this.#dragged, this.workspaces.active));
    this.#dropTarget(this.#list, () => {
      if (typeof this.#dragged !== "string") this.workspaces.setPinned(this.#dragged, "none");
      this.workspaces.move(this.#dragged, this.workspaces.active);
    });
    this.#dropTarget(this.#pins, () => {
      if (typeof this.#dragged !== "string") this.workspaces.setPinned(this.#dragged, "global");
    });
    workspace.addEventListener("dragenter", () => {
      if (!this.#dragged || doc.getElementById("night-workspace-drop")) return;
      const targets = this.#element("div", "", {id: "night-workspace-drop"});
      for (const item of this.workspaces.items) {
        const target = this.#button(item.name, `Перенести в «${item.name}»`, () => {});
        this.#dropTarget(target, () => this.workspaces.move(this.#dragged, item.id));
        targets.append(target);
      }
      workspace.after(targets);
    });
    doc.getElementById("browser").prepend(this.#sidebar);
    const toggle = doc.createXULElement("toolbarbutton");
    toggle.id = "night-sidebar-toggle";
    toggle.className = "toolbarbutton-1";
    toggle.setAttribute("label", "◧");
    toggle.addEventListener("command", () => {
      if (doc.documentElement.hasAttribute("night-sidebar-collapsed")) this.toggleSidebar();
      else this.#toggleRail();
    });
    doc.getElementById("nav-bar-customization-target").prepend(toggle);
    const autohide = doc.createXULElement("toolbarbutton");
    autohide.id = "night-autohide-button";
    autohide.className = "toolbarbutton-1";
    autohide.setAttribute("tooltiptext", "Автоматически скрывать верхнюю панель");
    autohide.setAttribute("aria-label", "Автоматически скрывать верхнюю панель");
    autohide.addEventListener("command", () => this.toolbar.toggleAutohide());
    doc.getElementById("nav-bar-customization-target").append(autohide);
    const focusExit = doc.createXULElement("toolbarbutton");
    focusExit.id = "night-focus-exit";
    focusExit.className = "toolbarbutton-1";
    focusExit.setAttribute("tooltiptext", "Вернуть интерфейс · Alt+Shift+F");
    focusExit.setAttribute("aria-label", "Вернуть интерфейс · Alt+Shift+F");
    focusExit.addEventListener("command", () => this.toolbar.toggleFocus());
    doc.getElementById("nav-bar-customization-target").prepend(focusExit);
  }

  observe() {
    this.edge.update();
    const root = this.#window.document.documentElement;
    setAttribute(root, "data-night-style", Services.prefs.getStringPref("night.ui.style", "classic"));
    const palette = Services.prefs.getStringPref(
      "night.ui.palette",
      "graphite",
    );
    root.setAttribute(
      "night-palette",
      ["night", "graphite", "midnight", "mist"].includes(palette) ? palette : "night",
    );
    root.setAttribute(
      "night-density",
      Services.prefs.getStringPref("night.ui.density", "comfortable"),
    );
    root.toggleAttribute(
      "night-motion",
      Services.prefs.getBoolPref("night.ui.animations", true),
    );
    root.style.setProperty(
      "--night-sidebar-width",
      `${Math.max(240, Math.min(420, Services.prefs.getIntPref("night.ui.sidebar-width", 280)))}px`,
    );
    const rail = Services.prefs.getBoolPref("night.ui.tab-rail", false);
    const changed = rail !== root.hasAttribute("night-rail");
    root.toggleAttribute("night-rail", rail);
    if (changed) {
      this.#revealSelection = true;
      this.render();
    }
    const toggle = this.#window.document.getElementById("night-sidebar-toggle");
    const label = rail ? "Развернуть панель" : "Оставить только значки вкладок";
    toggle.setAttribute("tooltiptext", label + " · Скрыть панель целиком — Alt+B");
    toggle.setAttribute("aria-label", label);
    toggle.setAttribute("aria-pressed", String(rail));
    root.toggleAttribute("night-show-search", Services.prefs.getBoolPref("night.ui.show-tab-search", false));
    root.toggleAttribute("night-show-memory", Services.prefs.getBoolPref("night.ui.show-memory-status", false));
    root.toggleAttribute("night-show-tools", Services.prefs.getBoolPref("night.ui.show-tools", true));
    this.#window.document.getElementById("night-sidebar-resizer")?.setAttribute("aria-valuenow", String(Services.prefs.getIntPref("night.ui.sidebar-width", 280)));
  }

  #toggleRail() {
    this.#clearSearch();
    Services.prefs.setBoolPref("night.ui.tab-rail", !this.#sidebar.ownerDocument.documentElement.hasAttribute("night-rail"));
    this.#window.gBrowser.selectedBrowser.focus();
    this.#animate(this.#sidebar, [{opacity: .45, transform: "translateX(-6px)"}, {opacity: 1, transform: "none"}], 165);
  }

  #searchTabs() {
    const root = this.#sidebar.ownerDocument.documentElement;
    root.setAttribute("night-search-open", "true");
    this.#filter.focus();
    this.#filter.select();
  }

  #clearSearch() {
    if (!this.#filter.value && !this.#sidebar.ownerDocument.documentElement.hasAttribute("night-search-open")) return;
    this.#filter.value = "";
    this.#sidebar.ownerDocument.documentElement.removeAttribute("night-search-open");
    this.#revealSelection = true;
    this.render();
  }

  toggleSidebar() {
    this.#clearSearch();
    if (this.edge.active && !this.#window.document.documentElement.hasAttribute("night-sidebar-collapsed")) {
      this.edge.show(!this.edge.open);
      return;
    }
    const root = this.#window.document.documentElement;
    root.toggleAttribute("night-sidebar-collapsed");
    this.toolbar.observe();
    if (!root.hasAttribute("night-sidebar-collapsed"))
      this.#animate(
        this.#sidebar,
        [
          { opacity: 0, transform: "translateX(-14px)" },
          { opacity: 1, transform: "none" },
        ],
        190,
      );
  }

  #animate(node, frames, duration = 170) {
    if (
      !this.#window.document.documentElement.hasAttribute("night-motion") ||
      this.#window.document.documentElement.getAttribute("data-island-motion") === "false" ||
      this.#window.matchMedia("(prefers-reduced-motion: reduce)").matches
    )
      return null;
    return node.animate(frames, {
      duration,
      easing: "cubic-bezier(.34,1.45,.64,1)",
    });
  }

  #isSaved(tab) {
    return this.workspaces.isPinned(tab) || !!this.workspaces.folderOf(tab);
  }

  async closeGroup(keep = null) {
    const browser = this.#window.gBrowser;
    const tabs = this.workspaces.tabs.filter(tab => tab !== keep);
    const ordinary = tabs.filter(tab => !this.#isSaved(tab));
    const saved = tabs.filter(tab => this.#isSaved(tab) && !tab.hasAttribute("pending"));
    if (!ordinary.length && !saved.length) return;
    if (ordinary.length > 1 && !browser.warnAboutClosingTabs(ordinary.length, browser.constructor.closingTabsEnum.OTHER)) return;
    if (keep && !keep.closing) browser.selectedTab = keep;
    else this.workspaces.newTab();
    for (const tab of saved) if (tab.isConnected && !tab.closing) await this.closeTab(tab);
    if (ordinary.length) browser.removeTabs(ordinary.filter(tab => tab.isConnected && !tab.closing), {animate:false});
  }

  async closeTab(tab, remove = false) {
    if(NightTogether.watchSession?.tab===tab)NightTogether.stopWatch();
    if(NightTogether.roomBrowsers.has(tab.linkedBrowser)){NightTogether.command({type:'disconnect'});NightTogether.roomActor?.didDestroy();}
    tab.splitview?.unsplitTabs();
    if (!remove && this.#isSaved(tab)) {
      this.#status.removeAttribute("data-message");
      try {
        const unloaded = await this.#owner.memory.deactivate(tab);
        this.render();
        if (!unloaded) this.#report("Страница осталась открытой: выгрузка отменена или активен перехват запросов");
      } catch (error) { this.#report(error.message); }
      return;
    }
    const row = this.#rows.get(tab)?.row;
    if (row?.hasAttribute("data-closing")) return;
    row?.setAttribute("data-closing", "true");
    const animation =
      row &&
      this.#animate(
        row,
        [
          { opacity: 1, transform: "none" },
          { opacity: 0, transform: "translateX(10px) scale(.98)" },
        ],
        115,
      );
    if (animation) await animation.finished.catch(() => {});
    if (!tab.closing) this.#window.gBrowser.removeTab(tab, { animate: false });
    row?.removeAttribute("data-closing");
  }

  #closeMenu(restore = false) {
    const anchor = this.#menuAnchor;
    this.#menu?.remove();
    this.#menu = null;
    this.#menuAnchor = null;
    if (restore) anchor?.focus({preventScroll: true});
  }

  #showMenu(anchor, actions, picker = false) {
    this.#closeMenu();
    this.#menuAnchor = anchor;
    const menu = this.#menu = this.#element("div", "", {
      id: "night-context-menu", role: "menu",
      "aria-label": anchor.getAttribute("aria-label") || "Действия",
    });
    if (picker) menu.classList.add("night-icon-picker");
    for (const [label, action, icon, section] of actions) {
      const item = this.#button(picker ? "" : label, label, () => {
        this.#closeMenu();
        return action();
      }, {role: "menuitem"});
      if (icon) item.style.setProperty("--item-icon", "url(chrome://browser/content/night/icons/" + icon + ".svg)");
      if (picker) {
        item.setAttribute("role", "menuitemradio");
        item.setAttribute("aria-checked", String(section === "selected"));
        item.title = label;
      } else if (section) item.dataset.section = section;
      menu.append(item);
    }
    menu.addEventListener("keydown", event => {
      const buttons = [...menu.children];
      const index = buttons.indexOf(event.target);
      const step = picker ? 4 : 1;
      const moves = {ArrowDown: step, ArrowUp: -step, ArrowLeft: -1, ArrowRight: 1, Home: -index, End: buttons.length - 1 - index};
      if (event.key === "Tab") { this.#closeMenu(true); return; }
      if (!Object.hasOwn(moves, event.key)) return;
      event.preventDefault();
      event.stopPropagation();
      buttons[(index + moves[event.key] + buttons.length) % buttons.length].focus();
    });
    this.#sidebar.append(menu);
    const rect = anchor.getBoundingClientRect();
    const {innerWidth, innerHeight} = this.#window;
    const top = rect.bottom + 5 + menu.offsetHeight <= innerHeight - 8
      ? rect.bottom + 5 : Math.max(8, rect.top - menu.offsetHeight - 5);
    menu.style.top = top + "px";
    menu.style.left = Math.max(8, Math.min(rect.left, innerWidth - menu.offsetWidth - 8)) + "px";
    menu.firstElementChild?.focus({preventScroll: true});
    this.#animate(menu, [{opacity: 0, transform: "translateY(-4px) scale(.98)"}, {opacity: 1, transform: "none"}], 145);
  }

  #iconPicker(anchor) {
    const current = spaceIcon(this.workspaces.items.find(item => item.id === this.workspaces.active));
    this.#showMenu(anchor, Array.from(SPACE_ICONS, ([key, [icon, label]]) =>
      [label, () => this.workspaces.setEmoji(key), icon, current === icon ? "selected" : ""]), true);
  }

  #workspaceMenu(anchor) {
    this.#showMenu(anchor, [
      ["Значок пространства", () => this.#iconPicker(anchor), "space"],
      ["Новая папка", () => this.#prompt("Название папки", "", name => this.workspaces.createFolder(name)), "folder"],
      [
        "Переименовать",
        () =>
          this.#prompt(
            "Название рабочей области",
            this.workspaces.items.find(
              (item) => item.id === this.workspaces.active,
            ).name,
            (name) => this.workspaces.rename(name),
          ), "edit",
      ],
      ...(this.workspaces.items.length > 1 ? [["Удалить область, сохранить вкладки", () => this.workspaces.remove(), "trash", "danger"]] : []),
    ]);
  }

  #tabMenu(tab, anchor) {
    const items = [
      [
        this.workspaces.isPinned(tab) ? "Открепить" : "Закрепить в пространстве",
        () => this.workspaces.setPinned(tab, this.workspaces.isPinned(tab) ? "none" : "workspace"), "pin",
      ],
      [
        this.#owner.memory.isProtected(tab)
          ? "Разрешить выгрузку"
          : "Не выгружать эту вкладку",
        () => {
          this.#owner.memory.protect(tab, !this.#owner.memory.isProtected(tab));
          this.render();
        }, "shield",
      ],
      ["В избранное всех пространств", () => this.workspaces.setPinned(tab, "global"), "bookmark"],
      [this.#isSaved(tab) ? "Отправить в сон" : "Выгрузить сейчас", async () => {
        this.#status.removeAttribute("data-message");
        const unloaded = await (this.#isSaved(tab) ? this.#owner.memory.deactivate(tab) : this.#owner.memory.unload(tab));
        this.render();
        if (!unloaded) this.#report("Вкладка защищена, уже выгружена или страница не разрешила выгрузку");
      }, "moon"],
      ["Открыть рядом с текущей", () => this.split(tab), "split", "group"],
      ["Дублировать", () => this.#window.duplicateTabIn(tab, "tab"), "copy"],
      [
        tab.muted ? "Включить звук" : "Выключить звук",
        () => tab.toggleMuteAudio(), "volume",
      ],
    ];
    if (!tab.pinned)
      for (const item of this.workspaces.items) {
        if (item.id !== this.workspaces.active)
          items.push([
            `В область «${item.name}»`,
            () => this.workspaces.move(tab, item.id), "forward",
          ]);
      }
    const uri = tab.linkedBrowser.currentURI;
    if (!PrivateBrowsingUtils.isWindowPrivate(this.#window) && /^https?:/.test(uri.spec) && !uri.userPass &&
        NightIsland.ready && NightIsland.hub.enabled("pocket") && NightIsland.capabilities.has("pocket")) {
      const link = {kind: "link", title: tab.label, url: uri.spec};
      items.push(["В Карман Island", () => NightIsland.savePocket(link).then(
        () => this.notify("Ссылка сохранена в Кармане"), error => this.notify(error.message)), "link"]);
    }
    if (this.#isSaved(tab)) {
      items.push([this.workspaces.folderOf(tab) ? "Удалить из папки" : "Удалить закреплённую вкладку", () => this.closeTab(tab, true), "trash", "danger"]);
    } else items.push(["Закрыть", () => this.closeTab(tab), "close", "danger"]);
    items.push(["Закрыть остальные", () => this.closeGroup(tab), "tabs", "group"],
      ["Закрыть все в пространстве", () => this.closeGroup(), "close", "danger"]);
    this.#showMenu(anchor, items);
  }

  split(other = null) {
    const browser = this.#window.gBrowser;
    const current = browser.selectedTab;
    if (current.splitview && !other) {
      current.splitview.unsplitTabs();
      this.render();
      return;
    }
    if (current.pinned)
      throw new Error("Для разделения экрана сначала открепи текущую вкладку.");
    if (!other || other === current)
      other = this.workspaces.tabs.find(
        (tab) => tab !== current && !tab.pinned && !tab.splitview,
      );
    if (!other) other = this.workspaces.newTab();
    if (other.pinned)
      throw new Error("Для разделения экрана сначала открепи вторую вкладку.");
    current.splitview?.unsplitTabs();
    other.splitview?.unsplitTabs();
    browser.addTabSplitView([current, other]);
    browser.selectedTab = other;
    browser.selectedTab = current;
    this.render();
  }

  #row(tab) {
    const browser = this.#window.gBrowser;
    const row = this.#element("div", "", {
      class: "night-tab",
      draggable: "true",
    });
    const main = this.#button(
      "",
      tab.label,
      () => {
        browser.selectedTab = tab;
        this.#clearSearch();
        tab.linkedBrowser.focus();
        this.workspaces.focusHome(tab);
      },
      { class: "night-tab-main", role: "tab" },
    );
    const icon = this.#element("span", "", {
      class: "night-tab-icon",
      "aria-hidden": "true",
    });
    const title = this.#element("span", "", { class: "night-tab-title" });
    const state = this.#element("span", "", {
      class: "night-tab-state",
      "aria-hidden": "true",
    });
    main.append(icon, title, state);
    const close = this.#button(
      "×",
      "Закрыть вкладку",
      () => this.closeTab(tab),
      { class: "night-tab-close" },
    );
    const audio = this.#button("", "Выключить звук", () => tab.toggleMuteAudio(), {class: "night-tab-audio"});
    row.append(main, audio, close);
    row.addEventListener("auxclick", (event) => {
      if (event.button === 1) {
        event.preventDefault();
        this.closeTab(tab);
      }
    });
    row.addEventListener("contextmenu", (event) => {
      event.preventDefault();
      this.#tabMenu(tab, main);
    });
    this.#draggable(row, tab);
    this.#dropTarget(row, (event, side) => {
      if (this.#dragged === tab) return;
      if (tab.pinned && typeof this.#dragged !== "string") {
        this.workspaces.setPinned(this.#dragged, "global");
        const pins = [...browser.tabs].filter(item => item.pinned && item !== this.#dragged);
        browser.moveTabTo(this.#dragged, {tabIndex: pins.indexOf(tab) + Number(side === "after")});
      } else {
        if (typeof this.#dragged !== "string" && !this.workspaces.folderOf(tab))
          this.workspaces.setPinned(this.#dragged, this.workspaces.isPinned(tab) ? "workspace" : "none");
        const parent = this.workspaces.folderOf(tab);
        const workspace = this.workspaces.workspaceOf(tab);
        const siblings = this.workspaces.children(parent, workspace).filter(item => item !== this.#dragged);
        const before = side === "after" ? siblings[siblings.indexOf(tab)+1] ?? null : tab;
        this.workspaces.move(this.#dragged, workspace, parent, before);
      }
    });
    return { row, main, icon, title, state, close, audio };
  }

  #draggable(row, node) {
    row.draggable = true;
    row.addEventListener("dragstart", event => {
      this.#dragged = node;
      this.#sidebar.ownerDocument.documentElement.setAttribute("night-dragging", "true");
      row.setAttribute("data-drag-source", "true");
      const ghost = this.#element("canvas", "", {width: "1", height:"1"});
      event.dataTransfer.setDragImage(ghost, 0, 0);
      event.stopPropagation();
      event.dataTransfer.setData("text/x-night-node", "move");
      event.dataTransfer.effectAllowed = "move";
    });
    row.addEventListener("dragend", () => this.#endDrag());
  }

  #endDrag() {
    this.#dragged = null;
    this.#sidebar.ownerDocument.documentElement.removeAttribute("night-dragging");
    this.#sidebar.querySelector("[data-drag-source]")?.removeAttribute("data-drag-source");
    this.#window.document.getElementById("night-workspace-drop")?.remove();
    for (const node of this.#sidebar.querySelectorAll("[data-drag-over]")) node.removeAttribute("data-drag-over");
  }

  #dropTarget(node, action) {
    const position = event => {
      const box = node.getBoundingClientRect();
      if (node.classList.contains("night-folder-main"))
        return event.clientY > 0 && event.clientY - box.top < 10 ? "before" : "inside";
      if (!node.classList.contains("night-tab")) return "inside";
      const across = node.hasAttribute("data-pinned") && !this.#window.document.documentElement.hasAttribute("night-rail");
      return (across ? event.clientX > box.x + box.width/2 : event.clientY > box.y + box.height/2) ? "after" : "before";
    };
    node.addEventListener("dragover", event => {
      if (!this.#dragged) return;
      event.preventDefault(); event.stopPropagation();
      const current = this.#sidebar.querySelector("[data-drag-over]");
      if (current !== node) current?.removeAttribute("data-drag-over");
      if (!node.hasAttribute("data-drag-source")) setAttribute(node, "data-drag-over", position(event));
      const scroll = this.#window.document.getElementById("night-tabs-scroll");
      const rect = scroll.getBoundingClientRect();
      if (scroll.contains(node) && event.clientY > 0) {
        if (event.clientY < rect.top + 26) scroll.scrollBy(0, -16);
        else if (event.clientY > rect.bottom - 26) scroll.scrollBy(0, 16);
      }
      event.dataTransfer.dropEffect = "move";
    });
    node.addEventListener("dragleave", event => {
      if (!node.contains(event.relatedTarget)) node.removeAttribute("data-drag-over");
    });
    node.addEventListener("drop", event => {
      if (!this.#dragged) return;
      event.preventDefault(); event.stopPropagation();
      try { action(event, position(event)); } finally {this.#endDrag(); this.render();}
    });
  }

  #folder(folder) {
    let parts = this.#folders.get(folder.id);
    if (!parts) {
      const row = this.#element("section", "", {class: "night-folder", "data-folder": folder.id});
      const main = this.#button("", folder.name, () => this.workspaces.toggleFolder(folder.id), {class: "night-folder-main"});
      const chevron = this.#element("span", "›", {class: "night-folder-chevron", "aria-hidden": "true"});
      const icon = this.#element("span", "", {class: "night-folder-icon", "aria-hidden": "true"});
      const title = this.#element("span", "", {class: "night-tab-title"});
      const children = this.#element("div", "", {class: "night-folder-children"});
      children.id = `night-folder-${this.#folders.size}-${Date.now()}`;
      main.setAttribute("aria-controls", children.id);
      main.append(chevron, icon, title); row.append(main, children);
      this.#draggable(main, folder.id);
      this.#dropTarget(main, event => {
        const before = event.clientY > 0 && event.clientY - main.getBoundingClientRect().top < 10;
        this.workspaces.move(this.#dragged, folder.workspace, before ? folder.parentId : folder.id, before ? folder.id : null);
      });
      main.addEventListener("contextmenu", event => {
        event.preventDefault();
        this.#showMenu(main, [
          ["Новая папка внутри", () => this.#prompt("Название папки", "", name => this.workspaces.createFolder(name, folder.id)), "folder"],
          ["Переименовать", () => this.#prompt("Название папки", folder.name, name => this.workspaces.renameFolder(folder.id, name)), "edit"],
          ["На уровень выше", () => this.workspaces.move(folder.id, folder.workspace, this.workspaces.folders.find(item => item.id === folder.parentId)?.parentId ?? null), "back"],
          ...this.workspaces.items.filter(item => item.id !== folder.workspace).map(item => [`В пространство «${item.name}»`, () => this.workspaces.move(folder.id, item.id), "forward"]),
          ["Удалить папку, сохранить вкладки", () => this.workspaces.removeFolder(folder.id), "trash", "danger"],
        ]);
      });
      parts = {row, main, title, children}; this.#folders.set(folder.id, parts);
    }
    setText(parts.title, folder.name);
    setAttribute(parts.main, "title", folder.name);
    setAttribute(parts.main, "aria-label", folder.name);
    setAttribute(parts.main, "aria-expanded", String(!folder.collapsed || !!this.#filter.value));
    const hidden = folder.collapsed && !this.#filter.value;
    if (parts.children.hidden !== hidden) parts.children.hidden = hidden;
    return parts;
  }

  #identity(tab) {
    const uri = tabURL(tab);
    const pending = tab.hasAttribute("pending") || tab.hasAttribute("discarded");
    if (uri === "about:blank" && tab.hasAttribute("busy") && !pending) {
      const page = loadingPage(tab.linkedBrowser);
      if (page) return {uri: page.spec, label: page.asciiHost, pending};
    }
    const placeholder = pending && uri === "about:blank";
    const internal = internalPage(uri) ?? (!placeholder && /^about:(home|newtab|blank)(?:[?#]|$)/.test(uri) ? ["Новая вкладка", "moon"] : null);
    const custom = SessionStore.getCustomTabValue(tab, "night-title");
    const name = pending && SessionStore.getLazyTabValue(tab, "title");
    const saved = name && name !== "about:blank" && name !== uri ? name : "";
    const empty = tab.label === "New Tab" || tab.label === "about:blank";
    const label = internal?.[0] || custom || saved || (empty ? (pending ? uri : "Новая вкладка") : tab.label);
    return {uri, internal, label, pending};
  }

  #updateRow(tab, parts, identity = this.#identity(tab)) {
    const {uri, internal, label, pending} = identity;
    const { row, main, icon, title, state, close, audio } = parts;
    const audible = !!(tab.soundPlaying || tab.muted);
    audio.toggleAttribute("hidden", !audible);
    const audioLabel = tab.muted ? "Включить звук" : "Выключить звук";
    setAttribute(audio, "aria-label", audioLabel);
    setAttribute(audio, "title", audioLabel);
    audio.toggleAttribute("data-muted", !!tab.muted);
    row.toggleAttribute("data-loading", tab.hasAttribute("busy"));
    row.toggleAttribute("data-selected", tab.selected);
    row.toggleAttribute("data-split", !!tab.splitview);
    row.toggleAttribute("data-sleeping", pending);
    row.toggleAttribute("data-pinned", tab.pinned);
    setAttribute(main, "aria-selected", String(tab.selected));
    const tooltip = label + (pending ? " · выгружена" : "");
    setAttribute(main, "title", tooltip);
    setAttribute(main, "aria-label", tooltip);
    setText(title, label);
    const source = displayIcon(tab, uri, internal?.[1]);
    const fallback = pending && !internal && (source.startsWith("page-icon:") || source.endsWith("/night/icons/globe.svg"));
    if (icon.dataset.image !== source || (icon.dataset.sleepURL ?? "") !== (fallback ? uri : "")) {
      icon.dataset.image = source;
      delete icon.dataset.sleepURL;
      if (fallback) {
        icon.dataset.sleepURL = uri;
        icon.replaceChildren();
        sleepingIcon(tab, icon, uri, label);
      } else {
        const favicon = this.#element("img", "", {alt: "", width: "16", height: "16", draggable: "false"});
        icon.replaceChildren(loadIcon(favicon, source));
      }
    }
    const stateLabel = pending
      ? "Спит"
      : this.#owner.memory.isProtected(tab)
        ? "◇"
        : tab.splitview
            ? "◫"
            : "";
    setText(state, stateLabel);
    const saved = this.#isSaved(tab);
    const hidden = saved && tab.hasAttribute("pending");
    if (close.hidden !== hidden) close.hidden = hidden;
    const closeLabel = saved ? "Отправить в сон" : "Закрыть вкладку";
    setAttribute(close, "title", closeLabel);
    setAttribute(close, "aria-label", closeLabel);
  }

  #renderSpaces() {
    const {items, active} = this.workspaces;
    const key = JSON.stringify([active, items.map(({id, name, emoji}) => [id, name, emoji])]);
    if (this.#spaces.dataset.items === key) return;
    this.#spaces.dataset.items = key;
    const current = items.find(item => item.id === active);
    const visible = items.length <= 3 ? items : [current, ...items.filter(item => item !== current).slice(0, 1)];
    this.#spaces.replaceChildren();
    for (const item of visible) {
      const button = this.#button("", item.name, event => {
        if (item.id === this.workspaces.active) this.#spacePicker(event.currentTarget);
        else this.workspaces.switchTo(item.id);
      }, {"data-space": item.id, "aria-pressed": String(item.id === active)});
      const mark = this.#element("span", "", {class: "night-space-icon", "aria-hidden": "true"});
      mark.style.setProperty("--glyph", "url(chrome://browser/content/night/icons/" + spaceIcon(item) + ".svg)");
      button.append(mark,
        this.#element("span", item.name, {class: "night-space-name"}));
      if (item.id === active) button.setAttribute("aria-haspopup", "menu");
      this.#spaces.append(button);
    }
    const extra = items.length - visible.length;
    this.#spaces.append(this.#button(extra ? "+" + extra : "", extra ? "Все пространства" : "Создать пространство",
      event => extra ? this.#spacePicker(event.currentTarget) : this.#newSpace(), {id: "night-add-workspace"}));
  }

  #newSpace() {
    this.#prompt("Название пространства", "", name => this.workspaces.create(name));
  }

  #spacePicker(anchor) {
    this.#showMenu(anchor, [
      ...this.workspaces.items.map(item => [
        item.name,
        () => this.workspaces.switchTo(item.id),
        item.id === this.workspaces.active ? "check" : spaceIcon(item),
      ]),
      ["Создать пространство", () => this.#newSpace(), "plus", "group"],
      ["Настроить пространство", () => this.#workspaceMenu(anchor), "settings"],
    ]);
  }

  render() {
    this.#structureDirty = false;
    this.#dirtyTabs.clear();
    const browser = this.#window.gBrowser;
    const query = this.#filter.value.trim().toLocaleLowerCase();
    this.#renderSpaces();
    const collapsed = this.workspaces.collapsed && !query && !this.#sidebar.ownerDocument.documentElement.hasAttribute("night-rail");
    this.#sidebar.toggleAttribute("data-workspace-collapsed", collapsed);
    const collapse = this.#window.document.getElementById("night-workspace-collapse");
    setAttribute(collapse, "aria-expanded", String(!collapsed));
    setAttribute(collapse, "aria-label", collapsed ? "Развернуть пространство" : "Свернуть пространство");
    setAttribute(collapse, "title", collapsed ? "Развернуть пространство" : "Свернуть пространство");
    const layout = this.workspaces.layout();
    const tabs = layout.tabs;
    const liveTabs = new Set(browser.tabs);
    for (const [tab, parts] of this.#rows)
      if (!liveTabs.has(tab) || tab.closing) {
        parts.row.remove();
        this.#rows.delete(tab);
      }
    const pins = [],
      normal = [];
    for (const tab of tabs) {
      const identity = this.#identity(tab);
      const {uri, label} = identity;
      if (
        query &&
        !`${label} ${uri}`
          .toLocaleLowerCase()
          .includes(query)
      )
        continue;
      let parts = this.#rows.get(tab);
      if (!parts) {
        parts = this.#row(tab);
        this.#rows.set(tab, parts);
      }
      this.#updateRow(tab, parts, identity);
      const {row} = parts;
      if (tab.pinned) pins.push(row);
      else normal.push(tab);
    }
    this.#syncChildren(this.#pins, pins);
    const visible = new Set(normal);
    const folders = new Map(this.workspaces.folders.map(folder => [folder.id, folder]));
    if (this.#folderVersion !== this.workspaces.folders) {
      for (const parts of this.#folders.values()) parts.row.remove();
      this.#folders.clear();
      this.#folderVersion = this.workspaces.folders;
    }
    for (const [id, parts] of this.#folders) if (!folders.has(id)) {parts.row.remove(); this.#folders.delete(id);}
    const buildTree = parent => (layout.children.get(parent) ?? []).flatMap(node => {
      if (typeof node !== "string") return visible.has(node) && this.workspaces.isPinned(node) ? [this.#rows.get(node).row] : [];
      const folder = folders.get(node), parts = this.#folder(folder), children = buildTree(node);
      this.#syncChildren(parts.children, children);
      return query && !children.length && !folder.name.toLocaleLowerCase().includes(query) ? [] : [parts.row];
    });
    this.#syncChildren(this.#tree, buildTree(null));
    this.#syncChildren(this.#list, (layout.children.get(null) ?? []).filter(node => typeof node !== "string" && visible.has(node) && !this.workspaces.isPinned(node)).map(tab => this.#rows.get(tab).row));
    if (this.#revealSelection) {
      this.#revealSelection = false;
      this.#rows.get(browser.selectedTab)?.row.scrollIntoView({block: "nearest", behavior: "instant"});
    }
    const emptyHidden = !query || pins.length + normal.length > 0;
    if (this.#empty.hidden !== emptyHidden) this.#empty.hidden = emptyHidden;
    if (this.#renderedWorkspace !== this.workspaces.active) {
      this.#renderedWorkspace = this.workspaces.active;
      const colors = ["#c3ccd9", "#adbfe0", "#b7ccb9", "#d4b9b1", "#c6badb"];
      this.#sidebar.style.setProperty(
        "--workspace-color",
        colors[
          this.workspaces.items.findIndex(
            (item) => item.id === this.workspaces.active,
          ) % colors.length
        ],
      );
      this.#animate(
        this.#list,
        [
          { opacity: 0.35, transform: "translateY(6px)" },
          { opacity: 1, transform: "none" },
        ],
        190,
      );
    }
    const all = [...browser.tabs].filter((tab) => !tab.closing);
    const sleeping = all.filter((tab) => tab.hasAttribute("pending")).length;
    if (!this.#status.hasAttribute("data-message")) setText(this.#status, `Загружено: ${all.length - sleeping}${sleeping ? ` · выгружено: ${sleeping}` : ""}`);
    setAttribute(this.#window.document.getElementById("night-split-button"), "aria-pressed", String(!!browser.selectedTab.splitview));
  }

  #syncChildren(parent, children) {
    const wanted = new Set(children);
    for (const child of [...parent.children])
      if (!wanted.has(child)) child.remove();
    children.forEach((child, index) => {
      const entering = !child.isConnected;
      if (parent.children[index] !== child)
        parent.insertBefore(child, parent.children[index] ?? null);
      if (entering && index < 20)
        this.#animate(
          child,
          [
            { opacity: 0, transform: "translateY(-5px) scale(.985)" },
            { opacity: 1, transform: "none" },
          ],
          180,
        );
    });
  }

  handleEvent(event) {
    if (event.type === "TabSelect") this.quick.close(false);
    if (event.type === "TabClose") {
      this.#rows.get(event.target)?.row.remove();
      this.#rows.delete(event.target);
      this.#dirtyTabs.delete(event.target);
      if (this.#dragged === event.target) this.#endDrag();
    }
    if (event.type === "pointerdown" || event.type === "focusin") {
      if (this.#menu && !this.#menu.contains(event.target)) this.#closeMenu();
      if (!this.#sidebar.contains(event.target) && this.#sidebar.ownerDocument.documentElement.hasAttribute("night-search-open")) this.#clearSearch();
      return;
    }
    if (event.type === "keydown") {
      if (event.ctrlKey && !event.altKey && !event.metaKey) {
        const site = /^https?:/.test(this.#window.gBrowser.selectedBrowser.currentURI.spec);
        const quick = event.code === "KeyT" && !event.shiftKey && site && Services.prefs.getBoolPref("night.ui.quick-tab",true);
        const bookmarks = event.code === "KeyB" && !event.shiftKey || event.code === "KeyO" && event.shiftKey;
        const edit = event.code === "KeyD" && !event.shiftKey && site;
        if (quick || bookmarks || edit) {
          event.preventDefault();
          event.stopImmediatePropagation();
          if (!event.repeat) this.quick.show(edit ? "edit" : bookmarks ? "bookmarks" : "new");
          return;
        }
        if (this.quick.visible && ["KeyL","KeyK","KeyW"].includes(event.code)) this.quick.close(false);
      }
      if (event.ctrlKey && event.shiftKey && !event.altKey && !event.metaKey &&
          (event.code === "KeyN" || event.key.toLowerCase() === "n")) {
        event.preventDefault();
        event.stopImmediatePropagation();
        if (!event.repeat) this.#window.document.getElementById("Tools:PrivateBrowsing").doCommand();
        return;
      }
      if (event.key === "Escape") {
        if (this.quick.visible) return;
        if (this.#menu) {
          event.preventDefault();
          event.stopPropagation();
          this.#closeMenu(true);
        } else if (this.#sidebar.contains(event.target)) {
          this.#clearSearch();
          this.#window.gBrowser.selectedBrowser.focus();
        }
        return;
      }
      if (!event.altKey || event.ctrlKey || event.metaKey) return;
      const key = ({KeyP:"p",KeyB:"b",KeyS:"s"})[event.code] ?? event.key.toLowerCase();
      if (!["p", "b", "s"].includes(key)) return;
      event.preventDefault();
      event.stopPropagation();
      if (key === "p") { this.edge.show(); this.#searchTabs(); }
      if (key === "b") this.toggleSidebar();
      if (key === "s") {
        try {
          this.split();
        } catch (error) {
          this.#report(error.message);
        }
      }
      return;
    }
    if (event.type === "TabSelect") this.#revealSelection = true;
    if (event.type === "TabAttrModified" && !this.#filter.value) {
      if (event.detail?.changed && !event.detail.changed.some(name => ROW_ATTRIBUTES.has(name))) return;
      if (this.#rows.has(event.target)) this.#dirtyTabs.add(event.target);
      else this.#structureDirty = true;
    } else this.#structureDirty = true;
    if (this.#frame === null)
      this.#frame = this.#window.requestAnimationFrame(() => {
        this.#frame = null;
        const browser=this.#window.gBrowser;if(!browser.selectedTab.splitview&&browser.tabpanels.hasAttribute("splitview"))browser.tabpanels.splitViewPanels=[];
        if (this.#structureDirty) this.render();
        else {
          for (const tab of this.#dirtyTabs) {
            const parts = this.#rows.get(tab);
            if (parts && !tab.closing) this.#updateRow(tab, parts);
          }
          this.#dirtyTabs.clear();
        }
      });
  }

  destroy() {
    this.#together.destroy();
    this.#profiles.destroy();
    this.#island.destroy();
    this.quick.close(false);
    this.edge.destroy();
    this.glass?.destroy();
    this.toolbar.destroy();
    for (const event of EVENTS) this.#window.removeEventListener(event, this);
    this.#window.removeEventListener("keydown", this, true);
    this.#window.removeEventListener("pointerdown", this, true);
    this.#window.removeEventListener("focusin", this, true);
    if (this.#frame !== null) this.#window.cancelAnimationFrame(this.#frame);
    Services.prefs.removeObserver("night.ui.", this);
    this.workspaces.destroy();
    this.#rows.clear();
    this.#folders.clear();
    this.#dirtyTabs.clear();
    this.#folderVersion = null;
    this.#dragged = null;
    this.#menu?.remove();
    this.#menu = null;
    this.#sidebar.remove();
    this.#window.document.getElementById("night-sidebar-toggle")?.remove();
    this.#window.document.getElementById("night-autohide-button")?.remove();
    this.#window.document.getElementById("night-focus-exit")?.remove();
  }
}
