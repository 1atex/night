import argparse
import base64
import hashlib
import json
import os
from pathlib import Path
import shutil
import subprocess
import tempfile
import threading
from datetime import datetime, timezone
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

import psutil
from marionette_driver.marionette import Marionette
from marionette_driver.addons import Addons
from smoke import wait_for


class Page(BaseHTTPRequestHandler):
    def do_GET(self):
        worker = self.path == '/worker.js'
        content = (b"addEventListener('fetch', e => { if (new URL(e.request.url).pathname === '/stalled')"
                   b" e.respondWith(new Promise(() => {})); });" if worker else
                   b'<!doctype html><title>Import fixture</title><p>Night import fixture</p>')
        self.send_response(200)
        self.send_header('Content-Type', 'text/javascript' if worker else 'text/html')
        self.end_headers()
        self.wfile.write(content)

    def log_message(self, *_args):
        pass


ENV = {**os.environ, 'MOZ_HEADLESS': '1', 'MOZ_MARIONETTE': '1', 'MOZ_REMOTE_ALLOW_SYSTEM_ACCESS': '1', 'MOZ_DISABLE_LAUNCHER_PROCESS': '1'}
WIN = "Services.wm.getMostRecentWindow('navigator:browser')"


def start(command, port, log):
    output = log.open('ab')
    process = subprocess.Popen([str(item) for item in command], env=ENV, stdout=output, stderr=subprocess.STDOUT)
    return connect(process, port, output)


def connect(process, port, output):
    browser = Marionette(host='127.0.0.1', port=port)
    browser.raise_for_port(timeout=70)
    browser.start_session()
    browser.timeout.script = 60
    browser.set_context('chrome')
    pid = browser.execute_script('return Services.appinfo.processID;')
    wait_for(lambda: browser.execute_script(f'return !!{WIN}?.gBrowserInit?.delayedStartupFinished;'), timeout=60)
    return browser, psutil.Process(pid), process, output


def stop(instance):
    browser, process, starter, output = instance
    try:
        browser.set_context('chrome')
        browser.execute_script('Services.tm.dispatchToMainThread(() => Services.startup.quit(Ci.nsIAppStartup.eForceQuit));')
        browser.delete_session(send_request=False)
        process.wait(timeout=30)
        starter.wait(timeout=15)
    finally:
        output.close()


def hashes(root):
    return {str(path.relative_to(root)): hashlib.sha256(path.read_bytes()).hexdigest() for path in root.rglob('*') if path.is_file() and path.name not in ['parent.lock', '.parentlock', 'lock']}


def register_worker(browser):
    result = browser.execute_async_script("""
      const done = arguments[arguments.length - 1];
      navigator.serviceWorker.register('/worker.js').then(() => navigator.serviceWorker.ready)
        .then(reg => done(!!reg.active), e => done(String(e)));
    """)
    assert result is True, result


