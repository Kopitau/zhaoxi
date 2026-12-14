import { sign, verify, createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
const version = JSON.parse(fs.readFileSync("apps/desktop/tauri.conf.json")).version;
const files = {};
for (const [target, folder] of [["macos-arm64", "release/bundle/macos"],["windows-x64","windows-portable/release"]]) {
  const name = `zhaoxi-${version}-${target}.zip`;
  files[name] = createHash("sha256").update(fs.readFileSync("apps/desktop/target/" + folder + "/" + name)).digest("hex");
}
const payload = JSON.stringify({version, files});
const secret = fs.readFileSync(path.join(os.homedir(), ".config/zhaoxi-release/ed25519.pem"));
const signature = sign(null, Buffer.from(payload), secret);
if (!verify(null, Buffer.from(payload), fs.readFileSync("apps/desktop/update.pub"), signature)) throw Error("更新密钥不匹配");
fs.writeFileSync("apps/desktop/target/update.json", JSON.stringify({payload, signature:signature.toString("base64")}));
