// Run both projects locally. No devices are paired, no packages are published.
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { resolve, join } from "node:path";
import { fileURLToPath } from "node:url";
import { sources } from "../packages/research-library/src/intake.ts";
import { validate } from "../apps/desktop/updater.mjs";

const root = fileURLToPath(new URL("../", import.meta.url));
const location = process.argv[2] || process.env.ZHAOXI_ANDROID_ROOT;
if (!location) throw Error("请指定安卓源码目录。用法 pnpm test:platforms /path/to/native-android");
const phone = resolve(location),
  android = join(phone, "apps/android");
const gradle = join(android, process.platform === "win32" ? "gradlew.bat" : "gradlew");
const pkg = join(phone, "scripts/package-zhaoxi-android.py");
if (!existsSync(gradle) || !existsSync(pkg)) throw Error("安卓项目缺少 Gradle Wrapper 或打包脚本");
const read = (file: string) => JSON.parse(readFileSync(file, "utf8"));
const version = read(join(root, "package.json")).version;
const failures: string[] = [];
function check(name: string, run: () => void) {
  console.log("\n▶ " + name);
  try {
    run();
    console.log("通过 · " + name);
  } catch (e) {
    failures.push(name);
    console.error(e instanceof Error ? e.message : e);
  }
}
function run(cwd: string, cmd: string, args: string[]) {
  const job = spawnSync(cmd, args, {
    cwd,
    stdio: "inherit",
    shell: process.platform === "win32" && /\.(bat|cmd)$/iu.test(cmd),
  });
  if (job.error) throw job.error;
  if (job.status !== 0) throw Error(cmd + " 执行失败");
}
const pnpm = (name: string) => run(root, process.platform === "win32" ? "pnpm.cmd" : "pnpm", [name]);
check("桌面 " + version + " 类型检查", () => pnpm("typecheck"));
check("桌面业务和设备同步", () => pnpm("test"));
check("桌面更新与回滚", () => pnpm("test:updates"));
check("桌面原生窗口", () =>
  run(root, "cargo", ["test", "--locked", "--release", "--manifest-path", "apps/desktop/Cargo.toml"]),
);
check("阅读、学习、采编和 Windows 缩放模拟", () => pnpm("test:acceptance"));
check("桌面签名清单和两端安装包", () => {
  const target = join(root, "apps/desktop/target");
  const manifest = read(join(target, "update.json"));
  for (const [platform, dir] of [
    ["macos-arm64", "release/bundle/macos"],
    ["windows-x64", "windows-portable/release"],
  ] as const) {
    const item = validate(manifest, "0.0.0", platform);
    if (item?.version !== version) throw Error(platform + " 更新清单版本不一致");
    const digest = createHash("sha256")
      .update(readFileSync(join(target, dir, item.name)))
      .digest("hex");
    if (digest !== item.sha) throw Error(platform + " 安装包校验失败");
  }
});
check("电脑和手机的推荐来源标识", () => {
  const code = readFileSync(
    join(android, "app/src/main/java/org/tortotech/torto/zhaoxi/ZhaoxiFocus.kt"),
    "utf8",
  );
  const records = [...code.matchAll(/"([0-9a-f]{64})"\s+to\s+"([^"]+)"/gu)];
  const catalog = new Map(records.map((m) => [m[1], m[2]]));
  if (catalog.size !== sources.length || records.length !== sources.length) throw Error("推荐目录数量不一致");
  for (const source of sources) {
    const key = createHash("sha256").update(JSON.stringify(source.target)).digest("hex");
    if (catalog.get(key) !== source.name) throw Error("安卓目录需更新 · " + source.name);
  }
});
check("安卓单测、正式构建和静态检查", () =>
  run(android, gradle, [
    "--max-workers=4",
    "-PreleaseNativePreview=true",
    "-PcompressNativeLibraries=true",
    ":app:testDebugUnitTest",
    ":app:assembleRelease",
    ":app:lintRelease",
  ]),
);
check("安卓签名、版本和原生库", () => run(phone, process.env.PYTHON || "python3", [pkg, "--existing"]));
console.log("真机、正式通道与真实服务器另行验收。");
if (failures.length) {
  console.error("未通过 · " + failures.join("、"));
  process.exitCode = 1;
}
