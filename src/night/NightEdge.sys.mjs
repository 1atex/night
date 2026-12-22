const REVEAL_DELAY_MS = 90;
const DISMISS_DELAY_MS = 190;
const ZONE_EVENTS = ["pointerenter", "pointerleave", "focusin", "focusout", "lostpointercapture", "dragend"];
const WINDOW_EVENTS = ["popupshowing", "popupshown", "popuphidden", "TabSelect", "pointerdown"];

export class NightEdge {
  #win;
  #root;
  #edge;
  #sidebar;
  #toolbox;
  #timer;
  #progress;
  #popups = new Set();

  constructor(win, sidebar) {
    this.#win = win;
    const doc = win.document;
    this.#root = doc.documentElement;
    this.#sidebar = sidebar;
    this.#toolbox = doc.getElementById("navigator-toolbox");
    this.#edge = doc.createXULElement("box");
    this.#edge.id = "night-left-edge";
    this.#root.append(this.#edge);
    for (const zone of [sidebar, this.#toolbox, this.#edge]) {
      for (const type of ZONE_EVENTS) zone.addEventListener(type, this);
    }
    for (const type of WINDOW_EVENTS) win.addEventListener(type, this, true);
    this.#progress = {onLocationChange: (progress, request, uri, flags) => {
      if (progress?.isTopLevel && !(flags & Ci.nsIWebProgressListener.LOCATION_CHANGE_SAME_DOCUMENT)) this.update(true);
    }};
    win.gBrowser.addProgressListener(this.#progress);
  }

  get active() { return this.#root.hasAttribute("night-edge"); }
  get open() { return this.#root.hasAttribute("night-edge-open"); }

  update(reset = false) {
    const enabled = Services.prefs.getBoolPref("night.ui.smart-sidebar", true) &&
      /^https?:/.test(this.#win.gBrowser.selectedBrowser?.currentURI?.spec);
    if (enabled && !this.active) this.#root.removeAttribute("night-sidebar-collapsed");
    this.#root.toggleAttribute("night-edge", enabled);
    if (!enabled || reset) this.show(false);
  }

  show(open = true) {
    this.#win.clearTimeout(this.#timer);
    this.#root.toggleAttribute("night-edge-open", open && this.active);
    if (!this.open) this.#popups.clear();
  }

  #inside(node) {
    return this.#sidebar.contains(node) || this.#edge === node ||
      (this.#root.hasAttribute("night-sidebar-navigation") && this.#toolbox.contains(node));
  }

  #later() {
    this.#win.clearTimeout(this.#timer);
    if (!this.open) return;
    this.#timer = this.#win.setTimeout(() => {
      if (this.#sidebar.matches(":hover") ||
          (this.#root.hasAttribute("night-sidebar-navigation") && this.#toolbox.matches(":hover")) ||
          this.#popups.size || this.#root.hasAttribute("night-dragging") || this.#root.hasAttribute("night-resizing")) return;
      const focus = this.#win.document.activeElement;
      if (this.#inside(focus) && (focus.matches(":focus-visible, input, textarea, [contenteditable]") ||
          focus.closest('[role="menu"]'))) return;
      this.show(false);
    }, DISMISS_DELAY_MS);
  }

  handleEvent(e) {
    if (e.type === "TabSelect") { this.update(true); return; }
    if (!this.active || (e.currentTarget === this.#toolbox && !this.#root.hasAttribute("night-sidebar-navigation"))) return;
    switch (e.type) {
      case "pointerenter":
        this.#win.clearTimeout(this.#timer);
        if (this.open || this.#inside(e.relatedTarget)) break;
        if (e.currentTarget !== this.#edge || this.#win.getComputedStyle(this.#sidebar).visibility === "visible")
          this.show();
        else this.#timer = this.#win.setTimeout(() => this.show(), REVEAL_DELAY_MS);
        break;
      case "focusin":
        this.show();
        break;
      case "pointerleave":
      case "focusout":
      case "lostpointercapture":
      case "dragend":
        this.#later();
        break;
      case "popupshowing":
        if (["panel", "menupopup"].includes(e.target.localName) && this.#inside(e.target.anchorNode)) {
          this.show();
          this.#later();
        }
        break;
      case "popupshown":
        if (this.open && ["panel", "menupopup"].includes(e.target.localName)) this.#popups.add(e.target);
        break;
      case "popuphidden":
        if (this.#popups.delete(e.target)) this.#later();
        break;
      case "pointerdown":
        if (!this.#popups.size && !this.#inside(e.target)) this.show(false);
        break;
    }
  }

  destroy() {
    this.show(false);
    this.#win.gBrowser.removeProgressListener(this.#progress);
    for (const zone of [this.#sidebar, this.#toolbox, this.#edge]) {
      for (const type of ZONE_EVENTS) zone.removeEventListener(type, this);
    }
    for (const type of WINDOW_EVENTS) this.#win.removeEventListener(type, this, true);
    this.#edge.remove();
  }
}
