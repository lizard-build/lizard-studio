// Rebuilds src/panel/vendor/a2ui.js, the A2UI renderer the panel loads when a reply carries an
// <a2ui-json> block (src/panel/a2ui.js). It bundles the official packages, pinned below, with
// scripts/a2ui-entry.js: the v1.0 MessageProcessor and basic catalog (@a2ui/web_core) and
// <a2ui-surface> (@a2ui/lit). Apache-2.0; their notices stay at the end of the bundle.
//
//   node scripts/build-a2ui.mjs
//
// scripts/a2ui-icons.json picks the Phosphor icon (MIT) each A2UI Icon name is drawn with.
// Installs into a temporary folder with --ignore-scripts and bundles with esbuild; nothing is
// added to this repo's dependencies. The extension loads no code from the network.
import { mkdtempSync, writeFileSync, readFileSync, rmSync, copyFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";

const PACKAGES = ["@a2ui/lit@0.17.0", "@a2ui/web_core@0.17.0", "@a2ui/markdown-it@0.2.5", "@phosphor-icons/core@2.1.1"];
const ESBUILD = "esbuild@0.24.2";
const root = new URL("..", import.meta.url).pathname;
const dir = mkdtempSync(join(tmpdir(), "studio-a2ui-"));
try {
  writeFileSync(join(dir, "package.json"), JSON.stringify({ private: true }));
  execFileSync("npm", ["install", "--ignore-scripts", "--no-audit", "--no-fund", ...PACKAGES], { cwd: dir, stdio: "inherit" });
  copyFileSync(join(root, "scripts/a2ui-entry.js"), join(dir, "entry.js"));
  // The catalog's Icon names drawn with Phosphor (regular, MIT), as the rest of the panel:
  // scripts/a2ui-icons.json maps each A2UI name to a Phosphor one; only those paths ship.
  const names = JSON.parse(readFileSync(join(root, "scripts/a2ui-icons.json"), "utf8"));
  const paths = {};
  for (const [a2ui, phosphor] of Object.entries(names)) {
    const svg = readFileSync(join(dir, "node_modules/@phosphor-icons/core/assets/regular", phosphor + ".svg"), "utf8");
    paths[a2ui] = svg.replace(/^[\s\S]*?<svg[^>]*>/, "").replace(/<\/svg>\s*$/, "").replace(/<rect width="256" height="256" fill="none"\/>/, "").trim();
  }
  writeFileSync(join(dir, "icons.js"), "export const ICONS = " + JSON.stringify(paths) + ";\n");
  const out = join(dir, "a2ui.js");
  execFileSync("npx", ["-y", ESBUILD, "entry.js", "--bundle", "--format=iife", "--minify", "--target=chrome120",
    "--legal-comments=eof", "--outfile=" + out], { cwd: dir, stdio: "inherit" });
  const header = "/* Lizard Studio vendor bundle: " + PACKAGES.join(", ") +
    " (Apache-2.0). Built by scripts/build-a2ui.mjs; do not edit. */\n";
  writeFileSync(join(root, "src/panel/vendor/a2ui.js"), header + readFileSync(out, "utf8"));
  console.log("wrote src/panel/vendor/a2ui.js");
} finally {
  rmSync(dir, { recursive: true, force: true });
}
