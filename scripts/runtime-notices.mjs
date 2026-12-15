import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";

// Keep the bundled third-party notice reproducible and independent of user
// configuration. Follow runtime declarations only, with no network access.
export function runtimeNotices(root, notices) {
  const seen = new Set();
  const packages = new Map();
  const modules = path.join(fs.realpathSync(root), "node_modules") + path.sep;
  function visit(folder) {
    const dir = fs.realpathSync(folder);
    if (seen.has(dir)) return;
    seen.add(dir);
    const file = path.join(dir, "package.json");
    const metadata = JSON.parse(fs.readFileSync(file, "utf8"));
    if (dir.startsWith(modules)) {
      const label = metadata.name + "@" + metadata.version;
      const statements = fs
        .readdirSync(dir)
        .filter((name) => /^(?:licen[cs]e|copying|notice|copyright)(?:[. _-][a-z0-9_. -]+)?$/iu.test(name))
        .filter((name) => fs.lstatSync(path.join(dir, name)).isFile())
        .sort()
        .map((name) => fs.readFileSync(path.join(dir, name), "utf8").trim());
      const license = typeof metadata.license === "string" ? metadata.license : "";
      packages.set(label, [label, license, ...statements].filter(Boolean).join("\n\n"));
    }
    const resolve = createRequire(file).resolve;
    for (const name of Object.keys(metadata.dependencies ?? {})) {
      if (name.startsWith("@types/")) continue;
      const local = resolve
        .paths(name)
        ?.map((base) => path.join(base, name))
        .find(
          (directory) => directory.startsWith(root) && fs.existsSync(path.join(directory, "package.json")),
        );
      if (local) visit(local);
    }
  }
  for (const workspace of ["apps/web", "apps/server", "packages/model-router", "packages/research-library"])
    visit(path.join(root, workspace));
  const document = [...packages.keys()]
    .sort()
    .map((name) => packages.get(name))
    .join("\n\n" + "-".repeat(68) + "\n\n");
  fs.writeFileSync(path.join(notices, "runtime-dependencies.txt"), document + "\n");
  fs.copyFileSync(path.join(root, "T3-CODE-LICENSE.txt"), path.join(notices, "T3-CODE-LICENSE.txt"));
}
