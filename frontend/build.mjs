// Build the frontend into ./dist with esbuild (no Vite needed).
//   node build.mjs           — production build
//   node build.mjs --watch   — rebuild on change (backend serves ./dist)
import { cpSync, existsSync, mkdirSync, rmSync } from "node:fs";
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
cpSync(join(root, "field-forms"), join(dist, "field"), { recursive: true });

/** @type {import('esbuild').BuildOptions} */
const options = {
  entryPoints: { app: join(root, "src/main.tsx"), "app-css": join(root, "src/styles.css") },
  outdir: join(dist, "assets"),
  entryNames: "[name]",
  publicPath: "/assets",
  assetNames: "models/[name]-[hash]",
  loader: { ".glb": "file" },
  // three.js lives in a lazily loaded chunk (the 3D station), not in app.js.
  chunkNames: "chunks/[name]-[hash]",
  splitting: true,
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
      // The 3D model of the station is not part of the public repository. Without it the panel
      // asks for a file that is not there and shows the flat drawing instead.
      name: "optional-model",
      setup(build) {
        build.onResolve({ filter: /\.glb$/ }, (args) =>
          existsSync(join(args.resolveDir, args.path)) ? undefined : { path: args.path, namespace: "no-model" });
        build.onLoad({ filter: /.*/, namespace: "no-model" }, () => ({ contents: 'export default "/assets/models/none.glb"' }));
      },
    },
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
          // index.html is served no-cache, the bundle with max-age: version the bundle URLs by
          // content so a rebuilt panel is never mixed with a cached old app.js / app.css.
          const { createHash } = await import("node:crypto");
          const { readFileSync, writeFileSync } = await import("node:fs");
          const page = join(dist, "index.html");
          let html = readFileSync(join(root, "index.html"), "utf8");
          for (const name of ["app.js", "app.css"]) {
            const file = join(dist, "assets", name);
            if (!existsSync(file)) continue;
            const v = createHash("sha256").update(readFileSync(file)).digest("hex").slice(0, 12);
            html = html.replace(`/assets/${name}"`, `/assets/${name}?v=${v}"`);
          }
          writeFileSync(page, html);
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
