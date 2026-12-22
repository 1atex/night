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
    const entry = pending.get(key);
    if (entry?.channel.channelId !== channel.channelId) return;
    if (Components.isSuccessCode(channel.status) && browser.webProgress?.isLoadingDocument) {
      entry.stopped = true;
    } else {
      pending.delete(key);
    }
  } else {
    const retry = retries.get(key);
    retries.delete(key);
    const matches = !!retry && Date.now() < retry.until && channel.requestMethod === "GET" &&
      channel.URI.equalsExceptRef(retry.uri);
    const cacheRetry = matches && retry.kind === "cache";
    if (cacheRetry) channel.loadFlags |= Ci.nsIRequest.INHIBIT_PERSISTENT_CACHING;
    if (matches) {
      const http = channel.QueryInterface(Ci.nsIHttpChannelInternal);
      http.allowSpdy = false;
      http.allowHttp3 = false;
      http.allowAltSvc = false;
      channel.loadFlags |= Ci.nsIRequest.LOAD_FRESH_CONNECTION;
    }
    pending.set(key, {
      channel, started: cacheRetry ? retry.started : Date.now(), fresh: matches, cacheRetry,
      initialDocument: browser.browsingContext?.currentWindowGlobal?.innerWindowId,
    });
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

export function recoverablePage(browser) {
  const request = pending.get(browser.permanentKey)?.channel;
  return request && canRetry(request) && !request.loadInfo.isFormSubmission ? request.URI : null;
}

function fromCache(channel) {
  try { return channel.QueryInterface(Ci.nsICacheInfoChannel).isFromCache(); } catch { return false; }
}

function responseStatus(channel) {
  try { return channel.responseStatus; } catch { return null; }
}

function phase(channel) {
  const timing = channel.QueryInterface(Ci.nsITimedChannel);
  if (timing.responseStartTime || timing.finalResponseHeadersStartTime)
    return ["document", "Получен ответ, ждём страницу"];
  if (fromCache(channel) || (timing.cacheReadStartTime && !timing.cacheReadEndTime)) return ["cache", "Читаем кэш страницы"];
  if (responseStatus(channel)) return ["headers", "Получены заголовки ответа"];
  if (timing.requestStartTime) return ["response", "Ждём ответ сайта"];
  if (timing.secureConnectionStartTime && !timing.connectEndTime) return ["tls", "Устанавливаем защищённое соединение"];
  if (timing.connectStartTime && !timing.connectEndTime) return ["connect", "Подключаемся к сайту"];
  if (timing.domainLookupStartTime && !timing.domainLookupEndTime) return ["dns", "Ищем адрес сайта"];
  if (timing.dispatchFetchEventStartTime && !timing.dispatchFetchEventEndTime) return ["worker", "Ждём ответ Service Worker"];
  return ["start", "Ждём отправку запроса"];
}

function extensionWaiting(channel) {
  try { return ChannelWrapper.get(channel).suspended; } catch { return false; }
}

function blockingListener(channel) {
  if (!extensionWaiting(channel)) return null;
  const {nightBlockingListener} = ChromeUtils.importESModule("resource://gre/modules/WebRequest.sys.mjs");
  return nightBlockingListener(ChannelWrapper.get(channel)) ?? null;
}

function extensionName(wait) {
  return WebExtensionPolicy.getByID(wait.id)?.name?.replace(/[\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]/g, " ").trim() || "";
}

function waitDuration(wait) {
  return Math.max(0, (wait.ended ?? Date.now()) - wait.started);
}

function diagnostics({channel, started, fresh, cacheRetry, stopped}, browser) {
  const timing = channel.QueryInterface(Ci.nsITimedChannel);
  const duration = (start, end) => start ? Math.max(0, Math.round((end || Date.now() * 1000) / 1000 - start / 1000)) : null;
  const wait = blockingListener(channel);
  let protocol = "";
  try { protocol = channel.protocolVersion; } catch {}
  return {
    stage: stopped ? "delivery" : phase(channel)[0],
    elapsedMs: Date.now() - started,
    dnsMs: duration(timing.domainLookupStartTime, timing.domainLookupEndTime),
    connectMs: duration(timing.connectStartTime, timing.connectEndTime),
    tlsMs: duration(timing.secureConnectionStartTime, timing.connectEndTime),
    waitMs: duration(timing.requestStartTime, timing.responseStartTime),
    protocol: protocol || null,
    fromCache: fromCache(channel),
    headersReceived: !!(timing.responseStartTime || timing.finalResponseHeadersStartTime),
    transferFinished: !!stopped,
    documentPending: !!browser.webProgress?.isLoadingDocument,
    extensionWaiting: extensionWaiting(channel),
    extensionName: wait ? extensionName(wait) || null : null,
    extensionEvent: wait?.kind ?? null,
    extensionWaitMs: wait ? waitDuration(wait) : null,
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
  if (entry.cacheRetry || entry.fresh || entry.attempted || !canRetry(channel) || extensionWaiting(channel) ||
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
  retries.set(key, {uri: channel.URI, kind: "cache", started: entry.started, until: Date.now() + 3000});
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
  #recent = new Map();
  #actionWait;
  #allowed = false;
  #disabling = false;

  get recentExtensions() {
    return [...this.#recent.values()].reverse().map(({name, wait}) => ({
      name, seconds: Math.floor(waitDuration(wait) / 1000),
    }));
  }

  constructor(win) {
    this.#win = win;
    win.gBrowser.tabContainer.addEventListener("TabSelect", this);
    win.gBrowser.addTabsProgressListener(this);
    this.refresh();
  }

  handleEvent() { this.refresh(); }

  onLocationChange(browser, progress, request, location, flags) {
    if (!progress?.isTopLevel || flags & Ci.nsIWebProgressListener.LOCATION_CHANGE_SAME_DOCUMENT) return;
    const entry = pending.get(browser.permanentKey);
    if (!entry || !location?.equalsExceptRef(entry.channel.URI)) return;
    const current = browser.browsingContext?.currentWindowGlobal;
    if (current?.documentURI?.equalsExceptRef(location) && current.innerWindowId !== entry.initialDocument)
      this.#finish(browser);
  }

  onStateChange(browser, progress, request, flags) {
    const listener = Ci.nsIWebProgressListener;
    if (progress?.isTopLevel && flags & listener.STATE_STOP && flags & listener.STATE_IS_NETWORK &&
        pending.get(browser.permanentKey)?.stopped && !browser.webProgress?.isLoadingDocument)
      this.#finish(browser);
  }

  #finish(browser) {
    pending.delete(browser.permanentKey);
    if (browser === this.#win.gBrowser.selectedBrowser) this.refresh();
  }

  refresh() {
    const win = this.#win;
    win.clearTimeout(this.#timer);
    const browser = win.gBrowser.selectedBrowser;
    const entry = pending.get(browser?.permanentKey);
    if (this.#current !== entry || entry?.dismissed) {
      this.#panel?.remove();
      this.#panel = this.#current = this.#actionWait = null;
      this.#allowed = false;
    }
    if (!entry || entry.dismissed) return;
    const elapsed = Date.now() - entry.started;
    if (elapsed < CACHE_TIMEOUT_MS) {
      this.#timer = win.setTimeout(() => this.refresh(), CACHE_TIMEOUT_MS - elapsed);
      return;
    }
    const {channel} = entry;
    const current = browser.browsingContext?.currentWindowGlobal;
    const committed = current && current.innerWindowId !== entry.initialDocument &&
      current.documentURI?.equalsExceptRef(channel.URI);
    if (committed || (!channel.isPending() && !browser.webProgress?.isLoadingDocument)) {
      this.#finish(browser);
      return;
    }
    const stage = entry.stopped ? ["delivery", "Передаём страницу во вкладку"] : phase(channel);
    if (stage[0] === "cache" && !entry.attempted && channel.isPending()) {
      try {
        recoverCache(browser, entry);
        if (pending.get(browser.permanentKey) !== entry) return;
      } catch {
        entry.attempted = true;
      }
    }
    const wait = blockingListener(channel);
    const name = wait && extensionName(wait);
    const remaining = name ? CACHE_TIMEOUT_MS - waitDuration(wait) : Infinity;
    const slow = remaining <= 0;
    if (elapsed < DELAY_MS && !slow) {
      this.#timer = win.setTimeout(() => this.refresh(), Math.min(remaining, DELAY_MS - elapsed));
      return;
    }
    if (!this.#panel) this.#show(browser, entry);
    const reconnect = this.#panel.querySelector(".night-reconnect");
    if (reconnect) reconnect.hidden = !!(wait || entry.stopped || responseStatus(channel));
    if (slow && this.#recent.get(wait.id)?.wait !== wait) {
      this.#recent.delete(wait.id);
      this.#recent.set(wait.id, {name, wait});
      if (this.#recent.size > 5) this.#recent.delete(this.#recent.keys().next().value);
    }
    const action = this.#panel.querySelector(".night-disable-addon");
    const candidate = slow && wait.kind !== "onAuthRequired" ? wait : null;
    if (this.#actionWait !== candidate) {
      this.#actionWait = candidate;
      this.#allowed = false;
      if (candidate) this.#getDisableTarget(candidate).then(addon => {
        if (this.#actionWait !== candidate || !action.isConnected) return;
        this.#allowed = !!addon;
        action.hidden = !this.#allowed;
      }).catch(() => {});
    }
    action.hidden = !this.#allowed;
    action.disabled = this.#disabling;
    const status = slow ? `Ждём «${name}» · ${Math.floor(waitDuration(wait) / 1000)} с` :
      (extensionWaiting(channel) ? "Ждём расширение" : stage[1]) + " · " + channel.URI.asciiHost;
    const label = this.#panel.firstChild;
    if (label.textContent !== status) label.title = label.textContent = status;
    this.#timer = win.setTimeout(() => this.refresh(), 1000);
  }

  async #getDisableTarget(wait) {
    const {AddonManager} = ChromeUtils.importESModule("resource://gre/modules/AddonManager.sys.mjs");
    const addon = await AddonManager.getAddonByID(wait.id);
    if (!addon?.isActive || addon.type !== "extension" || addon.isSystem || addon.isBuiltin ||
        !(addon.permissions & AddonManager.PERM_CAN_DISABLE)) return null;
    return addon;
  }

  async #disable(browser, entry, node) {
    const wait = this.#actionWait;
    const win = this.#win;
    const current = () => node.isConnected && win.gBrowser.selectedBrowser === browser &&
      pending.get(browser.permanentKey) === entry && blockingListener(entry.channel) === wait;
    if (!wait || !this.#allowed || this.#disabling || !current()) return;
    this.#disabling = node.disabled = true;
    try {
      const addon = await this.#getDisableTarget(wait);
      if (!addon || !current()) return;
      const title = "Отключить расширение?";
      const message = `«${extensionName(wait)}» (${wait.id}) перестанет работать на всех сайтах этого профиля. Настройки сохранятся. Включить расширение снова можно на странице about:addons.`;
      if (Services.prompt.confirm(win, title, message) && current()) await addon.disable();
    } catch (error) {
      if (!win.closed) Services.prompt.alert(win, "Не удалось отключить расширение", error.message);
    } finally {
      this.#disabling = node.disabled = false;
      if (!win.closed) this.refresh();
    }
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
    if (!entry.stopped && canRetry(channel) && !responseStatus(channel)) button("Переподключиться", "Повторить через новое соединение по HTTP/1.1 с сохранением HTTPS", () => {
      if (!channel.isPending() || responseStatus(channel) || !canRetry(channel)) return;
      const uri = channel.URI;
      retries.set(browser.permanentKey, {uri, kind: "connection", until: Date.now() + 3000});
      browser.loadURI(uri, {
        triggeringPrincipal: Services.scriptSecurityManager.createNullPrincipal(browser.contentPrincipal.originAttributes),
        loadFlags: Ci.nsIWebNavigation.LOAD_FLAGS_BYPASS_CACHE,
      });
    }).className = "night-reconnect";
    const disable = button("Отключить…", "Отключить задерживающее расширение в этом профиле",
      node => this.#disable(browser, entry, node));
    disable.className = "night-disable-addon";
    disable.hidden = true;
    button("Диагностика", "Скопировать этап загрузки и имя ожидаемого расширения без адреса сайта", node => {
      const report = diagnostics(entry, browser);
      Cc["@mozilla.org/widget/clipboardhelper;1"].getService(Ci.nsIClipboardHelper).copyString(JSON.stringify(report));
      node.textContent = "Скопировано";
    });
    if (Services.appinfo.OS === "WINNT" && Services.prefs.getBoolPref("night.import.completed", false)) {
      const {NightProfiles} = ChromeUtils.importESModule("resource:///modules/night/NightProfiles.sys.mjs");
      const {PrivateBrowsingUtils} = ChromeUtils.importESModule("resource://gre/modules/PrivateBrowsingUtils.sys.mjs");
      if (NightProfiles.context.managed && !PrivateBrowsingUtils.isWindowPrivate(win))
        button("Чистый профиль", "Открыть вкладки в отдельном профиле", async node => {
          node.disabled = true;
          try { await NightProfiles.openCleanWindow(win); }
          catch (error) { Services.prompt.alert(win, "Профили", error.message); }
          finally { node.disabled = false; }
        });
    }
    button("×", "Скрыть", () => { entry.dismissed = true; this.refresh(); });
    doc.documentElement.append(panel);
  }

  destroy() {
    this.#recent.clear();
    this.#win.clearTimeout(this.#timer);
    this.#win.gBrowser.removeTabsProgressListener(this);
    this.#win.gBrowser.tabContainer.removeEventListener("TabSelect", this);
    this.#panel?.remove();
  }
}
