import argparse
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

from marionette_driver.marionette import Marionette
from smoke import wait_for


class Site(BaseHTTPRequestHandler):
    release = threading.Event()
    stalled = 0
    cached = 0
    delivered = 0

    def log_message(self, *_):
        pass

    def do_GET(self):
        if self.path == '/cached':
            Site.cached += 1
        if self.path == '/delivery':
            Site.delivered += 1
        if self.path == '/slow':
            Site.stalled += 1
            if Site.stalled == 1:
                Site.release.wait(30)
        body = b'<!doctype html><title>Connected</title><link rel="icon" href="data:,">'
        self.send_response(200)
        self.send_header('Content-Type', 'text/html')
        if self.path == '/cached':
            self.send_header('Cache-Control', 'public, max-age=3600')
        self.send_header('Content-Length', str(len(body)))
        try:
            self.end_headers()
            self.wfile.write(body)
        except OSError:
            pass


def run(binary, app_ini, output):
    output.mkdir(parents=True, exist_ok=True)
    server = ThreadingHTTPServer(('127.0.0.1', 0), Site)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    origin = f'http://127.0.0.1:{server.server_port}'
    client = Marionette(bin=binary, headless=True, prefs={'night.onboarding.completed': True},
                        app_args=['-app', app_ini], gecko_log=str(output/'slow-load-gecko.log'))

    def chrome(script, *args):
        client.set_context('chrome')
        return client.execute_script("""
          const w=Services.wm.getMostRecentWindow('navigator:browser'),d=w.document,b=w.gBrowser,
            s=w.gNightBrowser?.shell,panel=d.getElementById('night-slow-load');
        """ + script, script_args=list(args))

    try:
        client.start_session()
        wait_for(lambda: chrome("return !!s;"))
        chrome("w.original=b.selectedTab; w.slow=s.workspaces.newTab(arguments[0]+'/before');", origin)
        wait_for(lambda: chrome('return w.slow.label==="Connected" && !w.slow.hasAttribute("busy");'))
        chrome("""
          w.attempts=[];
          w.checkChannel = subject => {
            const req = subject.QueryInterface(Ci.nsIHttpChannel);
            if (req.loadInfo.externalContentPolicyType !== Ci.nsIContentPolicy.TYPE_DOCUMENT ||
                req.URI.prePath !== arguments[0]) return;
            req.QueryInterface(Ci.nsIHttpChannelInternal);
            w.attempts.push([req.allowSpdy, req.allowHttp3, req.allowAltSvc, !!(req.loadFlags & Ci.nsIRequest.LOAD_FRESH_CONNECTION)]);
          };
          Services.obs.addObserver(w.checkChannel, 'http-on-before-connect');
          b.selectedBrowser.loadURI(Services.io.newURI(arguments[0]+'/slow'), {
            triggeringPrincipal: b.selectedBrowser.contentPrincipal
          });
        """, origin)
        wait_for(lambda: Site.stalled == 1)
        assert not chrome('return !!panel;')
        wait_for(lambda: chrome('return panel?.textContent.includes("Ждём ответ сайта");'))
        assert Site.stalled == 1
        chrome('b.selectedTab=w.original;')
        wait_for(lambda: chrome('return !panel;'))
        chrome('b.selectedTab=w.slow;')
        wait_for(lambda: chrome('return !!panel?.querySelector(".night-reconnect");'))
        chrome('panel.querySelector(".night-reconnect").click();')
        wait_for(lambda: chrome('return b.selectedTab.label==="Connected" && !panel && !b.selectedTab.hasAttribute("busy");'))
        assert Site.stalled == 2
        chrome('s.workspaces.newTab(arguments[0]+"/fast");', origin)
        wait_for(lambda: chrome('return b.selectedTab.label==="Connected" && !panel;'))
        attempts = chrome('Services.obs.removeObserver(w.checkChannel,"http-on-before-connect");return w.attempts;')
        assert len(attempts) == 3 and attempts[0] == attempts[2] and attempts[1] == [False,False,False,True], attempts
        print('PASS: stalled navigation is scoped to its tab, manual retry uses a fresh connection, next load is unchanged')
        chrome('w.seed=s.workspaces.newTab(arguments[0]+"/cached");', origin)
        wait_for(lambda: chrome('return w.seed.label==="Connected" && !w.seed.hasAttribute("busy");'))
        assert Site.cached == 1
        chrome("""
          w.cacheFlags=[];
          w.holdNext=true;
          w.cacheObserver=(subject,topic)=>{
            const req=subject.QueryInterface(Ci.nsIHttpChannel);
            if (req.URI.spec!==arguments[0]+"/cached") return;
            if (topic==="http-on-opening-request") {
              w.cacheFlags.push(!!(req.loadFlags & Ci.nsIRequest.LOAD_BYPASS_CACHE));
            } else if (w.holdNext) {
              w.holdNext=false;
              req.suspend();
              w.heldCache=req;
            }
          };
          Services.obs.addObserver(w.cacheObserver,"http-on-opening-request");
          Services.obs.addObserver(w.cacheObserver,"http-on-examine-cached-response");
          w.reader=s.workspaces.newTab(arguments[0]+"/cached");
        """, origin)
        try:
            wait_for(lambda: chrome('return !!w.heldCache;'))
            assert chrome("""
              const req=w.heldCache, timing=req.QueryInterface(Ci.nsITimedChannel);
              return req.QueryInterface(Ci.nsICacheInfoChannel).isFromCache() &&
                !!req.protocolVersion && !timing.requestStartTime && !timing.responseStartTime &&
                !timing.dispatchFetchEventStartTime && !timing.domainLookupStartTime;
            """)
            chrome('b.selectedTab=w.seed;')
            time.sleep(3)
            assert Site.cached == 1 and chrome('return b.selectedTab===w.seed && !panel;')
            chrome('b.selectedTab=w.reader;')
            wait_for(lambda: chrome('return b.selectedTab===w.reader && w.reader.label==="Connected" && !w.reader.hasAttribute("busy") && !panel;'))
            assert Site.cached == 2 and chrome('return w.cacheFlags;') == [False, True]
            chrome('w.heldCache.resume(); w.heldCache=null;')
            chrome('w.hit=s.workspaces.newTab(arguments[0]+"/cached");', origin)
            wait_for(lambda: chrome('return w.hit.label==="Connected" && !w.hit.hasAttribute("busy");'))
            assert Site.cached == 2, 'The next normal navigation did not use the refreshed cache'
            print('PASS: selected stalled cache hit recovers once, background tab and subsequent cache hits are preserved')
            chrome('b.selectedTab=w.seed;')
            wait_for(lambda: chrome('return b.discardBrowser(w.hit,false);'))
            wait_for(lambda: chrome('return w.hit.hasAttribute("pending");'))
            chrome('w.cacheFlags=[]; w.holdNext=true; b.selectedTab=w.hit;')
            wait_for(lambda: chrome('return !!w.heldCache;'))
            wait_for(lambda: chrome("""
              return b.selectedTab===w.hit && !w.hit.hasAttribute("pending") && !w.hit.hasAttribute("busy") &&
                w.hit.label==="Connected" && !panel;
            """))
            assert Site.cached == 3 and chrome('return w.cacheFlags;') == [False, True]
            print('PASS: a sleeping tab with a stalled cached document recovers without user action')
        finally:
            chrome("""
              Services.obs.removeObserver(w.cacheObserver,"http-on-opening-request");
              Services.obs.removeObserver(w.cacheObserver,"http-on-examine-cached-response");
              w.heldCache?.resume();
            """)
        chrome("""
          w.pauseDelivery=req=>{
            req.QueryInterface(Ci.nsIHttpChannel);
            if (req.URI.spec!==arguments[0]+"/delivery" || w.delivery) return;
            w.delivery=req;
            req.suspend();
          };
          Services.obs.addObserver(w.pauseDelivery,"http-on-examine-response");
          w.waiting=s.workspaces.newTab(arguments[0]+"/delivery");
        """, origin)
        try:
            wait_for(lambda: chrome('return !!w.delivery;'))
            wait_for(lambda: chrome('return panel?.textContent.includes("Получен ответ");'))
            assert chrome("""
              return w.delivery.responseStatus===200 && !panel.querySelector(".night-reconnect") &&
                b.selectedBrowser.browsingContext.currentWindowGlobal.documentURI.spec==="about:blank" &&
                panel.textContent.includes("Диагностика") && panel.getBoundingClientRect().width>0;
            """)
            chrome('b.selectedTab=w.seed;')
            wait_for(lambda: chrome('return !panel;'))
            chrome('b.selectedTab=w.waiting;')
            wait_for(lambda: chrome('return panel?.textContent.includes("Диагностика");'))
        finally:
            chrome('Services.obs.removeObserver(w.pauseDelivery,"http-on-examine-response"); w.delivery?.resume();')
        wait_for(lambda: chrome('return !panel && w.waiting.label==="Connected" && !w.waiting.hasAttribute("busy");'))
        assert Site.delivered == 1
        print('PASS: HTTP headers do not hide diagnostics before document delivery or cause a second request')
    finally:
        Site.release.set()
        client.cleanup()
        server.shutdown()
        server.server_close()


if __name__ == '__main__':
    parser = argparse.ArgumentParser()
    parser.add_argument('--binary', required=True)
    parser.add_argument('--app-ini', required=True)
    parser.add_argument('--output', type=Path, required=True)
    args = parser.parse_args()
    run(args.binary, args.app_ini, args.output)
