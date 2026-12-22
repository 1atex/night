import argparse
import hashlib
import json
from pathlib import Path

from marionette_driver.addons import Addons
from marionette_driver.marionette import Marionette

from smoke import wait_for


def run(binary, app_ini, output, fixtures):
    output.mkdir(parents=True, exist_ok=True)
    records = json.loads(Path(__file__).with_name('import-fixtures.json').read_text())['popups']
    browser = Marionette(bin=binary, headless=True, app_args=['-app', app_ini],
                         prefs={'night.onboarding.completed': True},
                         gecko_log=str(output/'extension-popups.log'))

    def chrome(script, *args):
        return browser.execute_script("""
          const w=Services.wm.getMostRecentWindow('navigator:browser'), d=w.document;
          const popup=d.querySelector('panel browser.webextension-popup-browser:not(.webextension-preload-browser)');
        """ + script, script_args=list(args))

    def open_popup(key, extension_id):
        chrome("""
          const {CustomizableUI}=ChromeUtils.importESModule("moz-src:///browser/components/customizableui/CustomizableUI.sys.mjs");
          const {ExtensionCommon}=ChromeUtils.importESModule("resource://gre/modules/ExtensionCommon.sys.mjs");
          w.testAction=ExtensionCommon.makeWidgetId(arguments[0]) + "-browser-action";
          CustomizableUI.addWidgetToArea(w.testAction, CustomizableUI.AREA_NAVBAR);
        """, extension_id)
        x, y = wait_for(lambda: chrome("""
          const button=d.getElementById(w.testAction)?.querySelector(".webextension-browser-action");
          const r=button?.getBoundingClientRect();
          if (!r?.width || r.left < 0 || !r.height) return null;
          return [Math.round(r.x+r.width/2), Math.round(r.y+r.height/2)];
        """))
        mouse = browser.actions.sequence('pointer', 'mouse')
        mouse.pointer_move(x=x, y=y, origin='viewport').pause(200).pointer_down(button=0).pointer_up(button=0).perform()
        wait_for(lambda: chrome("""
          const policy=WebExtensionPolicy.getByID(arguments[0]);
          return popup?.closest("panel").state === "open" && popup.currentURI.schemeIs("moz-extension") &&
            popup.currentURI.host === policy.mozExtensionHostname && policy.extension.backgroundState === "running" &&
            !popup.parentNode.hasAttribute("night-extension-loading") && popup.clientWidth >= 200 && popup.clientHeight >= 200;
        """, extension_id), timeout=25)
        ready = browser.execute_async_script("""
          const done=arguments[arguments.length-1], w=Services.wm.getMostRecentWindow("navigator:browser");
          const popup=w.document.querySelector('panel browser.webextension-popup-browser:not(.webextension-preload-browser)');
          const mm=popup.messageManager;
          function result({data}) {
            mm.removeMessageListener("NightTest:Rendered", result);
            done(data);
          }
          mm.addMessageListener("NightTest:Rendered",result);
          mm.loadFrameScript("data:application/javascript;charset=utf-8,"+encodeURIComponent(`
            (() => {
              const doc=content.document;
              let attempts=100;
              function check() {
                const visible=element => element.getBoundingClientRect().width>0 && element.textContent.trim();
                const ready=doc.body && content.getComputedStyle(doc.body).opacity==="1" &&
                  !doc.getElementById("loading") && [...doc.querySelectorAll("button, a")].some(visible);
                if (ready || !--attempts) sendAsyncMessage("NightTest:Rendered", !!ready);
                else content.setTimeout(check, 100);
              }
              check();
            })();
          `), false);
        """)
        assert ready, f'{key} did not render its actions'
        chrome('popup.closest("panel").hidePopup();')
        wait_for(lambda: chrome('return !popup;'))
        print(f"PASS: {key} {records[key]['version']} rendered actions after startup", flush=True)

    try:
        browser.start_session()
        browser.set_window_rect(width=1360, height=900)
        for key, record in records.items():
            path = fixtures / (key + '.xpi')
            with path.open('rb') as stream:
                assert hashlib.file_digest(stream, "sha256").hexdigest() == record['sha256']
            installed = Addons(browser).install(str(path.resolve()), temp=False)
            assert installed == record['id'], installed
        browser.restart(clean=False)
        browser.set_context("chrome")
        wait_for(lambda: chrome('return !!w.gNightBrowser?.shell;'))
        chrome('w.gBrowser.selectedTab=w.gBrowser.addTrustedTab("about:home");')
        wait_for(lambda: chrome('return w.gBrowser.selectedBrowser.currentURI.spec==="about:home" && !w.gNightBrowser.shell.edge.active;'))
        for key, record in records.items():
            wait_for(lambda: chrome('return !!WebExtensionPolicy.getByID(arguments[0])?.extension;', record['id']))
            if key == 'foxyproxy-standard':
                stopped = browser.execute_async_script("""
                  const done=arguments[arguments.length-1], ext=WebExtensionPolicy.getByID(arguments[0]).extension;
                  if (ext.backgroundState==="stopped") done("stopped");
                  else ext.terminateBackground({disableResetIdleForTest:true}).then(() => done(ext.backgroundState), e => done(String(e)));
                """, script_args=[record['id']])
                assert stopped == 'stopped', stopped
            open_popup(key, record['id'])
    finally:
        browser.cleanup()
        browser.instance = None


if __name__ == '__main__':
    parser = argparse.ArgumentParser()
    parser.add_argument('--binary', required=True)
    parser.add_argument('--app-ini', required=True)
    parser.add_argument('--output', type=Path, required=True)
    parser.add_argument('--fixtures', type=Path, required=True)
    run(**vars(parser.parse_args()))
