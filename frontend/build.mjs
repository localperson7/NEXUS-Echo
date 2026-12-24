// Build the frontend into ./dist with esbuild (no Vite needed).
//   node build.mjs           — production build
//   node build.mjs --watch   — rebuild on change (backend serves ./dist)
import { cpSync, mkdirSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import * as esbuild from "esbuild";

const root = dirname(fileURLToPath(import.meta.url));
const dist = join(root, "dist");
const watch = process.argv.includes("--watch");

rmSync(dist, { recursive: true, force: true });
mkdirSync(join(dist, "assets"), { recursive: true });
cpSync(join(root, "index.html"), join(dist, "index.html"));
cpSync(join(root, "favicon.svg"), join(dist, "favicon.svg"));
cpSync(join(root, "fonts"), join(dist, "fonts"), { recursive: true });

/** @type {import('esbuild').BuildOptions} */
const options = {
  entryPoints: { app: join(root, "src/main.tsx"), "app-css": join(root, "src/styles.css") },
  outdir: join(dist, "assets"),
  entryNames: "[name]",
  bundle: true,
  format: "esm",
  target: ["es2022"],
  jsx: "automatic",
  minify: !watch,
  sourcemap: watch ? "inline" : false,
  legalComments: "none",
  define: { "process.env.NODE_ENV": JSON.stringify(watch ? "development" : "production") },
  logLevel: "info",
  plugins: [
    {
      // Emit the stylesheet as assets/app.css (esbuild would name it app-css.css).
      name: "rename-css",
      setup(build) {
        build.onEnd(async (result) => {
          if (result.errors.length) return;
          const { renameSync, existsSync } = await import("node:fs");
          const from = join(dist, "assets", "app-css.css");
          if (existsSync(from)) renameSync(from, join(dist, "assets", "app.css"));
          const stray = join(dist, "assets", "app-css.js");
          if (existsSync(stray)) rmSync(stray);
        });
      },
    },
  ],
};

if (watch) {
  const ctx = await esbuild.context(options);
  await ctx.watch();
  console.log("esbuild: watching src/ → dist/ (Ctrl+C to stop)");
} else {
  await esbuild.build(options);
}
