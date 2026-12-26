import {execFileSync} from "node:child_process";
import {mkdirSync, readFileSync, rmSync, writeFileSync} from "node:fs";
import {dirname, join} from "node:path";

const [platform, destination] = process.argv.slice(2);
if (!["desktop", "android", "ios", "web"].includes(platform) || !destination)
  throw new Error("Usage: node scripts/native-icons.mjs desktop|android|ios|web output-directory");

const fox = readFileSync(new URL("../web/public/assets/brand/fox.svg", import.meta.url), "utf8");
const background = "#121214";

function render(path, pixels, viewport, markHeight, circle = false) {
  const inset = (viewport - markHeight) / 2;
  const disc = circle ? `<circle cx="${viewport / 2}" cy="${viewport / 2}" r="${viewport * 0.47}" fill="${background}"/>` : "";
  // The nested viewBox preserves the original aspect ratio.
  const mark = fox.replace(/<svg\b[^>]*\bviewBox="([^"]+)"[^>]*>/, (_, viewBox) =>
    `<svg x="${inset}" y="${inset}" width="${markHeight}" height="${markHeight}" viewBox="${viewBox}">`);
  const plate = platform === "ios" || platform === "web" ? `<rect width="100%" height="100%" fill="${background}"/>` : disc;
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${pixels}" height="${pixels}" viewBox="0 0 ${viewport} ${viewport}">${plate}${mark}</svg>`;
  mkdirSync(dirname(path), {recursive:true});
  execFileSync("rsvg-convert", ["-o", path], {input:svg});
}

if (platform === "web") {
  for (const size of [192, 512]) render(join(destination, `arket-${size}.png`), size, 72, 55);
  // Keep the tips of the fox inside the maskable icon's circular safe zone.
  render(join(destination, "arket-maskable.png"), 512, 72, 44);
} else if (platform === "ios") {
  render(join(destination, "AppIcon.png"), 1024, 72, 55);
} else if (platform === "desktop") {
  render(join(destination, "icon.png"), 128, 72, 55, true);
} else {
  for (const [density, scale] of Object.entries({mdpi:1, hdpi:1.5, xhdpi:2, xxhdpi:3, xxxhdpi:4})) {
    const dir = join(destination, `mipmap-${density}`);
    render(join(dir, "ic_launcher.png"), 48 * scale, 72, 55, true);
    render(join(dir, "ic_launcher_foreground.png"), 108 * scale, 108, 55);
    // Android tints the small notification icon from its alpha mask.
    render(join(destination, `drawable-${density}`, "ic_arket_notification.png"), 24 * scale, 24, 22);
    rmSync(join(dir, "ic_launcher_round.png"), {force:true});
  }
  const adaptive = join(destination, "mipmap-anydpi-v26", "ic_launcher.xml");
  mkdirSync(dirname(adaptive), {recursive:true});
  writeFileSync(adaptive, `<adaptive-icon xmlns:android="http://schemas.android.com/apk/res/android">
    <background android:drawable="@color/arket_launcher_background"/>
    <foreground android:drawable="@mipmap/ic_launcher_foreground"/>
    <monochrome android:drawable="@mipmap/ic_launcher_foreground"/>
</adaptive-icon>
`);
  const colors = join(destination, "values", "arket_launcher.xml");
  mkdirSync(dirname(colors), {recursive:true});
  writeFileSync(colors, `<resources><color name="arket_launcher_background">${background}</color></resources>\n`);
  // These Tauri scaffold drawables have no remaining callers.
  rmSync(join(destination, "drawable-v24", "ic_launcher_foreground.xml"), {force:true});
  rmSync(join(destination, "drawable", "ic_launcher_background.xml"), {force:true});
}
