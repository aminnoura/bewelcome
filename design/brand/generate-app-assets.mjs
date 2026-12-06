// Renders the app icons, adaptive icon layers, splash and favicon (app/assets) from the official mark.
// node design/brand/generate-app-assets.mjs   (uses sharp from graphql/node_modules)
import { createRequire } from "node:module";
import { readFileSync, mkdirSync } from "node:fs";

const root = new URL("../..", import.meta.url).pathname.replace(/\/$/, "");
const require = createRequire(`${root}/graphql/package.json`);
const sharp = require("sharp");

const markSvg = readFileSync(`${root}/design/brand/logo_icon_2025.svg`, "utf8");
const paths = [...markSvg.matchAll(/\sd="([^"]+)"/g)].map((m) => m[1]);
const MW = 490, MH = 568;

const out = `${root}/app/assets`;
const preview = process.argv[2];
if (preview) mkdirSync(preview, { recursive: true });

/** The mark, `h` px tall, centred at (cx, cy); optional soft shadow under it. */
function mark({ size, h, cx = size / 2, cy = size / 2, color = "#fff", shadow = false }) {
  const s = h / MH;
  const x = cx - (MW * s) / 2;
  const y = cy - (MH * s) / 2;
  const body = paths.map((d) => `<path d="${d}"/>`).join("");
  const shade = shadow
    ? `<g transform="translate(${x},${y + h * 0.025}) scale(${s})" fill="#7A2E00" opacity="0.28" filter="url(#blur)">${body}</g>`
    : "";
  return `${shade}<g transform="translate(${x},${y}) scale(${s})" fill="${color}">${body}</g>`;
}

const defs = (size) => `<defs>
  <linearGradient id="bg" x1="0" y1="0" x2="1" y2="1">
    <stop offset="0" stop-color="#FF9A3C"/>
    <stop offset="0.55" stop-color="#F37000"/>
    <stop offset="1" stop-color="#D95A00"/>
  </linearGradient>
  <radialGradient id="glow" cx="0.3" cy="0.22" r="0.75">
    <stop offset="0" stop-color="#fff" stop-opacity="0.22"/>
    <stop offset="1" stop-color="#fff" stop-opacity="0"/>
  </radialGradient>
  <filter id="blur" x="-20%" y="-20%" width="140%" height="140%"><feGaussianBlur stdDeviation="${size * 0.012}"/></filter>
</defs>`;

const background = (size, radius = 0) =>
  `<rect width="${size}" height="${size}" rx="${radius}" fill="url(#bg)"/><rect width="${size}" height="${size}" rx="${radius}" fill="url(#glow)"/>`;

const svg = (size, inner) =>
  `<svg xmlns="http://www.w3.org/2000/svg" width="${size}" height="${size}" viewBox="0 0 ${size} ${size}">${defs(size)}${inner}</svg>`;

async function write(name, size, inner) {
  const png = await sharp(Buffer.from(svg(size, inner))).png({ compressionLevel: 9 }).toBuffer();
  await sharp(png).toFile(`${out}/${name}`);
  if (preview) await sharp(png).toFile(`${preview}/${name}`);
  console.log(name, size);
}

const S = 1024;
// Full icon (iOS, legacy Android, stores): full-bleed gradient, the platforms round it.
await write("icon.png", S, background(S) + mark({ size: S, h: S * 0.56, cy: S * 0.515, shadow: true }));
// Adaptive icon: background layer and foreground inside the 66/108 safe circle.
await write("android-icon-background.png", S, background(S));
await write("android-icon-foreground.png", S, mark({ size: S, h: S * 0.46, cy: S * 0.51, shadow: true }));
// Android 13+ themed icon: the system tints it.
await write("android-icon-monochrome.png", S, mark({ size: S, h: S * 0.46, cy: S * 0.51, color: "#000" }));
// Splash: the white mark on the brand colour (set in app.json); Android 12+ shows it in a circle.
await write("splash-icon.png", S, mark({ size: S, h: S * 0.48, cy: S * 0.51, shadow: true }));
// Favicon (web).
await write("favicon.png", 48, background(48, 11) + mark({ size: 48, h: 30, cy: 24.5 }));
