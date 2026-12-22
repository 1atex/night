import {validAvatar} from './AvatarModel.mjs';
export const PROFILE_ID = /^(?:default|[a-f0-9]{32})$/;
export const PROFILE_COLORS = {moon: "#b9c1ce", violet: "#bb9af7", sky: "#83b9f2", jade: "#86c9b0", amber: "#e5bd82", rose: "#df9aaf"};
const badges = new Map([
  ["initial", ["portrait", "Силуэт"]], ["☾", ["moon", "Луна"]], ["✦", ["spark", "Искра"]],
  ["⚡", ["flash", "Молния"]], ["☁", ["cloud", "Облако"]], ["◈", ["gem", "Кристалл"]],
  ["⌘", ["command", "Команда"]], ["🎧", ["headphones", "Наушники"]],
]);
export const PROFILE_ICONS = [...badges.keys()];
export function badgeLabel(key) { return badges.get(key)[1]; }
export function profileName(value) {
  if (typeof value !== "string") throw new Error("Укажи название профиля.");
  const name = value.trim();
  if (!name || name.length > 40 || /[\x00-\x1f\x7f]/.test(name)) throw new Error("Название должно содержать от 1 до 40 символов.");
  return name;
}
export function profileMetadata(value, id) {
  if (!PROFILE_ID.test(id)) throw new Error("Неизвестный профиль.");
  let name;
  try { name = profileName(value?.name); } catch { name = id === "default" ? "Личный" : "Профиль"; }
  return {id, name, ...(validAvatar(value?.avatar)?{avatar:value.avatar}:{}), color: Object.hasOwn(PROFILE_COLORS, value?.color) ? value.color : "moon", icon: PROFILE_ICONS.includes(value?.icon) ? value.icon : "initial"};
}
export function profileBadge(value) { return badges.get(value?.icon)?.[0] ?? "portrait"; }
