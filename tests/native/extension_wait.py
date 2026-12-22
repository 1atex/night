import argparse
import json
import tempfile
import threading
import zipfile
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

from marionette_driver.addons import Addons
from marionette_driver.errors import NoAlertPresentException
from marionette_driver.marionette import Marionette
from smoke import wait_for


class Site(BaseHTTPRequestHandler):
    def log_message(self, *_):
        pass

    def do_GET(self):
        self.server.requests.append(self.path)
        self.send_response(200)
        self.send_header('Content-Type', 'text/html')
        self.send_header('Cache-Control', 'no-store')
        self.end_headers()
        self.wfile.write(b'<!doctype html><title>Arrived</title><link rel="icon" href="data:,">')


def install(browser, directory, name, delay):
    addon_id = name.lower() + '@night.example'
    path = Path(directory) / (name + '.xpi')
    manifest = {
        'name': name, 'version': '1.0', 'manifest_version': 2,
        'browser_specific_settings': {'gecko': {'id': addon_id}},
        'permissions': ['webRequest', 'webRequestBlocking', 'http://127.0.0.1/*'],
        'background': {'scripts': ['background.js']},
    }
    with zipfile.ZipFile(path, 'w') as archive:
        archive.writestr('manifest.json', json.dumps(manifest))
        archive.writestr('background.js', """
          browser.webRequest.onHeadersReceived.addListener(
            () => new Promise(resolve => setTimeout(() => resolve({}), %d)),
            {urls: ['http://127.0.0.1/*'], types: ['main_frame']}, ['blocking']);
        """ % delay)
    assert Addons(browser).install(str(path), temp=True) == addon_id
    return addon_id


def run(binary, app_ini, output):
    output.mkdir(parents=True, exist_ok=True)
    server = ThreadingHTTPServer(('127.0.0.1', 0), Site)
    server.requests = []
    threading.Thread(target=server.serve_forever, daemon=True).start()
    url = f'http://127.0.0.1:{server.server_port}/slow'
    browser = Marionette(bin=binary, headless=True, prefs={'night.onboarding.completed': True},
                         app_args=['-app', app_ini], gecko_log=str(output/'extension-wait.log'))

    def chrome(script, *args):
        browser.set_context('chrome')
        return browser.execute_script("""
          const w=Services.wm.getMostRecentWindow('navigator:browser'), b=w.gBrowser, s=w.gNightBrowser?.shell,
            panel=w.document.getElementById('night-slow-load'), action=panel?.querySelector('.night-disable-addon');
        """ + script, script_args=list(args))

    def prompt():
        try:
            return browser.switch_to_alert().text
        except NoAlertPresentException:
            return None

    fixture = tempfile.TemporaryDirectory(ignore_cleanup_errors=True)
    try:
        browser.start_session({'unhandledPromptBehavior': 'ignore'})
        wait_for(lambda: chrome("return !!s;"))
        delayed = install(browser, fixture.name, 'Delayed', 120000)
        fast = install(browser, fixture.name, 'Prompt', 80)
        wait_for(lambda: chrome("""
          return arguments[0].every(id => WebExtensionPolicy.getByID(id)?.extension?.backgroundState === "running");
        """, [delayed, fast]))
        chrome("w.original=b.selectedTab; w.waiting=s.workspaces.newTab(arguments[0]);", url)
        wait_for(lambda: chrome('return action && !action.hidden && panel.textContent.includes("Delayed");'))
        assert chrome('return !panel.textContent.includes("Prompt") && action.getBoundingClientRect().width>0;')
        chrome('b.selectedTab=w.original;')
        wait_for(lambda: chrome('return !panel;'))
        chrome('b.selectedTab=w.waiting;')
        wait_for(lambda: chrome('return action && !action.hidden;'))
        report = json.loads(chrome("""
          [...panel.querySelectorAll("button")].find(node=>node.textContent==="Диагностика").click();
          const clip=Cc["@mozilla.org/widget/transferable;1"].createInstance(Ci.nsITransferable);
          clip.init(null); clip.addDataFlavor("text/plain");
          Services.clipboard.getData(clip,Ci.nsIClipboard.kGlobalClipboard);
          const data={}; clip.getTransferData("text/plain",data);
          return data.value.QueryInterface(Ci.nsISupportsString).data;
        """))
        assert report['extensionWaiting'] and report['extensionName'] == 'Delayed', report
        assert report['extensionEvent'] == 'onHeadersReceived' and report['extensionWaitMs'] >= 2500
        assert report['responseStatus'] == 200 and '127.0.0.1' not in str(report)
        chrome('action.click();')
        assert delayed in wait_for(prompt)
        browser.switch_to_alert().dismiss()
        wait_for(lambda: chrome('return action && !action.disabled && !!WebExtensionPolicy.getByID(arguments[0]);', delayed))
        chrome('action.click();')
        assert delayed in wait_for(prompt)
        browser.switch_to_alert().accept()
        wait_for(lambda: chrome('return !panel && w.waiting.label==="Arrived" && !w.waiting.hasAttribute("busy");'))
        assert chrome('return !WebExtensionPolicy.getByID(arguments[0]) && !!WebExtensionPolicy.getByID(arguments[1]);', delayed, fast)
        assert server.requests.count('/slow') == 1, server.requests
        recent = chrome('return w.gNightBrowser.loading.recentExtensions;')
        assert len(recent) == 1 and recent[0]['name'] == 'Delayed' and recent[0]['seconds'] >= 2, recent
        print('PASS: identifies only the pending handler, respects cancellation, disables on confirmation and finishes the original request')
    finally:
        browser.cleanup()
        fixture.cleanup()
        server.shutdown()
        server.server_close()


if __name__ == '__main__':
    parser = argparse.ArgumentParser()
    parser.add_argument('--binary', required=True)
    parser.add_argument('--app-ini', required=True)
    parser.add_argument('--output', type=Path, required=True)
    args = parser.parse_args()
    run(args.binary, args.app_ini, args.output)
