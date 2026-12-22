const pending = new WeakMap();
const retries = new WeakMap();
const DELAY_MS = 6000;
const CACHE_TIMEOUT_MS = 2500;

function observe(subject, topic) {
  const channel = subject.QueryInterface(Ci.nsIHttpChannel);
  if (channel.loadInfo.externalContentPolicyType !== Ci.nsIContentPolicy.TYPE_DOCUMENT) return;
  const context = channel.loadInfo.browsingContext;
  if (!context || context !== context.top) return;
  const browser = context.embedderElement;
  if (!browser) return;
  const key = browser.permanentKey;
  if (!key) return;
  if (topic === "http-on-stop-request") {
    if (pending.get(key)?.channel.channelId !== channel.channelId) return;
    pending.delete(key);
  } else {
    const retry = retries.get(key);
    retries.delete(key);
    const matches = !!retry && Date.now() < retry.until && channel.requestMethod === "GET" &&
      channel.URI.equalsExceptRef(retry.uri);
    const fresh = matches && retry.kind === "connection";
    if (fresh) {
      const http = channel.QueryInterface(Ci.nsIHttpChannelInternal);
      http.allowSpdy = false;
      http.allowHttp3 = false;
      http.allowAltSvc = false;
      channel.loadFlags |= Ci.nsIRequest.LOAD_FRESH_CONNECTION;
    }
    pending.set(key, {channel, started: Date.now(), fresh, cacheRetry: matches && retry.kind === "cache"});
  }
  const win = browser.ownerDocument.defaultView;
  if (win?.gBrowser?.selectedBrowser === browser) win.gNightBrowser?.loading?.refresh();
}

Services.obs.addObserver(observe, "http-on-opening-request");
Services.obs.addObserver(observe, "http-on-stop-request");

export function loadingPage(browser) {
  const request = pending.get(browser.permanentKey)?.channel;
  return request?.isPending() && !request.URI.userPass ? request.URI : null;
}

function fromCache(channel) {
  try { return channel.QueryInterface(Ci.nsICacheInfoChannel).isFromCache(); } catch { return false; }
}

function responseStatus(channel) {
  try { return channel.responseStatus; } catch { return null; }
}

function phase(channel) {
  const timing = channel.QueryInterface(Ci.nsITimedChannel);
  if (timing.responseStartTime || timing.finalResponseHeadersStartTime) return null;
  if (fromCache(channel) || (timing.cacheReadStartTime && !timing.cacheReadEndTime)) return ["cache", "Читаем кэш страницы"];
  if (responseStatus(channel)) return ["headers", "Получены заголовки ответа"];
  if (timing.requestStartTime) return ["response", "Ждём ответ сайта"];
  if (timing.secureConnectionStartTime && !timing.connectEndTime) return ["tls", "Устанавливаем защищённое соединение"];
  if (timing.connectStartTime && !timing.connectEndTime) return ["connect", "Подключаемся к сайту"];
  if (timing.domainLookupStartTime && !timing.domainLookupEndTime) return ["dns", "Ищем адрес сайта"];
  if (timing.dispatchFetchEventStartTime && !timing.dispatchFetchEventEndTime) return ["worker", "Ждём ответ Service Worker"];
  return ["start", "Ждём отправку запроса"];
}

function diagnostics({channel, started, fresh, cacheRetry}) {
  const timing = channel.QueryInterface(Ci.nsITimedChannel);
  const duration = (start, end) => start ? Math.max(0, Math.round((end || Date.now() * 1000) / 1000 - start / 1000)) : null;
  let protocol = "";
  try { protocol = channel.protocolVersion; } catch {}
  return {
    stage: phase(channel)?.[0] ?? "received",
    elapsedMs: Date.now() - started,
    dnsMs: duration(timing.domainLookupStartTime, timing.domainLookupEndTime),
    connectMs: duration(timing.connectStartTime, timing.connectEndTime),
    tlsMs: duration(timing.secureConnectionStartTime, timing.connectEndTime),
    waitMs: duration(timing.requestStartTime, timing.responseStartTime),
    protocol: protocol || null,
    fromCache: fromCache(channel),
    responseStatus: responseStatus(channel),
    cacheRetry: !!cacheRetry,
    fresh,
    http3Enabled: Services.prefs.getBoolPref("network.http.http3.enable", true),
    proxyMode: Services.prefs.getIntPref("network.proxy.type", 5),
    dnsMode: Services.prefs.getIntPref("network.trr.mode", 0),
    serviceWorker: !!timing.dispatchFetchEventStartTime,
  };
}

function canRetry(channel) {
  return channel.requestMethod === "GET" && !channel.URI.userPass &&
    (channel.URI.schemeIs("https") || channel.URI.schemeIs("http")) &&
    !(channel instanceof Ci.nsIUploadChannel && channel.uploadStream);
}

