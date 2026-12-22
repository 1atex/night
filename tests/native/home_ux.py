import argparse,base64,json,threading,time
from pathlib import Path
from http.server import BaseHTTPRequestHandler,ThreadingHTTPServer
from marionette_driver.marionette import Marionette
from smoke import wait_for

class Site(BaseHTTPRequestHandler):
    def log_message(self,*_):pass
    def do_GET(self):
        body=b'<!doctype html><title>Project reference</title><link rel="icon" href="data:,"><input id="draft"><p>Test page</p>'
        self.send_response(200);self.send_header('Content-Length',str(len(body)));self.end_headers();self.wfile.write(body)

def check_overlay(chrome):
    frames = chrome("""
      const root=d.documentElement, glass=root.getAttribute("night-glass");
      const [sidebar, tools, nav, page]=["night-sidebar","navigator-toolbox","nav-bar","tabbrowser-tabbox"].map(id=>d.getElementById(id));
      const samples=[];
      try {
        for (const kind of ["youtube", "site"]) {
          root.setAttribute("night-glass",kind);
          for (const open of [true,false]) {
            s.edge.show(open);
            const parts=[sidebar,tools];
            const transitions=parts.flatMap(el=>el.getAnimations());
            for (const a of transitions) a.currentTime=a.effect.getTiming().duration / 2;
            const x=parts.map(el=>el.getBoundingClientRect().x);
            const surfaces=[...parts,nav].map(el=>w.getComputedStyle(el));
            samples.push({kind,open,x,width:sidebar.getBoundingClientRect().width,
              solid:surfaces.every(style=>style.backgroundColor.startsWith("rgb(") && style.opacity==="1" && style.visibility==="visible"),
              glass:w.getComputedStyle(page).backgroundColor==="rgba(0, 0, 0, 0)",
              offset:page.getBoundingClientRect().x});
            for (const a of transitions) a.finish();
            sidebar.getBoundingClientRect();
          }
        }
      } finally {
        if (glass===null) root.removeAttribute("night-glass");
        else root.setAttribute("night-glass",glass);
        s.edge.show(false);
      }
      return samples;
    """)
    for frame in frames:
        sidebar_x, toolbar_x = frame['x']
        assert frame['solid'] and frame['glass'] and frame['offset'] == 0, frame
        assert -frame['width'] < sidebar_x < 0 and abs(sidebar_x - toolbar_x) < 1, frame
    print('PASS: opaque sidebar and toolbar move together in both directions over YouTube and site glass')


