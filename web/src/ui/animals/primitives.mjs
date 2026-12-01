const TAU = Math.PI * 2;
export function escapeXml(text) {
  return String(text).replace(
    /[&<>"']/g,
    (c) =>
      ({
        "&": "&amp;",
        "<": "&lt;",
        ">": "&gt;",
        '"': "&quot;",
        "'": "&apos;",
      })[c],
  );
}
export function backgroundLayer(index, p) {
  const base = `<rect width="512" height="512" fill="${p.base}"/>`;
  const patterns = [
    `<circle cx="256" cy="239" r="174" fill="${p.soft}"/><circle cx="256" cy="239" r="151" fill="none" stroke="${p.light}" stroke-opacity=".22"/>`,
    `<path d="M-70 130Q100 0 315 165T650 120V600H-70Z" fill="${p.soft}"/><path d="M-50 390Q170 240 340 390T650 350" stroke="${p.light}" opacity=".3" stroke-width="36" fill="none"/>`,
    `<circle cx="256" cy="256" r="180" fill="${p.soft}"/><g fill="none" stroke="${p.light}" stroke-width="2" opacity=".35">${[0, 1, 2, 3, 4].map((i) => `<path d="M${20 + i * 16} 520Q${-25 + i * 16} 310 ${110 + i * 20} ${60 + i * 17}"/>`).join("")}${[0, 1, 2, 3].map((i) => `<ellipse cx="${55 + i * 15}" cy="${370 - i * 62}" rx="15" ry="38" transform="rotate(-35 ${55 + i * 15} ${370 - i * 62})"/>`).join("")}</g>`,
    `<circle cx="368" cy="113" r="56" fill="${p.accent}" opacity=".65"/><path d="M0 310Q185 210 512 390V512H0Z" fill="${p.soft}"/><path d="M0 450Q220 315 512 485V512H0Z" fill="${p.light}" opacity=".22"/>`,
    `<g fill="none" stroke="${p.light}" opacity=".32"><ellipse cx="256" cy="256" rx="211" ry="128" transform="rotate(-35 256 256)"/><ellipse cx="256" cy="256" rx="218" ry="145" transform="rotate(35 256 256)"/></g><circle cx="256" cy="256" r="148" fill="${p.soft}"/>`,
    `<path d="M95 512V204A161 161 0 0 1 417 204V512Z" fill="${p.soft}"/><path d="M109 512V204A147 147 0 0 1 403 204" fill="none" stroke="${p.light}" stroke-opacity=".3"/>`,
    `<circle cx="325" cy="157" r="124" fill="${p.light}" opacity=".4"/><circle cx="375" cy="124" r="111" fill="${p.base}"/><path d="M0 401Q256 290 512 401V512H0Z" fill="${p.soft}"/>`,
    `<g fill="none" stroke="${p.light}" opacity=".23">${[62, 103, 144, 185, 226, 267, 308].map((r) => `<circle cx="256" cy="263" r="${r}"/>`).join("")}</g><circle cx="256" cy="263" r="155" fill="${p.soft}"/>`,
  ];
  return base + patterns[index];
}
export function accentLayer(index, p) {
  const star = (x, y, s = 10) =>
    `<path d="M${x} ${y - s}Q${x} ${y} ${x + s} ${y}Q${x} ${y} ${x} ${y + s}Q${x} ${y} ${x - s} ${y}Q${x} ${y} ${x} ${y - s}Z"/>`;
  const patterns = [
    `${star(79, 135, 13)}${star(432, 290, 9)}${star(385, 70, 6)}`,
    `<g aria-label="Olive sprig" transform="rotate(12 456 326)">
      <path d="M430 374C446 355 456 331 459 287" fill="none" stroke="${p.accent}" stroke-width="2.8" stroke-linecap="round"/>
      <g fill="${p.accent}">
        <path d="M440 360C426 354 420 343 421 335C434 337 442 346 440 360Z"/>
        <path d="M447 346C455 332 468 329 476 332C471 343 459 349 447 346Z"/>
        <path d="M454 329C440 323 436 312 438 305C450 309 456 316 454 329Z"/>
        <path d="M457 312C465 299 475 296 482 298C479 309 468 314 457 312Z"/>
        <path d="M459 292C449 283 450 272 455 266C463 274 465 282 459 292Z"/>
      </g>
      <g fill="none" stroke="${p.ink}" stroke-opacity=".28" stroke-width="1" stroke-linecap="round">
        <path d="M439 357L426 342M451 343L471 335M453 325L442 311M460 308L477 301M459 286L456 273"/>
      </g>
    </g>`,
    `<circle cx="73" cy="286" r="7"/><circle cx="421" cy="106" r="11"/><circle cx="441" cy="143" r="4"/>`,
    `<g stroke="${p.accent}" stroke-width="3" stroke-linecap="round">${[
      0, 1, 2, 3, 4, 5, 6,
    ]
      .map((i) => {
        const a = (i * TAU) / 7;
        return `<path d="M${80 + Math.cos(a) * 17} ${110 + Math.sin(a) * 17}L${80 + Math.cos(a) * 25} ${110 + Math.sin(a) * 25}"/>`;
      })
      .join("")}</g>`,
    `<circle cx="425" cy="112" r="14"/><circle cx="83" cy="340" r="7"/>`,
    `<path d="M65 192A211 211 0 0 1 421 131" fill="none" stroke="${p.accent}" stroke-width="2" stroke-dasharray="2 9" stroke-linecap="round"/>`,
  ];
  return `<g fill="${p.accent}" opacity=".82">${patterns[index]}</g>`;
}
