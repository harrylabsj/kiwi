import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, expect, it } from "vitest";
import { openingArtifact } from "../src/cloud/opening-artifact.js";

const hash = (data: string) => "sha256:" + createHash("sha256").update(data).digest("hex");
const roots: string[] = [];
afterEach(() => {
  while (roots.length) rmSync(roots.pop()!, { recursive: true, force: true });
});

function fixture() {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "kiwi-program-check-")));
  roots.push(dir);
  const paths = ["index.js", "package.json", "deployment-lock.json", "prepare.mjs", "runtime-package.json",
    "shipping-source.json", "app/cloud/main.js", "app/cloud/bootstrap.js", "app/cloud/opening-artifact.js",
    "scripts/install.mjs", "contracts/example.json"];
  const files = paths.map(name => {
    const relative = name === "deployment-lock.json" ? "package-lock.json" : name;
    if (!["prepare.mjs","runtime-package.json","shipping-source.json"].includes(name)) {
      mkdirSync(dirname(join(dir, relative)), {recursive:true});
      writeFileSync(join(dir, relative), name);
    }
    return { path: name, size: Buffer.byteLength(name), sha256: hash(name) };
  });
  const manifest = {artifact_kind:"kiwi-merchant-cloud-package", runtime_version:"0.12.48", file_count:files.length, files,
    artifact_sha256:hash(files.map(item => item.path + "\0" + item.sha256).sort().join("\n"))};
  const save = () => writeFileSync(join(dir,"build-manifest.json"), JSON.stringify(manifest));
  save();
  const module = pathToFileURL(join(dir,"app/cloud/opening-artifact.js")).href;
  return {dir,manifest,save,check:()=>openingArtifact(dir,"0.12.48",module)};
}

it("仅核对本次原程序和部署锁，忽略配置、数据与已安装依赖，拒绝借用其他目录", () => {
  const {dir,manifest,check} = fixture();
  for (const name of ["cloud.config.json","pilot/merchant.yaml","node_modules/example/index.js",".kiwi-runtime/session"]) {
    mkdirSync(dirname(join(dir, name)), {recursive:true});
    writeFileSync(join(dir, name),"mutable");
  }
  expect(check()).toBe(manifest.artifact_sha256);
  expect(openingArtifact(dir,manifest.runtime_version)).toBeUndefined();
});

it.each(["app/cloud/main.js", "index.js", "contracts/example.json", "package-lock.json", "package.json",
  "scripts/install.mjs", "app/unlisted.js"])("部署文件变化后不再返回制品摘要 %s", name => {
  const {dir,check} = fixture();
  writeFileSync(join(dir,name),"x".repeat(name==="package-lock.json"?"deployment-lock.json".length:name.length));
  expect(check()).toBeUndefined();
});

it("缺失文件、链接、错误版本及清单不符均不能证明程序一致", () => {
  const {dir,check,manifest,save} = fixture();
  const file = join(dir,"app/cloud/main.js");
  rmSync(file);
  expect(check()).toBeUndefined();
  writeFileSync(join(dir,"copy"),"app/cloud/main.js");
  symlinkSync(join(dir,"copy"),file);
  expect(check()).toBeUndefined();
  rmSync(file);
  writeFileSync(file,"app/cloud/main.js");
  expect(check()).toBe(manifest.artifact_sha256);
  manifest.runtime_version="0.12.47";
  save();
  expect(check()).toBeUndefined();
  manifest.runtime_version="0.12.48";
  manifest.artifact_sha256=hash("other");
  save();
  expect(check()).toBeUndefined();
});