def run(package, zen, extension, output):
    output.mkdir(parents=True, exist_ok=True)
    server = ThreadingHTTPServer(('127.0.0.1', 0), Page)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    url = f'http://127.0.0.1:{server.server_port}'
    instances = []
    temporary = tempfile.TemporaryDirectory(prefix='night-import-', ignore_cleanup_errors=True)
    try:
        root = Path(temporary.name)
        night = root / 'Night переезд'
        source = root / 'Zen личное'
        shutil.copytree(package, night)
        source.mkdir()
        source.joinpath('user.js').write_text('\n'.join(f'user_pref({json.dumps(key)}, {json.dumps(value)});' for key,value in {
            'marionette.port': 2829, 'browser.aboutwelcome.enabled': False, 'browser.preonboarding.enabled': False,
            'browser.bypassAutoTriggerActions': True, 'termsofuse.bypassNotification': True,
            'browser.shell.checkDefaultBrowser': False, 'zen.welcome-screen.seen': True,
            'browser.startup.page': 3, 'zen.workspaces.continue-where-left-off': True,
        }.items()))
        source_instance = start([zen, '-no-remote', '-profile', source], 2829, output/'zen-import-source.log')
        instances.append(source_instance)
        browser = source_instance[0]
        wait_for(lambda: browser.execute_script(f'return !!{WIN}?.gZenWorkspaces?.workspaceEnabled;'), timeout=60)
        browser.execute_script(f"const w={WIN};w.gBrowser.selectedTab=w.gBrowser.addTrustedTab(arguments[0]+'/original');",script_args=[url])
        browser.set_context('content')
        browser.navigate(url+'/original')
        browser.execute_script("document.cookie='night_fixture=cookie-value; Max-Age=86400; path=/'; localStorage.setItem('night-fixture','stored-value');")
        register_worker(browser)
        browser.set_context('chrome')
        result = browser.execute_async_script(f"""
          const done=arguments[arguments.length-1];
          (async()=>{{
            const {{PlacesUtils}}=ChromeUtils.importESModule('resource://gre/modules/PlacesUtils.sys.mjs');
            await PlacesUtils.bookmarks.insert({{parentGuid:PlacesUtils.bookmarks.toolbarGuid,url:arguments[0]+'/bookmark',title:'Night import bookmark'}});
            const login=Cc['@mozilla.org/login-manager/loginInfo;1'].createInstance(Ci.nsILoginInfo);
            login.init('https://import.example.test','https://import.example.test',null,'fixture-user','fixture-password','user','pass');
            await Services.logins.addLoginAsync(login);
            const w={WIN};
            const space=await w.gZenWorkspaces.createAndSaveWorkspace('Night import work');
            const tab=w.gBrowser.addTrustedTab(arguments[0]+'/workspace');
            tab.setAttribute('zen-workspace-id',space.uuid);
            w.gBrowser.selectedTab=tab;
            const parent=w.gZenFolders.createFolder([],{{label:'Import parent',workspaceId:space.uuid}});
            w.gZenFolders.createFolder([tab],{{label:'Import nested',workspaceId:space.uuid,insertAfter:parent.groupContainer.lastElementChild}});
            return {{space:space.uuid,version:Services.appinfo.platformVersion}};
          }})().then(done,e=>done({{error:String(e)}}));
        """, script_args=[url])
        assert 'error' not in result, result
        browser.set_context('chrome')
        wait_for(lambda: browser.execute_script(f"return [...{WIN}.gBrowser.tabs].some(t=>t.linkedBrowser.currentURI.spec===arguments[0]+'/workspace'&&!t.hasAttribute('busy'));",script_args=[url]))
        source_tabs = browser.execute_script(f"return [...{WIN}.gZenWorkspaces.allStoredTabs].filter(t=>!t.hasAttribute('zen-empty-tab')).map(t=>({{url:t.linkedBrowser.currentURI.spec,workspace:t.getAttribute('zen-workspace-id')}}));")
        assert sum(item['url'].startswith(url) for item in source_tabs) >= 2, source_tabs
        (output/'zen-import-source-tabs.json').write_text(json.dumps(source_tabs,indent=2))
        Addons(browser).install(str(extension), temp=False)
        saved = browser.execute_async_script("""
          const done=arguments[arguments.length-1];
          (async()=>{
            const {ExtensionParent}=ChromeUtils.importESModule('resource://gre/modules/ExtensionParent.sys.mjs');
            const {ExtensionStorageIDB,ExtensionStorageLocalIDB}=ChromeUtils.importESModule('resource://gre/modules/ExtensionStorageIDB.sys.mjs');
            const extension=ExtensionParent.GlobalManager.getExtension('uBlock0@raymondhill.net');
            await ExtensionStorageIDB.selectBackend({extension});
            const db=await ExtensionStorageLocalIDB.openForPrincipal(ExtensionStorageIDB.getStoragePrincipal(extension));
            await db.set({'night-import-fixture':'addon-value'});db.close();return true;
          })().then(done,e=>done({error:String(e)}));
        """)
        assert saved is True, saved
        locked = subprocess.run([str(night/'Night.exe'), '--copy-zen', str(source), 'import-stage-'+'a'*32], timeout=30)
        assert locked.returncode != 0, 'Copy accepted an open Zen profile'
        assert not (night/('import-stage-'+'a'*32)).exists()
        stop(source_instance)
        instances.remove(source_instance)
        assert source.joinpath('zen-sessions.jsonlz4').exists(), 'Zen did not save its own session format'
        source.joinpath('chrome').mkdir(exist_ok=True)
        source.joinpath('chrome/userChrome.css').write_text('fixture: never load this in Night;')
        source.joinpath('signedInUser.json').write_text('{"fixture":"do not copy account credentials"}')
        assert '/worker.js' in (source/'serviceworker.txt').read_text(encoding='utf-8')
        for name in ('AlternateServices.bin', 'ssl_tokens_cache.sqlite', 'ssl_tokens_cache.sqlite-wal'):
            (source/name).write_bytes(b'foreign network state')
        original = hashes(source)
        target_instance = start([night/'Night.exe'], 2828, output/'zen-import-target.log')
        instances.append(target_instance)
        target = target_instance[0]
        wait_for(lambda: target.execute_script(f'return !!{WIN}?.gNightBrowser;'))
        (night/'profile'/'keep-before-import.txt').write_text('preserve Night backup')
        target.execute_script("ChromeUtils.importESModule('resource:///modules/night/NightImport.sys.mjs');")
        future = root/'Zen future'
        future.mkdir()
        (future/'prefs.js').write_text('')
        (future/'places.sqlite').write_bytes(b'')
        (future/'compatibility.ini').write_text('[Compatibility]\nLastVersion=999.0_test\n')
        newer = subprocess.run([str(night/'Night.exe'),'--copy-zen',str(future),'import-stage-'+'b'*32],timeout=30)
        assert newer.returncode != 0 and not (night/('import-stage-'+'b'*32)).exists(), 'Downgrade guard failed'
        target.set_context('content')
        wait_for(lambda: target.execute_script("return !!document.querySelector('#next')?.onclick;"))
        target.execute_script("document.querySelector('[data-palette=graphite]').click();document.querySelector('#next').click();const option=document.createElementNS('http://www.w3.org/1999/xhtml','option');option.value=arguments[0];option.textContent='Zen fixture';const profiles=document.querySelector('#profiles');profiles.append(option);profiles.value=arguments[0];document.querySelector('#consent').click();document.querySelector('#import').click();",script_args=[str(source)])
        wait_for(lambda: target.execute_script("return !document.querySelector('#ready').hidden || document.querySelector('#status').textContent.startsWith('Не удалось');"),timeout=120)
        assert target.execute_script("return !document.querySelector('#ready').hidden;"),target.execute_script("return document.querySelector('#status').textContent;")
        target.set_context('chrome')
        prepared = target.execute_script("return ChromeUtils.importESModule('resource:///modules/night/NightImport.sys.mjs').NightImport.status;")
        (output/'zen-import-stage.json').write_text(json.dumps(prepared,ensure_ascii=False,indent=2),encoding='utf-8')
        assert 'error' not in prepared, prepared
        assert prepared['phase'] == 'ready' and prepared['tabs'] >= 2, prepared
        stage = night/json.loads((night/'night-import.json').read_text())['stage']
        for name in ('serviceworker.txt', 'AlternateServices.bin', 'ssl_tokens_cache.sqlite', 'ssl_tokens_cache.sqlite-wal'):
            assert not (stage/name).exists(), name
        assert hashes(source) == original, 'Import modified source data'
        assert (night/'profile'/'keep-before-import.txt').exists(), 'Live Night profile changed before restart'
        target.set_context('content')
        target.navigate('about:preferences#import')
        wait_for(lambda: target.execute_script("return document.body.textContent.includes('Данные готовы к переносу');"))
        target.set_context('chrome')
        (output/'night-import-ready.png').write_bytes(base64.b64decode(target.screenshot()))
        stop(target_instance)
        instances.remove(target_instance)
        archived = root/'Zen original preserved'
        source.rename(archived)
        imported_instance = start([night/'Night.exe'], 2828, output/'zen-import-result.log')
        instances.append(imported_instance)
        imported = imported_instance[0]
        wait_for(lambda: imported.execute_script(f'return !!{WIN}?.gNightBrowser;'))
        state = imported.execute_async_script(f"""
          const done=arguments[arguments.length-1];
          (async()=>{{
            const {{PlacesUtils}}=ChromeUtils.importESModule('resource://gre/modules/PlacesUtils.sys.mjs');
            const {{AddonManager}}=ChromeUtils.importESModule('resource://gre/modules/AddonManager.sys.mjs');
            const bookmark=await PlacesUtils.bookmarks.fetch({{url:arguments[0]+'/bookmark'}});
            const logins=await Services.logins.getAllLogins();
            const addon=await AddonManager.getAddonByID('uBlock0@raymondhill.net');
            const {{ExtensionParent}}=ChromeUtils.importESModule('resource://gre/modules/ExtensionParent.sys.mjs');
            const {{ExtensionStorageIDB,ExtensionStorageLocalIDB}}=ChromeUtils.importESModule('resource://gre/modules/ExtensionStorageIDB.sys.mjs');
            const extension=ExtensionParent.GlobalManager.getExtension('uBlock0@raymondhill.net');
            const db=await ExtensionStorageLocalIDB.openForPrincipal(ExtensionStorageIDB.getStoragePrincipal(extension));
            const stored=await db.get('night-import-fixture');db.close();
            const w={WIN};
            return {{bookmark:bookmark?.title,login:logins.some(l=>l.username==='fixture-user'&&l.password==='fixture-password'),addon:!!addon?.isActive,addonStorage:stored['night-import-fixture'],spaces:w.gNightBrowser.shell.workspaces.items.map(x=>x.name),folders:w.gNightBrowser.shell.workspaces.folders,scoped:[...w.gBrowser.tabs].filter(t=>!t.pinned&&w.gNightBrowser.shell.workspaces.folderOf(t)).length,tabs:[...w.gBrowser.tabs].map(t=>t.linkedBrowser.currentURI.spec),zenStyle:Services.prefs.getBoolPref('toolkit.legacyUserProfileCustomizations.stylesheets',false),signatureRequired:Services.prefs.getBoolPref('xpinstall.signatures.required',true)}};
          }})().then(done,e=>done({{error:String(e)}}));
        """, script_args=[url])
        (output/'zen-import-restored.json').write_text(json.dumps(state,ensure_ascii=False,indent=2),encoding='utf-8')
        assert 'error' not in state, state
        assert imported.execute_script('return Services.prefs.getBoolPref("night.onboarding.completed") && Services.prefs.getStringPref("night.ui.palette")=="graphite";')
        assert not any(url.endswith('/welcome.xhtml') for url in state['tabs']), state
        assert state['bookmark'] == 'Night import bookmark', state
        assert state['login'] and state['addon'] and state['signatureRequired'], state
        assert state['addonStorage'] == 'addon-value', state
        assert 'Night import work' in state['spaces'] and not state['zenStyle'], state
        parent = next(f for f in state['folders'] if f['name'] == 'Import parent')
        nested = next(f for f in state['folders'] if f['name'] == 'Import nested')
        assert nested['parentId'] == parent['id'] and state['scoped'] >= 1, state
        imported.set_context('content')
        imported.timeout.page_load = 12
        imported.navigate(url+'/stalled')
        assert imported.execute_script("return document.cookie.includes('night_fixture=cookie-value') && localStorage.getItem('night-fixture')==='stored-value';")
        register_worker(imported)
        assert (night/prepared['backup']/'keep-before-import.txt').read_text() == 'preserve Night backup'
        assert not (night/'profile'/'signedInUser.json').exists()
        assert not (night/'profile'/'chrome').exists()
        assert not (night/'profile'/'user.js').exists()
        assert hashes(archived) == original
        stop(imported_instance)
        instances.remove(imported_instance)
        profile = night/'profile'
        marker = profile/'night-import-network-v1.json'
        assert json.loads(marker.read_text())['status'] == 'clean'
        cache_marker = profile/'night-import-cache-v1.json'
        assert json.loads(cache_marker.read_text())['status'] == 'clean'
        cache_marker.unlink()
        cache = profile/'cache2'
        entries = cache/'entries'
        entries.mkdir(parents=True, exist_ok=True)
        (entries/'old-test-entry').write_bytes(b'stale')
        subprocess.run([str(night/'Night.exe'), '--apply-import'], env=ENV, check=True, timeout=20)
        assert not (entries/'old-test-entry').exists()
        assert json.loads(cache_marker.read_text())['status'] == 'rebuilt'
        entries.mkdir(exist_ok=True)
        (entries/'new-test-entry').write_bytes(b'current')
        subprocess.run([str(night/'Night.exe'), '--apply-import'], env=ENV, check=True, timeout=20)
        assert (entries/'new-test-entry').read_bytes() == b'current'
        (entries/'new-test-entry').unlink()
        marker.unlink()
        report = profile/'night-import-report.json'
        metadata = json.loads(report.read_text(encoding='utf-8'))
        metadata['importedAt'] = datetime.now(timezone.utc).isoformat(timespec='milliseconds')
        report.write_text(json.dumps(metadata), encoding='utf-8')
        original_workers = (profile/'serviceworker.txt').read_bytes()
        repaired_instance = start([night/'Night.exe'], 2828, output/'zen-import-upgrade.log')
        instances.append(repaired_instance)
        repair = json.loads(marker.read_text())
        assert repair['removed'] == 1, repair
        assert (night/repair['backup']/'serviceworker.txt').read_bytes() == original_workers
        repaired = repaired_instance[0]
        repaired.set_context('content')
        repaired.timeout.page_load = 12
        repaired.navigate(url+'/stalled')
        assert repaired.execute_script("return document.title==='Import fixture' && document.cookie.includes('night_fixture=cookie-value') && localStorage.getItem('night-fixture')==='stored-value';")
        stop(repaired_instance)
        instances.remove(repaired_instance)
        print('PASS: new and existing Zen imports open the worker-controlled page without manual retry; site data and original registrations retained', flush=True)
        (output/'zen-import-result.json').write_text(json.dumps({'source':'Zen 1.24.2b','gecko':result['version'],'copied_files':prepared['files'],'tabs':prepared['tabs'],'workspaces':prepared['workspaces'],'source_unchanged':True,'backup_preserved':True,'account_credentials_excluded':True,'password_decrypted':True,'cookies_and_storage':True,'signed_extension_active':True,'locked_source_rejected':True,'newer_engine_rejected':True,'works_without_source_path':True},indent=2))
        print('PASS: actual Zen profile; encrypted login, bookmark, cookies/localStorage, signed extension, workspaces and tabs; source unchanged, live-profile lock and Night backup',flush=True)
    finally:
        for instance in reversed(instances):
            try: stop(instance)
            except Exception: pass
        temporary.cleanup()
        server.shutdown()
        server.server_close()


if __name__=='__main__':
    parser=argparse.ArgumentParser()
    parser.add_argument('--package',type=Path,required=True)
    parser.add_argument('--zen',type=Path,required=True)
    parser.add_argument('--extension',type=Path,required=True)
    parser.add_argument('--output',type=Path,default=Path('test-artifacts'))
    args=parser.parse_args()
    run(args.package,args.zen,args.extension,args.output)
