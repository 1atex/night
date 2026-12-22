export class NightEdge {
  #win;
  #root;
  #edge;
  #zones;
  #timer;
  #progress;
  #hover;
  #popups = new Set();

  constructor(win, sidebar) {
    this.#win = win;
    const doc = win.document;
    this.#root = doc.documentElement;
    this.#edge = doc.createXULElement("box");
    this.#edge.id = "night-left-edge";
    this.#root.append(this.#edge);
    this.#zones = [sidebar, doc.getElementById("navigator-toolbox"),this.#edge];
    for (const zone of this.#zones) for (const type of ["pointerenter","pointerleave","focusin","focusout"])
      zone.addEventListener(type, this);
    for (const type of ["popupshowing","popuphidden","TabSelect","pointerdown"]) win.addEventListener(type,this,true);
    this.#progress = {onLocationChange: (progress,request,uri,flags) => {
      if (progress?.isTopLevel && !(flags & Ci.nsIWebProgressListener.LOCATION_CHANGE_SAME_DOCUMENT)) this.update(true);
    }};
    win.gBrowser.addProgressListener(this.#progress);
  }

  get active() { return this.#root.hasAttribute("night-edge"); }
  get open() { return this.#root.hasAttribute("night-edge-open"); }

  update(reset = false) {
    const enabled = Services.prefs.getBoolPref("night.ui.smart-sidebar",false) &&
      /^https?:/.test(this.#win.gBrowser.selectedBrowser?.currentURI?.spec);
    this.#root.toggleAttribute("night-edge",enabled);
    if (!enabled || reset) this.show(false);
  }

  show(open = true) {
    this.#win.clearTimeout(this.#timer);
    this.#root.toggleAttribute("night-edge-open", open && this.active);
  }

  #later() {
    this.#win.clearTimeout(this.#timer);
    this.#timer = this.#win.setTimeout(() => {
      if (!this.#hover && !this.#popups.size && !this.#zones.some(zone=>zone.matches(":focus-within")) &&
          !this.#root.hasAttribute("night-dragging")) this.show(false);
    }, 310);
  }

  handleEvent(e) {
    if (e.type === "TabSelect") { this.update(true); return; }
    if (e.type === "popuphidden") this.#popups.delete(e.target);
    if (!this.active) return;
    switch (e.type) {
      case "pointerenter":
        this.#hover = e.currentTarget;
        this.#win.clearTimeout(this.#timer);
        if (e.currentTarget === this.#edge) this.#timer = this.#win.setTimeout(()=>this.show(),100);
        break;
      case "pointerleave":
        if (this.#hover === e.currentTarget) this.#hover = null;
        this.#later();
        break;
      case "focusin": this.show(); break;
      case "focusout": case "popuphidden": this.#later(); break;
      case "popupshowing": if (this.open) this.#popups.add(e.target); break;
      case "pointerdown":
        if (!this.#popups.size && !this.#zones.some(zone=>zone.contains(e.target))) this.show(false);
        break;
    }
  }

  destroy() {
    this.show(false);
    this.#edge.remove();
    this.#win.gBrowser.removeProgressListener(this.#progress);
    for (const zone of this.#zones) for (const type of ["pointerenter","pointerleave","focusin","focusout"])
      zone.removeEventListener(type,this);
    for (const type of ["popupshowing","popuphidden","TabSelect","pointerdown"]) this.#win.removeEventListener(type,this,true);
  }
}