def run(binary,app_ini,output):
    output.mkdir(parents=True,exist_ok=True)
    server=ThreadingHTTPServer(('127.0.0.1',0),Site);threading.Thread(target=server.serve_forever,daemon=True).start()
    b=Marionette(bin=binary,headless=True,prefs={'night.onboarding.completed':True,'ui.prefersReducedMotion':0,'night.home.widgets':'["clock","shortcuts","tabs","island"]'},app_args=['-app',app_ini],gecko_log=str(output/'home-ux-gecko.log'))
    def chrome(script,*args):
        b.set_context('chrome');return b.execute_script("const w=Services.wm.getMostRecentWindow('navigator:browser'),d=w.document,s=w.gNightBrowser?.shell;"+script,script_args=list(args))
    def selected_content():
        handle=chrome('const {NavigableManager}=ChromeUtils.importESModule("chrome://remote/content/shared/NavigableManager.sys.mjs");return NavigableManager.getIdForBrowser(w.gBrowser.selectedBrowser);')
        b.set_context('content');b.switch_to_window(handle,focus=False)
    def content(script,*args):
        selected_content();return b.execute_script(script,script_args=list(args))
    def click(id):
        b.set_context('chrome');b.find_element('id',id).click()
    def shot(name):
        b.set_context('chrome');(output/name).write_bytes(base64.b64decode(b.screenshot()))
    try:
        b.start_session();b.set_window_rect(width=1280,height=900);wait_for(lambda:chrome('return !!s;'))
        click('night-new-tab')
        wait_for(lambda:content('return document.activeElement?.id==="query";'))
        wait_for(lambda:content("""return [...document.fonts].filter(f=>f.family.includes("Night Inter")&&f.status==="loaded").length>=2;"""))
        wait_for(lambda:chrome("""return [...d.fonts].filter(f=>f.family.includes("Night Inter")&&f.status==="loaded").length>=2;"""))
        assert chrome("""const btn=d.getElementById("night-profile-button");
          return !btn.textContent && btn.querySelector(".night-avatar-symbol")?.style.maskImage.includes("/portrait.svg");""")
        for style, height in [('minimal', 48), ('expressive', 62), ('classic', 56)]:
            chrome('Services.prefs.setStringPref("night.ui.style",arguments[0]);',style)
            wait_for(lambda:content("""
              return document.documentElement.dataset.nightStyle===arguments[0] &&
                document.getElementById("home-search-form").offsetHeight===arguments[1] &&
                document.activeElement?.id==="query";
            """,style,height))
        b.actions.sequence('key','manual-home').key_down('q').key_up('q').perform()
        assert content('return document.getElementById("query").value==="q";')
        wait_for(lambda:content('return document.getElementById("home-tab-count").textContent.length>0;'))
        content('document.getElementById("home-customize").open=true;')
        b.find_element('css selector','[data-widget="island"]').click()
        wait_for(lambda:content('return document.getElementById("home-island").hidden;'))
        click('night-new-tab')
        wait_for(lambda:content('return document.getElementById("home-island").hidden&&document.activeElement.id==="query";'))
        pages=chrome("""
          const {NightGlass,glassPage}=ChromeUtils.importESModule("resource:///modules/night/NightGlassParent.sys.mjs");
          if (!s.glass) s.glass=new NightGlass(w,w.matchMedia("all"));
          Services.prefs.setBoolPref("night.ui.glass-home",true);
          return ["about:home","about:newtab","https://www.youtube.com/watch?v=123","https://youtube.com/embed/123",
            "http://www.youtube.com/","https://youtube.com.example.org/","about:preferences"].map(url=>glassPage(Services.io.newURI(url)));
        """)
        assert pages==['home','home','youtube',None,None,'site',None],pages
        if chrome('return Services.appinfo.OS!=="WINNT" || d.documentElement.hasAttribute("night-glass");'):
            wait_for(lambda:chrome('return d.documentElement.getAttribute("night-glass")==="home"&&w.gBrowser.selectedBrowser.hasAttribute("transparent");'))
            wait_for(lambda:content('return !getComputedStyle(document.documentElement).backgroundImage.includes("blue-hour.webp");'))
            shot('night-glass-home.png')
        chrome('Services.prefs.setBoolPref("night.ui.glass-home",false);')
        wait_for(lambda:chrome('return !d.documentElement.hasAttribute("night-glass")&&!w.gBrowser.selectedBrowser.hasAttribute("transparent");'))
        wait_for(lambda:content('return getComputedStyle(document.documentElement).backgroundImage.includes("blue-hour.webp");'))
        chrome('Services.prefs.setStringPref("night.home.widgets",JSON.stringify(["clock","shortcuts","tabs","island"]));w.fixture=s.workspaces.newTab(arguments[0]);',f'http://127.0.0.1:{server.server_port}/page')
        wait_for(lambda:chrome('return w.fixture.label==="Project reference"&&!w.fixture.hasAttribute("busy");'))
        def keys(*sequence):
            action=b.actions.sequence('key','night-shortcuts')
            for key in sequence:action.key_down(key)
            for key in reversed(sequence):action.key_up(key)
            action.perform()
        count=chrome('return w.gBrowser.tabs.length;')
        def move(x):
            b.actions.sequence("pointer","sidebar").pointer_move(x=x,y=380,origin="viewport").perform()
        def hidden():
            return chrome("""
              return s.edge.active && !s.edge.open && d.getElementById("tabbrowser-tabbox").getBoundingClientRect().x===0 &&
                ["night-sidebar","navigator-toolbox"].every(id=>w.getComputedStyle(d.getElementById(id)).visibility==="hidden");
            """)
        wait_for(hidden)
        check_overlay(chrome)
        move(1)
        wait_for(lambda:chrome('return s.edge.open&&!d.getElementById("night-sidebar").getAnimations().length;'))
        keys('\ue00a','b')
        wait_for(hidden)
        move(800)
        move(1)
        wait_for(lambda:chrome('return s.edge.open&&!d.getElementById("night-sidebar").getAnimations().length;'))
        move(120)
        click("night-workspace-collapse")
        wait_for(lambda:chrome('return s.workspaces.collapsed;'))
        move(800)
        wait_for(hidden)
        keys('\ue00a','b')
        wait_for(lambda:chrome('return s.edge.open&&!d.getElementById("night-sidebar").getAnimations().length;'))
        move(120)
        click("night-workspace-collapse")
        move(800)
        wait_for(hidden)
        print('PASS: auto-hide by default, reveal at the left edge, dismiss after a mouse click and reopen with Alt+B')
        keys('\ue009','l')
        wait_for(lambda:chrome('return s.edge.open&&w.gURLBar.focused;'))
        keys('\ue00c')
        wait_for(lambda:chrome('return !w.gURLBar.focused;'))
        chrome('s.edge.show(false);')
        keys('\ue00a','b')
        wait_for(lambda:chrome('return s.edge.open&&d.getElementById("tabbrowser-tabbox").getBoundingClientRect().x===0;'))
        keys('\ue009','t')
        wait_for(lambda:chrome('return s.quick.visible&&d.activeElement.id==="night-quick-input";'))
        keys('n')
        assert chrome('return d.activeElement.value==="n"&&w.gBrowser.tabs.length===arguments[0];',count)
        keys('\ue00c')
        keys('\ue009','d')
        wait_for(lambda:chrome('return !!d.querySelector("#night-quick-open [data-save]");'))
        chrome('d.getElementById("night-quick-input").value="Saved fixture";')
        keys('\ue007')
        wait_for(lambda:chrome('return !s.quick.visible;'))
        keys('\ue009','b')
        wait_for(lambda:chrome('return d.getElementById("night-quick-list")?.textContent.includes("Saved fixture");'))
        keys('s')
        wait_for(lambda:chrome('return d.activeElement.value==="s"&&d.getElementById("night-quick-list").textContent.includes("Saved fixture");'))
        shot("night-bookmarks.png")
        keys('\ue00c')
        wait_for(hidden)
        move(1)
        wait_for(lambda:chrome('return s.edge.open&&!d.getElementById("night-sidebar").getAnimations().length;'))
        click('night-menu-button')
        wait_for(lambda:chrome('return d.getElementById("night-main-menu").state==="open";'))
        move(800)
        time.sleep(.45)
        assert chrome('return s.edge.open;')
        shot("night-sidebar-menu.png")
        chrome("""d.querySelector('#night-main-menu [role="switch"][aria-label="Скрывать боковую панель"][aria-checked="true"]').click();""")
        wait_for(lambda:chrome('return !s.edge.active&&!s.quick.visible&&d.getElementById("tabbrowser-tabbox").getBoundingClientRect().x>0;'))
        chrome('w.folder=s.workspaces.createFolder("Research");s.workspaces.move(w.fixture,s.workspaces.active,w.folder);')
        click('night-space-options')
        chrome('d.querySelector("#night-context-menu button").click();')
        wait_for(lambda:chrome('return d.querySelectorAll(".night-icon-picker [role=menuitemradio]").length===16;'))
        chrome("""d.querySelector('.night-icon-picker [title="Музыка"]').click();""")
        wait_for(lambda:chrome("""
          const mark=d.querySelector('#night-spaces [aria-pressed=true] .night-space-icon');
          return !mark.textContent && w.getComputedStyle(mark,"::before").maskImage.includes("headphones.svg");
        """))
        click('night-workspace-collapse')
        wait_for(lambda:chrome('return s.workspaces.collapsed&&d.getElementById("night-folder-tree").getBoundingClientRect().height===0&&d.getElementById("night-tab-list").getBoundingClientRect().height===0;'))
        assert chrome('const {SessionStore}=ChromeUtils.importESModule("moz-src:///browser/components/sessionstore/SessionStore.sys.mjs");const state=JSON.parse(SessionStore.getCustomWindowValue(w,"night-workspaces"));return state.items.find(item=>item.id===state.active).collapsed&&w.gBrowser.selectedTab===w.fixture;')
        click('night-workspace-collapse')
        wait_for(lambda:chrome('return !s.workspaces.collapsed&&d.getElementById("night-folder-tree").getBoundingClientRect().height>0;'))
        chrome('w.ZoomManager.zoom=1.1;d.getElementById("identity-permission-box").setAttribute("hasPermissions","true");')
        assert chrome('return getComputedStyle(d.getElementById("identity-permission-box")).display==="none"&&getComputedStyle(d.getElementById("star-button-box")).display==="none";')
        chrome('d.getElementById("identity-permission-box").setAttribute("hasSharingIcon","true");')
        assert chrome('return getComputedStyle(d.getElementById("identity-permission-box")).display!=="none";')
        chrome('d.getElementById("identity-permission-box").removeAttribute("hasSharingIcon");')
        click('night-page-actions');wait_for(lambda:chrome('return d.getElementById("night-page-menu").state==="open";'))
        shot('night-page-actions.png')
        chrome('d.querySelector("#night-page-menu button").click();')
        wait_for(lambda:chrome('return d.getElementById("permission-popup")?.state==="open";'))
        chrome('w.gPermissionPanel.hidePopup();Services.prefs.setBoolPref("night.ui.address-details",true);')
        assert chrome('return d.documentElement.hasAttribute("night-address-detailed")&&getComputedStyle(d.getElementById("identity-permission-box")).display!=="none";')
        chrome('Services.prefs.setBoolPref("night.ui.address-details",false);')
        click('night-new-tab');wait_for(lambda:content('return document.activeElement?.id==="query"&&document.querySelector("#home-tab-items button");'))
        shot('night-home-widgets.png')
        content('document.querySelector("#home-tab-items button").click();')
        wait_for(lambda:chrome('return w.gBrowser.selectedTab===w.fixture;'))
        b.set_window_rect(width=900,height=560)
        chrome('for(let i=0;i<9;i++) s.workspaces.newTab("about:blank");')
        visible='const item=d.querySelector(".night-tab[data-selected]")?.getBoundingClientRect(),scroll=d.getElementById("night-tabs-scroll").getBoundingClientRect();return item && item.top>=scroll.top-1 && item.bottom<=scroll.bottom+1;'
        wait_for(lambda:chrome('return d.getElementById("night-tabs-scroll").scrollTop>0;') and chrome(visible))
        assert chrome('return d.getElementById("night-new-tab").getBoundingClientRect().bottom<=d.getElementById("night-tabs-scroll").getBoundingClientRect().top;')
        chrome('w.gBrowser.selectedTab=w.fixture;')
        wait_for(lambda:chrome('return !!d.querySelector("#night-folder-tree .night-tab[data-selected]");') and chrome(visible))
        b.set_window_rect(width=1280,height=900)
        chrome('Services.prefs.setIntPref("night.ui.sidebar-width",310);w.fixture.toggleMuteAudio();')
        audio='#night-folder-tree .night-tab[data-selected] .night-tab-audio'
        wait_for(lambda:chrome('return d.querySelector(arguments[0])?.getBoundingClientRect().width>0;',audio))
        click("night-workspace-collapse")
        click("night-sidebar-toggle")
        wait_for(lambda:chrome('return d.getElementById("night-sidebar").getBoundingClientRect().width===62 && d.querySelector(arguments[0])?.getBoundingClientRect().width>0;',audio))
        time.sleep(.25)
        shot('night-tab-rail.png')
        b.find_element("css selector",audio).click()
        wait_for(lambda:chrome("return !w.fixture.muted;"))
        click("night-rail-address")
        wait_for(lambda:chrome('return d.activeElement.id==="urlbar-input" && d.documentElement.hasAttribute("night-toolbar-visible");'))
        chrome("w.gBrowser.selectedBrowser.focus();")
        def search_overlay():
            width=chrome('return d.getElementById("tabbrowser-tabbox").getBoundingClientRect().width;')
            b.actions.sequence("key","filter-tabs").key_down("\ue00a").key_down("p").key_up("p").key_up("\ue00a").perform()
            wait_for(lambda:chrome('return d.activeElement.id==="night-tab-search" && d.activeElement.getBoundingClientRect().width>200 && d.getElementById("night-tabs-scroll").clientHeight>0;'))
            assert chrome('return d.querySelector("#night-folder-tree .night-tab .night-tab-title").getBoundingClientRect().width > 0;')
            assert chrome('return d.getElementById("tabbrowser-tabbox").getBoundingClientRect().width;') == width
            b.actions.sequence("key","dismiss-search").key_down("\ue00c").key_up("\ue00c").perform()
            wait_for(lambda:chrome('return !d.documentElement.hasAttribute("night-search-open");'))
        search_overlay()
        click("night-rail-expand")
        wait_for(lambda:chrome('return d.getElementById("night-sidebar").getBoundingClientRect().width===310 && d.getElementById("night-folder-tree").getBoundingClientRect().height===0;'))
        time.sleep(.2)
        click("night-workspace-collapse")
        chrome('w.gBrowser.selectedTab=w.gBrowser.tabs.at(-1);')
        click("night-find-tab")
        wait_for(lambda:chrome('return d.activeElement.id==="night-tab-search";'))
        b.find_element("id","night-tab-search").send_keys("Project")
        wait_for(lambda:chrome('return d.querySelectorAll(".night-tab-main").length===1;'))
        b.actions.sequence("key","choose-tab").key_down("\ue007").key_up("\ue007").perform()
        wait_for(lambda:chrome('return w.gBrowser.selectedTab===w.fixture&&!d.documentElement.hasAttribute("night-search-open");'))
        chrome("s.toolbar.toggleFocus();")
        search_overlay()
        assert chrome('return d.documentElement.hasAttribute("night-focus-mode")&&d.getElementById("night-sidebar").getBoundingClientRect().width===0;')
        chrome("s.toolbar.toggleFocus();")
        click("night-space-options")
        wait_for(lambda:chrome('return d.activeElement.matches("#night-context-menu button");'))
        b.actions.sequence("key","close-options").key_down("\ue00c").key_up("\ue00c").perform()
        wait_for(lambda:chrome('return !d.getElementById("night-context-menu") && d.activeElement.id==="night-space-options";'))
        print('PASS: narrow tabs, mute, saved width, keyboard search and workspace menu focus')
        (output/'home-ux-result.json').write_text(json.dumps({'passed':True,'manual_new_tab_focus':True,'widgets_persist':True,'workspace_collapse_persisted':True,'permissions_accessible':True,'sharing_indicator_visible':True,'home_tab_activation':True}))
        print('PASS: manual new-tab focus, configurable home, persistent workspace folding and compact address permissions')
    finally:
        if not (output/'home-ux-result.json').exists():
            try:
                shot('home-ux-failure.png')
                (output/'home-ux-failure.json').write_text(json.dumps({'chrome':chrome('return {url:w.gBrowser.selectedBrowser.currentURI.spec,focus:d.activeElement?.id,bar:w.gURLBar.value};'),'content':content('return {url:location.href,focus:document.activeElement?.id,text:document.body?.innerText};')},ensure_ascii=False),encoding='utf-8')
            except Exception:pass
        b.cleanup();b.instance=None;server.shutdown();server.server_close()

if __name__=='__main__':
    p=argparse.ArgumentParser();p.add_argument('--binary',required=True);p.add_argument('--app-ini',required=True);p.add_argument('--output',type=Path,required=True);a=p.parse_args();run(a.binary,a.app_ini,a.output)
