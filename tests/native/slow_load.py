import argparse
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

from marionette_driver.marionette import Marionette
from smoke import wait_for


class Site(BaseHTTPRequestHandler):
    release = threading.Event()
    stalled = 0

    def log_message(self, *_):
        pass

    def do_GET(self):
        if self.path == '/slow':
            Site.stalled += 1
            if Site.stalled == 1:
                Site.release.wait(30)
        body = b'<!doctype html><title>Connected</title><link rel="icon" href="data:,">'
        self.send_response(200)
        self.send_header('Content-Type', 'text/html')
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