function recoverCache(browser, entry) {
  const {channel} = entry;
  const timing = channel.QueryInterface(Ci.nsITimedChannel);
  const info = channel.loadInfo;
  const principal = info.triggeringPrincipal;
  const blocked = Ci.nsICachingChannel.LOAD_ONLY_FROM_CACHE | Ci.nsICachingChannel.LOAD_NO_NETWORK_IO |
    Ci.nsIRequest.LOAD_BYPASS_CACHE;
  if (entry.cacheRetry || entry.fresh || entry.attempted || !canRetry(channel) ||
      Services.io.offline || (channel.loadFlags & blocked) || !fromCache(channel) ||
      timing.requestStartTime || timing.dispatchFetchEventStartTime || timing.cacheReadEndTime ||
      responseStatus(channel) !== 200 || !channel.originalURI.equalsExceptRef(channel.URI) ||
      info.isFormSubmission || info.redirectChainIncludingInternalRedirects?.length ||
      !(principal?.isSystemPrincipal || principal?.isNullPrincipal) || channel.referrerInfo?.originalReferrer ||
      !browser.webProgress.isLoadingDocument) return false;
  const documentURI = browser.browsingContext?.currentWindowGlobal?.documentURI;
  if (!documentURI || documentURI.equalsExceptRef(channel.URI)) return false;
  entry.attempted = true;
  const key = browser.permanentKey;
  retries.set(key, {uri: channel.URI, kind: "cache", until: Date.now() + 3000});
  try {
    browser.loadURI(channel.URI, {triggeringPrincipal: principal, loadFlags: Ci.nsIWebNavigation.LOAD_FLAGS_BYPASS_CACHE});
    return true;
  } catch {
    retries.delete(key);
    return false;
  }
}

export class NightLoading {
  #win;
  #timer;
  #panel;
  #current;

  constructor(win) {
    this.#win = win;
    win.gBrowser.tabContainer.addEventListener("TabSelect", this);
    this.refresh();
  }

  handleEvent() { this.refresh(); }

  refresh() {
    const win = this.#win;
    win.clearTimeout(this.#timer);
    const browser = win.gBrowser.selectedBrowser;
    const entry = pending.get(browser?.permanentKey);
    if (this.#current !== entry || entry?.dismissed) {
      this.#panel?.remove();
      this.#panel = this.#current = null;
    }
    if (!entry || entry.dismissed) return;
    const elapsed = Date.now() - entry.started;
    if (elapsed < CACHE_TIMEOUT_MS) {
      this.#timer = win.setTimeout(() => this.refresh(), CACHE_TIMEOUT_MS - elapsed);
      return;
    }
    const {channel} = entry;
    const stage = channel.isPending() && phase(channel);
    if (!stage) {
      this.#panel?.remove();
      this.#panel = this.#current = null;
      pending.delete(browser.permanentKey);
      return;
    }
    if (stage[0] === "cache" && recoverCache(browser, entry)) return;
    if (elapsed < DELAY_MS) {
      this.#timer = win.setTimeout(() => this.refresh(), DELAY_MS - elapsed);
      return;
    }
    if (!this.#panel) this.#show(browser, entry);
    const status = stage[1] + " · " + channel.URI.asciiHost;
    if (this.#panel.firstChild.textContent !== status) this.#panel.firstChild.textContent = status;
    this.#timer = win.setTimeout(() => this.refresh(), 1000);
  }

  #show(browser, entry) {
    const win = this.#win, doc = win.document;
    const element = tag => doc.createElementNS("http://www.w3.org/1999/xhtml", tag);
    const panel = this.#panel = element("div");
    this.#current = entry;
    panel.id = "night-slow-load";
    const text = element("span");
    text.setAttribute("role", "status");
    panel.append(text);
    const {channel} = entry;
    const button = (label, title, action) => {
      const node = element("button");
      node.type = "button";
      node.textContent = label;
      node.title = title;
      node.setAttribute("aria-label", title);
      node.addEventListener("click", () => {
        if (win.gBrowser.selectedBrowser === browser && pending.get(browser.permanentKey) === entry)
          action(node);
      });
      panel.append(node);
      return node;
    };
    if (canRetry(channel)) button("Переподключиться", "Повторить через новое соединение по HTTP/1.1 с сохранением HTTPS", () => {
      if (!channel.isPending() || !phase(channel) || !canRetry(channel)) return;
      const uri = channel.URI;
      retries.set(browser.permanentKey, {uri, kind: "connection", until: Date.now() + 3000});
      browser.loadURI(uri, {
        triggeringPrincipal: Services.scriptSecurityManager.createNullPrincipal(browser.contentPrincipal.originAttributes),
        loadFlags: Ci.nsIWebNavigation.LOAD_FLAGS_BYPASS_CACHE,
      });
    }).className = "night-reconnect";
    button("Диагностика", "Скопировать этап загрузки и время без адреса и данных сайта", node => {
      const report = diagnostics(entry);
      Cc["@mozilla.org/widget/clipboardhelper;1"].getService(Ci.nsIClipboardHelper).copyString(JSON.stringify(report));
      node.textContent = "Скопировано";
    });
    button("×", "Скрыть", () => { entry.dismissed = true; this.refresh(); });
    doc.documentElement.append(panel);
  }

  destroy() {
    this.#win.clearTimeout(this.#timer);
    this.#win.gBrowser.tabContainer.removeEventListener("TabSelect", this);
    this.#panel?.remove();
  }
}
