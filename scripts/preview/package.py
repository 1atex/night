import argparse
import configparser
import hashlib
import json
import re
import shutil
import subprocess
from datetime import datetime, timezone
from pathlib import Path

from omnijar import read_jar, write_jar
from windows_brand import brand_runtime

ROOT = Path(__file__).resolve().parents[2]
PIN = json.loads((Path(__file__).parent / "runtime.json").read_text())


def replace_once(entries, name, before, after):
    content = entries[name].decode("utf-8")
    if content.count(before) != 1:
        raise ValueError(f"Unexpected integration point: {name}")
    entries[name] = content.replace(before, after).encode("utf-8")


def package(runtime, output, archive, platform, source_build=False):
    archive_pin = PIN["source_archive" if source_build else platform]
    with archive.open("rb") as stream:
        digest = hashlib.file_digest(stream, "sha256").hexdigest()
    if digest != archive_pin["sha256"]:
        raise ValueError("Upstream archive checksum mismatch")
    config = configparser.ConfigParser(interpolation=None)
    config.optionxform = str
    config.read(runtime / "application.ini")
    if config["App"]["SourceStamp"] != PIN["revision"] or config["Gecko"]["MaxVersion"] != PIN["gecko"]:
        raise ValueError("Upstream runtime does not match the source revision")
    engine_manifest = {}
    if source_build:
        engine = json.loads((runtime / "night-engine.json").read_text(encoding="utf-8-sig"))
        library = "xul.dll" if platform == "windows_x64" else "libxul.so"
        with (runtime / library).open("rb") as stream:
            if hashlib.file_digest(stream, "sha256").hexdigest() != engine["xul_sha256"]:
                raise ValueError("Compiled Gecko binary does not match its build manifest")
        if engine["upstream_revision"] != PIN["revision"]:
            raise ValueError("Compiled Gecko revision does not match its build manifest")
        engine_manifest["engine"] = engine
    if output.exists():
        raise ValueError(f"Output must be a new directory: {output}")
    output.mkdir(parents=True)
    target = output / "runtime"
    shutil.copytree(runtime, target)
    if platform == "windows_x64":
        executable = target / "NightBrowser.exe"
        (target / "firefox.exe").rename(executable)
        brand_runtime(executable, ROOT / "src/night/branding/night.ico")
    browser = read_jar(target / "browser/omni.ja")
    toolkit = read_jar(target / "omni.ja")
    if any("ZenStartup" in name or "ZenPreloadedScripts" in name for name in browser):
        raise ValueError("Night requires an unmodified Firefox runtime")
    source = ROOT / "src/night"
    revision = subprocess.check_output(["git", "rev-parse", "HEAD"], cwd=ROOT, text=True).strip()
    for module in source.glob("*.mjs"):
        browser[f"modules/night/{module.name}"] = module.read_bytes()
    browser["modules/night/NightBuild.sys.mjs"] = f"export const revision = {json.dumps(revision)};\n".encode()
    for file in source.rglob("*"):
        if file.is_file() and file.suffix != ".mjs" and file.name != "blue-hour.webp":
            browser[f"chrome/browser/content/browser/night/{file.relative_to(source).as_posix()}"] = file.read_bytes()
    license_directory = output / "licenses"
    shutil.copytree(ROOT / "licenses", license_directory)
    browser["chrome/browser/content/browser/night/material-license.txt"] = (ROOT / "licenses/Material-Symbols-Apache-2.0.txt").read_bytes()
    browser["chrome/browser/content/browser/default-bookmarks.html"] = (
        b'<!DOCTYPE NETSCAPE-Bookmark-file-1><TITLE>Night</TITLE><H1>Night</H1><DL><p></DL><p>'
    )
    preferences = "chrome/browser/content/browser/preferences/"
    browser[preferences + "advanced.xhtml"] = browser[preferences + "preferences.xhtml"]
    replace_once(browser, preferences + "advanced.xhtml", "</head>", '<link rel="stylesheet" href="chrome://browser/content/night/advanced.css" /></head>')
    browser[preferences + "preferences.xhtml"] = (source / "settings.xhtml").read_bytes()
    replace_once(browser, "chrome/browser/content/browser/browser.xhtml", 'id="main-window"', 'id="main-window" night-browser="true" night-starting="true"')
    replace_once(browser, "chrome/browser/content/browser/browser.xhtml", "</head>",
                 '<link rel="stylesheet" href="chrome://browser/content/night/night.css" />\n'
                 '<script src="chrome://browser/content/night/bootstrap.js" defer="defer"></script>\n</head>')
    action = "chrome/browser/content/browser/parent/ext-browserAction.js"
    replace_once(browser, action, "  getPopup(window, popupURL, blockParser = false) {",
                 """  getPopup(window, popupURL, blockParser = false) {
    const state = this.extension.backgroundState;
    blockParser ||= !!state && state !== "running";""")
    popup = "modules/ExtensionPopups.sys.mjs"
    replace_once(browser, popup, "    await Promise.all([\n      this.browserReady,",
                 """    const { preparePopup } = ChromeUtils.importESModule("resource:///modules/night/NightExtensionPopup.sys.mjs");
    await preparePopup(this);
    await Promise.all([
      this.browserReady,""")
    replace_once(browser, popup, "        this.browserLoaded.catch(() => {}),",
                 "        Promise.all([this.browserLoaded, this.contentReady]).catch(() => {}),")
    replace_once(browser, popup, "    this.ignoreResizes = false;",
                 """    this.ignoreResizes = false;
    if (!this.dimensions) {
      this.stack.setAttribute("night-extension-loading", "true");
      this.contentReady.then(() => this.stack?.removeAttribute("night-extension-loading"));
    }""")
    web_request = "modules/WebRequest.sys.mjs"
    replace_once(toolkit, web_request, "const lazy = {};", """const lazy = {};
const nightWaits = new WeakMap();
export function nightBlockingListener(wrapper) {
  return nightWaits.get(wrapper);
}""")
    replace_once(toolkit, web_request, "            result = await result;", """            if (opts.policy && opts.addonId && channel.type === "main_frame") {
              const wait = {id: opts.addonId, kind, started: Date.now()};
              nightWaits.set(channel, wait);
              try {
                result = await result;
              } finally {
                wait.ended = Date.now();
                if (nightWaits.get(channel) === wait) nightWaits.delete(channel);
              }
            } else {
              result = await result;
            }""")
    replace_once(toolkit, "moz-src/browser/components/tabbrowser/TabUnloader.sys.mjs",
                 "tab.undiscardable || tab.selected",
                 "tab.undiscardable || tab.selected || tab.ownerDocument?.defaultView?.gNightBrowser?.memory.shouldKeepLoaded(tab)")
    replace_once(toolkit, "moz-src/browser/components/customizableui/CustomizableUI.sys.mjs",
                 "class OverflowableToolbar {",
                 "class OverflowableToolbar {\n"
                 "  setNightWrapped(enabled) {\n"
                 "    if (this._nightWrapped === enabled) return;\n"
                 "    this._nightWrapped = enabled;\n"
                 "    if (enabled) this.#disable(); else this.#enable();\n"
                 "  }\n")
    tabs_module = "moz-src/browser/components/tabbrowser/Tabbrowser.sys.mjs"
    replace_once(toolkit, tabs_module,
                 "  _findTabToBlurTo(aTab, aExcludeTabs = []) {",
                 "  _findTabToBlurTo(aTab, aExcludeTabs = []) {\n"
                 "    const workspaces = this.documentGlobal.gNightBrowser?.shell.workspaces;\n"
                 "    if (workspaces) return aTab.selected ? workspaces.nextOpenTab(aTab, aExcludeTabs) : null;\n")
    replace_once(toolkit, tabs_module,
                 "    this.selectedTab = this._findTabToBlurTo(aTab);",
                 "    this.selectedTab = this._findTabToBlurTo(aTab) || (aTab.selected ? this.documentGlobal.gNightBrowser?.shell.workspaces.newTab() : null);")
    replace_once(toolkit, tabs_module,
                 "      let newTab = this._findTabToBlurTo(this.selectedTab, tabsToExclude);",
                 "      let newTab = this._findTabToBlurTo(this.selectedTab, tabsToExclude);\n"
                 "      if (!newTab && this.documentGlobal.gNightBrowser) newTab = this.documentGlobal.gNightBrowser.shell.workspaces.newTab();")
    replace_once(toolkit, tabs_module,
                 "  removeCurrentTab(options) {\n    this.removeTab(this.selectedTab, options);",
                 "  removeCurrentTab(options) {\n"
                 "    const shell = this.documentGlobal.gNightBrowser?.shell;\n"
                 "    if (shell?.workspaces.isPinned(this.selectedTab)) { shell.closeTab(this.selectedTab); return; }\n"
                 "    this.removeTab(this.selectedTab, options);")
    newtab = "chrome/browser/builtin-addons/newtab/prerendered/"
    for name in ["activity-stream.html", "activity-stream-noscripts.html"]:
        if newtab + name not in browser:
            raise ValueError("Firefox new-tab integration point changed")
        browser[newtab + name] = (source / "start.html").read_bytes()
    for font in (source / "fonts").glob("*.woff2"):
        browser[newtab + "fonts/" + font.name] = font.read_bytes()
    browser[newtab + "night-theme.css"] = (source / "theme.css").read_bytes().replace(
        b"chrome://browser/content/night/fonts/", b"resource://newtab/prerendered/fonts/")
    browser[newtab + "night-start.css"] = (source / "start.css").read_bytes()
    browser[newtab + "blue-hour.webp"] = (source / "blue-hour.webp").read_bytes()
    browser[newtab + "night-start.js"] = (source / "start.js").read_bytes()
    browser[newtab + "night-newtab.svg"] = (source / "icons/newtab.svg").read_bytes()
    for icon in (source / "sites").iterdir():
        if icon.is_file():
            browser[newtab + "sites/" + icon.name] = icon.read_bytes()
    trust_copy = {
        "ru": {
            "trustpanel-header-enabled": "Защита от отслеживания включена",
            "trustpanel-description-enabled2": "Настройки защиты действуют для этого сайта.",
            "trustpanel-description-enabled-insecure": "Проверьте безопасность соединения перед вводом личных данных.",
            "trustpanel-description-disabled": "Защита от отслеживания отключена для этого сайта. Её можно включить ниже.",
        },
        "en-US": {
            "trustpanel-header-enabled": "Tracking protection is on",
            "trustpanel-description-enabled2": "Your protection settings apply to this site.",
            "trustpanel-description-enabled-insecure": "Check the connection before entering personal information.",
            "trustpanel-description-disabled": "Tracking protection is off for this site. You can enable it below.",
        },
    }
    for locale, messages in trust_copy.items():
        name = f"localization/{locale}/browser/browser.ftl"
        if source_build and locale == "ru" and name not in browser:
            continue
        for key, value in messages.items():
            text, count = re.subn(rf"(?m)^{re.escape(key)} = .*$", f"{key} = {value}", browser[name].decode())
            if count != 1:
                raise ValueError(f"Unexpected site security message: {key}")
            browser[name] = text.encode()
    for locale, label, manage in [("ru", "Сайты и вкладки", "Настроить подсказки"), ("en-US", "Sites and tabs", "Suggestion settings")]:
        name = f"localization/{locale}/browser/browser.ftl"
        if source_build and locale == "ru" and name not in browser:
            continue
        text, count = re.subn(r"(?m)^(urlbar-group-firefox-suggest =\n[ \t]+\.label = ).*$", lambda m: m[1] + label, browser[name].decode())
        if count != 1:
            raise ValueError("Unexpected address suggestion label")
        text, count = re.subn(r"(?m)^(urlbar-result-menu-manage-firefox-suggest2 = ).*$", lambda m: m[1] + manage, text)
        if count != 1:
            raise ValueError("Unexpected suggestion settings label")
        browser[name] = text.encode()
    extensions_copy = {
        "ru": {
            "unified-extensions-empty-reason-zero-extensions-onboarding2": "Расширений пока нет",
            "unified-extensions-empty-content-explain-extensions-onboarding2": "Установленные расширения появятся здесь. Их можно закрепить рядом с адресной строкой.",
        },
        "en-US": {
            "unified-extensions-empty-reason-zero-extensions-onboarding2": "No extensions installed",
            "unified-extensions-empty-content-explain-extensions-onboarding2": "Installed extensions appear here. You can pin them beside the address bar.",
        },
    }
    for locale, messages in extensions_copy.items():
        name = f"localization/{locale}/browser/unifiedExtensions.ftl"
        if source_build and locale == "ru" and name not in browser:
            continue
        for key, value in messages.items():
            text, count = re.subn(rf"(?m)^{re.escape(key)} = .*$", f"{key} = {value}", browser[name].decode())
            if count != 1:
                raise ValueError(f"Unexpected extensions message: {key}")
            browser[name] = text.encode()
        label = "Открыть каталог расширений" if locale == "ru" else "Browse extensions"
        text, count = re.subn(r"(?m)^(unified-extensions-discover-extensions =\n    \.label = ).*$", lambda m: m[1] + label, browser[name].decode())
        if count != 1:
            raise ValueError("Unexpected extensions catalogue label")
        browser[name] = text.encode()
    for locale, intro in [
        ("ru", 'Расширения добавляют возможности браузера. В каталоге Mozilla можно <a data-l10n-name="learn-more-trigger">узнать о проверке и рекомендациях</a> перед установкой.'),
        ("en-US", 'Extensions add capabilities to your browser. Read about <a data-l10n-name="learn-more-trigger">Mozilla’s review and recommendation process</a> before installing.'),
    ]:
        name = f"localization/{locale}/toolkit/about/aboutAddons.ftl"
        if source_build and locale == "ru" and name not in toolkit:
            continue
        text, count = re.subn(r"(?m)^discopane-intro3 =[^\n]*(?:\n[ \t]+[^\n]*)*", "discopane-intro3 = " + intro, toolkit[name].decode())
        if count != 1:
            raise ValueError("Unexpected extensions introduction")
        heading = "Расширения и темы" if locale == "ru" else "Extensions and themes"
        text, count = re.subn(r"(?m)^discover-heading = .*$", "discover-heading = " + heading, text)
        if count != 1:
            raise ValueError("Unexpected extensions heading")
        catalogue = "Каталог Mozilla" if locale == "ru" else "Mozilla catalogue"
        text, count = re.subn(r"(?m)^(find-more-addons-promo =\n[ \t]+\.heading = ).*$", lambda match: match[1] + catalogue, text)
        if count != 1:
            raise ValueError("Unexpected extensions catalogue heading")
        toolkit[name] = text.encode()
    for name, data in list(browser.items()):
        if name.endswith("/branding/brand.ftl") or name.endswith("/branding/brand.properties"):
            text = data.decode("utf-8")
            text = re.sub(r"(?m)^(-?brand(?:ShorterName|ShortName|FullName|ProductName|-shorter-name|-short-name|-full-name|-product-name)\s*=).*$", r"\1 Night", text)
            text = re.sub(r"(?m)^(-?vendor(?:ShortName|-short-name)\s*=).*$", r"\1 Night", text)
            browser[name] = text.encode("utf-8")
    for name in list(browser):
        match = re.search(r"/branding/(?:icon|default|about-logo)(\d+)\.png$", name)
        if match and (source / f"branding/icon{match[1]}.png").exists():
            browser[name] = (source / f"branding/icon{match[1]}.png").read_bytes()
    icon_directory = target / "browser/chrome/icons/default"
    icon_directory.mkdir(parents=True, exist_ok=True)
    shutil.copy2(source / "branding/night.ico", icon_directory / "main-window.ico")
    for size in [16, 32, 48, 64, 128]:
        shutil.copy2(source / f"branding/icon{size}.png", icon_directory / f"default{size}.png")
    for name in list(browser):
        if "/branding/" in name and name.endswith(("about-logo.svg", "icon32.svg", "icon64.svg", "icon128.svg", "identity-icons-brand.svg")):
            browser[name] = (source / "branding/about-logo.svg").read_bytes()
    for name in list(browser):
        if name.endswith("browser/sidebar/firefox.svg"):
            browser[name] = (source / "branding/about-logo.svg").read_bytes()
        if "/branding/" in name and name.endswith(("about-logo.png", "about-logo@2x.png", "about-logo-private.png", "about-logo-private@2x.png")):
            browser[name] = (source / "branding/icon256.png").read_bytes()
        elif "/branding/" in name and name.endswith("wordmark.svg"):
            browser[name] = (source / "branding/wordmark.svg").read_bytes()
        elif name.endswith("aboutlogins/components/login-intro.css"):
            browser[name] += b"\n.illustration { display: none !important; }\n"
        elif name.endswith("aboutlogins/components/login-filter.css"):
            browser[name] += b"\n" + (source / "login-component.css").read_bytes()
        elif name.endswith("aboutlogins/aboutLogins.html"):
            text = browser[name].decode()
            text = re.sub(r'<li data-l10n-id="login-intro-instructions-fxa(?:2|-settings)"[^>]*>\s*</li>', "", text)
            browser[name] = text.encode()
    for name in list(toolkit):
        if name.endswith("extensions/components/addons-promo.css"):
            toolkit[name] += b"\n.image-container { display: none; } :host { --addons-promo-text-padding-inline: 0; }\n"
        elif name.endswith("global/elements/moz-page-nav-button.css"):
            toolkit[name] += b"\n" + (source / "navigation-component.css").read_bytes()
        elif name.endswith("global/aboutNetError.css"):
            toolkit[name] += b"\n.felt-privacy-container > .img-container { display: none !important; } .felt-privacy-container { justify-content: center; }\n"
    for name in list(toolkit):
        if name.endswith("global/in-content/common.css"):
            toolkit[name] += b"\n" + (source / "theme.css").read_bytes() + b"\n" + (source / "internal.css").read_bytes()
    for locale in ["ru", "en-US"]:
        name = f"localization/{locale}/toolkit/branding/brandings.ftl"
        if source_build and locale == "ru" and name not in toolkit:
            continue
        text = toolkit[name].decode()
        for key, ru, en in [
            ("firefox-suggest", "Подсказки", "Suggestions"),
            ("firefoxview", "Обзор вкладок", "Tab overview"),
            ("firefoxlabs", "Эксперименты", "Experiments"),
            ("screenshots", "Снимки страниц", "Screenshots"),
            ("translations", "Перевод страниц", "Translations"),
        ]:
            text, count = re.subn(rf"(?m)^-{key}-brand-name = .*$", f"-{key}-brand-name = {ru if locale == 'ru' else en}", text)
            if count != 1:
                raise ValueError("Internal feature name changed")
        text, count = re.subn(r"(?m)^-firefox-home-brand-name =[^\n]*(?:\n[ \t]+[^\n]*)*", lambda match: match[0].replace(" Firefox", "").replace("Firefox ", ""), text)
        if count != 1:
            raise ValueError("Home feature name changed")
        toolkit[name] = text.encode()
    name = "chrome/browser/content/browser/preferences/main.js"
    text = browser[name].decode()
    for illustration in ["kit-happy", "kit-concerned"]:
        original = f'imagesrc: "chrome://global/skin/illustrations/{illustration}.svg"'
        if text.count(original) != 1:
            raise ValueError("Default-browser illustration changed")
        text = text.replace(original, 'imagesrc: ""')
    browser[name] = text.encode()
    for locale in ["ru", "en-US"]:
        name = f"localization/{locale}/browser/preferences/preferences.ftl"
        if source_build and locale == "ru" and name not in browser:
            continue
        text = browser[name].decode()
        for key, message in [
            ("is-default-browser-2", "{ -brand-short-name } — браузер по умолчанию." if locale == "ru" else "{ -brand-short-name } is your default browser."),
            ("is-not-default-browser-2", "{ -brand-short-name } не выбран браузером по умолчанию." if locale == "ru" else "{ -brand-short-name } is not your default browser."),
        ]:
            text, count = re.subn(rf"(?m)^({key} =\n[ \t]+\.message = ).*$", lambda match: match[1] + message, text)
            if count != 1:
                raise ValueError("Default-browser message changed")
        browser[name] = text.encode()
    name = "chrome/browser/content/browser/preferences/preferences.js"
    text = browser[name].decode()
    for original, replacement, expected in [
        ('? "paneSync"\n    : "paneGeneral"', '? "paneHome"\n    : "paneGeneral"', 1),
        ('redesignEnabled ? "sync" : "general"', 'redesignEnabled ? "home" : "general"', 1),
        ('iconSrc: "chrome://browser/skin/sidebar/firefox.svg"', 'iconSrc: "chrome://browser/content/night/branding/about-logo.svg"', 2),
    ]:
        if text.count(original) != expected:
            raise ValueError("Advanced settings integration changed")
        text = text.replace(original, replacement)
    browser[name] = text.encode()
    defaults = json.loads((ROOT / "config/preferences.json").read_text())
    browser["defaults/preferences/00-night.js"] = "\n".join(
        f"pref({json.dumps(name)}, {json.dumps(value)});" for name, value in defaults.items()
    ).encode()
    write_jar(target / "browser/omni.ja", browser)
    write_jar(target / "omni.ja", toolkit)
    commit_time = int(subprocess.check_output(["git", "show", "-s", "--format=%ct", "HEAD"], cwd=ROOT, text=True).strip())
    build_id = datetime.fromtimestamp(commit_time, timezone.utc).strftime("%Y%m%d%H%M%S")
    config["App"]["BuildID"] = build_id
    config["App"].update({"Name": "Night", "Vendor": "Night", "RemotingName": "night-browser",
                          "Profile": "NightPreview",
                          "SourceRepository": "https://github.com/1atex/night", "SourceStamp": revision})
    if not config.has_section("AppUpdate"):
        config.add_section("AppUpdate")
    config["AppUpdate"]["URL"] = "https://updates.invalid/"
    config["XRE"]["EnableProfileMigrator"] = "0"
    if not config.has_section("Crash Reporter"):
        config.add_section("Crash Reporter")
    config["Crash Reporter"]["Enabled"] = "0"
    with (target / "browser/application.ini").open("w", encoding="utf-8") as stream:
        config.write(stream, space_around_delimiters=False)
    distribution = target / "distribution"
    distribution.mkdir(exist_ok=True)
    (distribution / "policies.json").write_text(json.dumps({"policies": {
        "DisableAppUpdate": True, "DontCheckDefaultBrowser": True, "DisableTelemetry": True,
    }}, indent=2))
    shutil.copy2(ROOT / "LICENSE", output / "LICENSE")
    if platform == "windows_x64":
        (output / "Night.exe.config").write_text(
            '<?xml version="1.0" encoding="utf-8"?>\n'
            '<configuration><runtime><AppContextSwitchOverrides value="Switch.System.IO.UseLegacyPathHandling=false;Switch.System.IO.BlockLongPaths=false" /></runtime></configuration>\n',
            encoding="utf-8")
    (output / "BUILD.json").write_text(json.dumps({
        **engine_manifest,
        "night_revision": revision, "night_version": json.loads((ROOT / "package.json").read_text())["version"], "night_build_id": build_id,
        "upstream": PIN, "platform": platform, "runtime_origin": "compiled-source" if source_build else "mozilla-release-binary",
        "island_companion": json.loads((ROOT / "scripts/preview/island.json").read_text()),
        "type": "Night shell and services on a pinned Mozilla Firefox native runtime",
        "source": f"https://github.com/1atex/night/tree/{revision}",
    }, indent=2))
    (output / "README.txt").write_text(
        "Night Browser 0.18.11 Preview\n\n"
        "Распакуй всю папку в доступное для записи место и запусти Night.exe.\n"
        "В portable-версии профиль хранится в папке profile рядом с Night.exe.\n"
        "После установки через setup профиль находится в %LOCALAPPDATA%\\NightBrowser\\profile.\n"
        "Боковая панель: рабочие области, закреплённые вкладки, поиск.\n"
        "Правый клик по вкладке: закрепление, перенос в область, исключение из выгрузки.\n"
        "Alt+P: найти вкладку. Alt+B: скрыть панель. Alt+S: разделить экран.\n"
        "Кнопки внизу панели: split view, запросы, память, настройки.\n"
        "Перехват включается вручную для выбранной вкладки.\n\n"
        "Это тестовая версия. Обновления: Настройки → Обновления.\n"
        "Нативное ядро: Mozilla Firefox / Gecko 160.0.\n"
        "Оболочка, рабочие области, управление памятью и сетевые инструменты: Night.\n"
        "Windows-приложение имеет ресурсы Night и пока не подписано.\n"
        "Night: https://github.com/1atex/night\n"
        "Firefox source: " + PIN["source"] + "\n",
        encoding="utf-8-sig")
    print(f"Packaged Night preview: {output}")


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("--runtime", type=Path, required=True)
    parser.add_argument("--output", type=Path, required=True)
    parser.add_argument("--archive", type=Path, required=True)
    parser.add_argument("--platform", choices=["windows_x64", "linux_x64"], required=True)
    parser.add_argument("--source-build", action="store_true")
    args = parser.parse_args()
    package(args.runtime, args.output, args.archive, args.platform, args.source_build)
