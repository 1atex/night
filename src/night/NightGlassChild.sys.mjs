export class NightGlassChild extends JSWindowActorChild {
  #sheet = null;

  handleEvent(event) {
    if (event.type === "pageshow") this.sendAsyncMessage("NightGlass:Ready");
    else this.#clear();
  }

  receiveMessage(message) {
    if (message.name === "NightGlass:Hide") {
      this.#clear();
      return;
    }
    if (message.name !== "NightGlass:Show" || this.#sheet) return;
    const sheet = message.data === "home" ? "glass-home.css" : "glass-youtube.css";
    const uri = "chrome://browser/content/night/" + sheet;
    const utils = this.contentWindow.windowUtils;
    utils.loadSheetUsingURIString(uri, utils.USER_SHEET);
    this.#sheet = uri;
  }

  #clear() {
    if (!this.#sheet) return;
    const utils = this.contentWindow.windowUtils;
    utils.removeSheetUsingURIString(this.#sheet, utils.USER_SHEET);
    this.#sheet = null;
  }
}
