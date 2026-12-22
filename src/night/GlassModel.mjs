function rgb(text) {
  const match = /^rgba?\((\d+),\s*(\d+),\s*(\d+)(?:,\s*([\d.]+))?\)$/.exec(text);
  return match && (match[4] === undefined || +match[4] > .8) ? match.slice(1,4).map(Number) : null;
}

function luminance(color) {
  const [r,g,b] = color.map(n => n / 255).map(n => n <= .04045 ? n / 12.92 : ((n + .055) / 1.055) ** 2.4);
  return .2126*r + .7152*g + .0722*b;
}

export function glassColor(background, foreground, dark) {
  const text = rgb(foreground) ?? (dark ? [250,250,250] : [20,20,20]);
  const ink = luminance(text);
  const surface = rgb(background) ?? (ink > .3 ? [20,21,24] : [250,250,251]);
  const light = luminance(surface) > ink;
  const worst = light ? 0 : 255;
  for (let opacity = light ? 80 : 65; opacity <= 100; opacity += 5) {
    const base = luminance(surface.map(n => (n * opacity + worst * (100 - opacity)) / 100));
    const contrast = light ? (base + .05)/(ink + .05) : (ink + .05)/(base + .05);
    if (contrast >= 4.5) return `rgb(${surface.join(" ")} / ${opacity}%)`;
  }
  return `rgb(${surface.join(" ")})`;
}
