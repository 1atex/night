const STARTUP_GRACE_MS = 1500;

export async function preparePopup(popup) {
  await popup.browserReady;
  if (popup.destroyed || !popup.blockParser) return;

  const {extension, window} = popup;
  if (extension.backgroundState === "suspending") {
    extension.emit("background-script-reset-idle", {reason: "event"});
  }
  if (extension.backgroundState === "stopped" || extension.backgroundState === "starting") {
    let timer;
    try {
      await Promise.race([
        extension.wakeupBackground(),
        popup.browserLoaded.catch(() => {}),
        new Promise(resolve => { timer = window.setTimeout(resolve, STARTUP_GRACE_MS); }),
      ]);
    } catch (error) {
      if (!popup.destroyed && !extension.hasShutdown) console.error(error);
    } finally {
      window.clearTimeout(timer);
    }
  }
  if (!popup.destroyed) popup.unblockParser();
}

const restarting = new Set();

async function restartable(policy) {
  const {AddonManager} = ChromeUtils.importESModule("resource://gre/modules/AddonManager.sys.mjs");
  const addon = await AddonManager.getAddonByID(policy.id);
  if (!addon?.isActive || addon.type !== "extension" || addon.isBuiltin || addon.isSystem ||
      addon.temporarilyInstalled || !(addon.permissions & AddonManager.PERM_CAN_DISABLE) ||
      WebExtensionPolicy.getByID(policy.id) !== policy) return null;
  return addon;
}

async function restart(window, policy) {
  const {id} = policy;
  if (restarting.has(id)) return;
  restarting.add(id);
  try {
    const addon = await restartable(policy);
    if (!addon || window.closed) return;
    const name = addon.name.replace(/[\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]/g, " ");
    const warning = policy.permissions.includes("proxy")
      ? "Во время перезапуска запросы могут пройти без прокси."
      : "Несохранённые изменения могут пропасть. Может потребоваться повторная разблокировка.";
    const message = `«${name}» (${id}) ненадолго отключится во всех окнах этого профиля. ${warning}`;
    if (!Services.prompt.confirm(window, "Перезапустить расширение?", message)) return;
    const current = await restartable(policy);
    if (!current || window.closed) return;
    await current.reload();
    if (!current.isActive) throw new Error("Проверь, включено ли расширение на странице about:addons.");
  } catch (error) {
    if (!window.closed) Services.prompt.alert(window, "Не удалось перезапустить расширение", error.message);
  } finally {
    restarting.delete(id);
  }
}

export function addRestartAction(menu) {
  const manage = menu.querySelector(".customize-context-manageExtension, .unified-extensions-context-menu-manage-extension");
  const id = menu.triggerNode?.closest("[data-extensionid]")?.dataset.extensionid;
  if (!manage || !id || menu.querySelector(".night-restart-extension")) return;
  const policy = WebExtensionPolicy.getByID(id);
  if (!policy?.active || policy.extension?.isPrivileged || policy.extension?.temporarilyInstalled) return;

  const item = menu.ownerDocument.createXULElement("menuitem");
  item.className = "night-restart-extension";
  item.setAttribute("label", "Перезапустить расширение…");
  item.disabled = true;
  manage.after(item);
  const window = menu.ownerDocument.defaultView;
  item.addEventListener("command", () => restart(window, policy));
  function remove(event) {
    if (event.target !== menu) return;
    item.remove();
    menu.removeEventListener("popuphidden", remove);
  }
  menu.addEventListener("popuphidden", remove);

  restartable(policy).then(addon => {
    if (!item.isConnected) return;
    if (!addon) item.remove();
    else item.disabled = restarting.has(id);
  }).catch(() => item.remove());
}
