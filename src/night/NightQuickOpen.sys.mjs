import {PlacesUtils} from "resource://gre/modules/PlacesUtils.sys.mjs";
import {PrivateBrowsingUtils} from "resource://gre/modules/PrivateBrowsingUtils.sys.mjs";
import {SearchService} from "moz-src:///toolkit/components/search/SearchService.sys.mjs";
import {NightSuggestions} from "resource:///modules/night/NightSuggestions.sys.mjs";

export class NightQuickOpen {
  #window;
  #overlay;
  #input;
  #list;
  #suggestions;
  #mode;
  #index = -1;
  #revision = 0;
  #timer;

  constructor(window) { this.#window = window; }

  #node(tag, text = "") {
    const node = this.#window.document.createElementNS("http://www.w3.org/1999/xhtml", tag);
    node.textContent = text;
    return node;
  }

  #button(label, action) {
    const button = this.#node("button", label);
    button.type = "button";
    button.addEventListener("click", action);
    return button;
  }

  get visible() { return !!this.#overlay; }

  show(mode = "new") {
    this.close(false);
    const w = this.#window;
    if (mode === "edit" && !/^https?:/.test(w.gBrowser.selectedBrowser.currentURI.spec)) {
      w.PlacesCommandHook.bookmarkPage();
      return;
    }
    w.gNightBrowser.shell.edge.show(false);
    this.#mode = mode;
    const overlay = this.#overlay = this.#node("div");
    overlay.id = "night-quick-open";
    const panel = this.#node("section");
    const bookmarks = mode === "bookmarks";
    const edit = mode === "edit";
    panel.dataset.mode = mode;
    panel.setAttribute("role", "dialog");
    panel.setAttribute("aria-modal", "true");
    panel.setAttribute("aria-label", edit ? "Изменить закладку" : bookmarks ? "Закладки" : "Новая вкладка");
    const field = this.#node("header");
    const input = this.#input = this.#node("input");
    input.id = "night-quick-input";
    input.placeholder = edit ? "Название закладки" : bookmarks ? "Найти закладку по названию или адресу" : "Поиск или адрес новой вкладки";
    input.setAttribute("aria-label", input.placeholder);
    input.autocomplete = "off";
    input.spellcheck = false;
    input.maxLength = 1024;
    field.append(input, this.#button("Esc", () => this.close()));
    const list = this.#list = this.#node("div");
    list.id = "night-quick-list";
    const footer = this.#node("footer");
    if (!edit) footer.append(this.#button(bookmarks ? "Новая вкладка" : "Закладки", () => this.show(bookmarks ? "new" : "bookmarks")));
    if (edit) {
      this.#editBookmark(input, list, footer);
    } else if (bookmarks) {
      footer.append(this.#button("Управление папками", () => {
        this.close();
        w.PlacesCommandHook.showPlacesOrganizer("AllBookmarks");
      }));
    } else {
      footer.append(this.#button("Главная", () => { this.close(); w.gNightBrowser.shell.workspaces.newTab(); }));
    }
    if (!edit) input.addEventListener("input", () => this.#update());
    overlay.addEventListener("pointerdown", e => { if (e.target === overlay) this.close(); });
    overlay.addEventListener("keydown", e => {
      if (e.isComposing) return;
      if (e.key === "Escape") {
        e.preventDefault();
        this.close();
      } else if (e.key === "Tab") {
        const controls = [...panel.querySelectorAll("input,button")];
        const i = controls.indexOf(e.target);
        e.preventDefault();
        controls[(i + (e.shiftKey ? -1 : 1) + controls.length) % controls.length].focus();
      } else if (e.target === input && ["ArrowUp", "ArrowDown"].includes(e.key)) {
        e.preventDefault();
        const rows = [...list.querySelectorAll("button")];
        if (!rows.length) return;
        this.#index = this.#index < 0 && e.key === "ArrowUp" ? rows.length - 1 :
          (this.#index + (e.key === "ArrowDown" ? 1 : -1) + rows.length) % rows.length;
        rows.forEach((row,i) => row.toggleAttribute("data-current", i === this.#index));
        rows[this.#index].scrollIntoView({block:"nearest"});
        input.setAttribute("aria-activedescendant", rows[this.#index].id);
      } else if (e.key === "Enter" && e.target === input) {
        e.preventDefault();
        if (edit) footer.querySelector("[data-save]")?.click();
        else if (this.#index >= 0 || bookmarks) list.querySelectorAll("button")[Math.max(this.#index, 0)]?.click();
        else this.#open();
      }
    });
    panel.append(field, list, footer);
    overlay.append(panel);
    w.document.documentElement.append(overlay);
    input.focus();
    if (!edit) this.#update();
  }

  async #editBookmark(input, list, footer) {
    const tab = this.#window.gBrowser.selectedTab;
    const url = tab.linkedBrowser.currentURI.spec;
    const store = PlacesUtils.bookmarks;
    input.readOnly = true;
    try {
      const current = await store.fetch({url});
      if (this.#input !== input) return;
      input.value = current?.title || tab.label;
      input.readOnly = false;
      input.select();
      const info = this.#node("p", url);
      list.append(info);
      const commit = async remove => {
        if (input.readOnly) return;
        input.readOnly = true;
        const title = input.value.trim() || url;
        try {
          if (remove) await store.remove(current.guid);
          else if (current) await store.update({guid: current.guid, title});
          else await store.insert({parentGuid: store.unfiledGuid, url, title});
          if (this.#input === input) this.close();
          this.#window.gNightBrowser.shell.notify(remove ? "Закладка удалена" : "Закладка сохранена");
        } catch {
          input.readOnly = false;
          info.textContent = "Не удалось изменить закладку";
        }
      };
      const save = this.#button(current ? "Сохранить" : "Добавить в закладки", () => commit(false));
      save.setAttribute("data-save", "");
      footer.append(current ? this.#button("Удалить", () => commit(true)) :
        this.#button("Отмена", () => this.close()), save);
    } catch {
      list.append(this.#node("p", "Не удалось открыть закладку"));
    }
  }

  #open(item) {
    const w = this.#window;
    const text = this.#input.value.trim();
    const userContextId = w.gBrowser.selectedTab.userContextId;
    if (!text && !item) {
      this.close();
      w.gNightBrowser.shell.workspaces.newTab();
      return;
    }
    let url = item?.value;
    if (!item) {
      try {
        const info = Services.uriFixup.getFixupURIInfo(text, Services.uriFixup.FIXUP_FLAG_ALLOW_KEYWORD_LOOKUP);
        if (!info.keywordProviderName) url = info.fixedURI?.spec;
      } catch {}
    }
    let postData;
    if (!url || item?.kind === "search") {
      const engine = item?.engine && SearchService.getEngineByName(item.engine);
      const submission = (engine || SearchService.defaultEngine)?.getSubmission(item?.value || text, null, "keyword");
      url = submission?.uri.spec;
      postData = submission?.postData;
    }
    if (!/^https?:\/\//i.test(url)) {
      this.#list.replaceChildren(this.#node("p", "Введите адрес сайта или поисковый запрос"));
      return;
    }
    this.close();
    w.openWebLinkIn(url, "tab", {inBackground: false, userContextId, postData,
      triggeringPrincipal: Services.scriptSecurityManager.createNullPrincipal({userContextId})});
  }

  #render(items, revision) {
    if (!this.visible || revision !== this.#revision) return;
    this.#list.replaceChildren();
    this.#index = -1;
    this.#input.removeAttribute("aria-activedescendant");
    if (!items.length && this.#mode === "bookmarks")
      this.#list.append(this.#node("p", this.#input.value ? "Ничего не найдено" : "Пока нет закладок"));
    for (const [i,item] of items.entries()) {
      const button = this.#button("", () => this.#open(item));
      button.id = "night-quick-result-" + i;
      const img = this.#node("img");
      img.alt = "";
      if (item.kind === "search") img.src = "chrome://browser/content/night/icons/search.svg";
      else img.src = item.icon || "page-icon:" + item.value;
      button.append(img, this.#node("span",item.title), this.#node("small",item.detail));
      this.#list.append(button);
    }
  }

  #update() {
    const w = this.#window;
    const revision = ++this.#revision;
    const text = this.#input.value.trim();
    w.clearTimeout(this.#timer);
    this.#suggestions?.cancel();
    this.#index = -1;
    this.#list.replaceChildren();
    this.#timer = w.setTimeout(async () => {
      if (this.#mode === "bookmarks") {
        const store = PlacesUtils.bookmarks;
        try {
          const records = text ? await store.search({query:text}) : await store.getRecent(30);
          this.#render(records.filter(item => /^https?:/.test(item.url?.href)).slice(0,40).map(item =>
            ({value:item.url.href, title:item.title || item.url.host, detail:item.url.host})), revision);
        } catch { this.#render([],revision); }
      } else if (text) {
        const suggestions = this.#suggestions ??= new NightSuggestions();
        suggestions.query(text, {isPrivate:PrivateBrowsingUtils.isWindowPrivate(w), userContextId:w.gBrowser.selectedTab.userContextId},
          items => this.#render(items.map(item => suggestions.get(item.id)), revision));
      }
    }, text ? 65 : 0);
  }

  close(focus = true) {
    if (!this.visible) return;
    this.#revision++;
    this.#window.clearTimeout(this.#timer);
    this.#suggestions?.cancel();
    this.#overlay.remove();
    this.#overlay = this.#input = this.#list = null;
    if (focus) this.#window.gBrowser.selectedBrowser.focus();
  }
}
