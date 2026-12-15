import { readFileSync } from "node:fs";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";

// The stage is a production subset of the root lock, not an identical lockfile.
export function assertReleaseDependencies(root) {
  const read = (file) => JSON.parse(readFileSync(path.join(root, file), "utf8"));
  const rootPackage = read("package.json");
  const stagePackage = read("build-inputs/release0124-stage/package.json");
  const rootLock = read("package-lock.json");
  const stageLock = read("build-inputs/release0124-stage/package-lock.json");
  const equal = (a, b, label) => {
    if (!isDeepStrictEqual(a, b)) throw new Error(`RELEASE_DEPENDENCY_MISMATCH ${label}`);
  };
  equal(rootPackage.dependencies, stagePackage.dependencies, "root/stage dependencies");
  equal(rootPackage.overrides ?? {}, stagePackage.overrides ?? {}, "root/stage overrides");
  for (const [label, pkg, lock] of [["root", rootPackage, rootLock], ["stage", stagePackage, stageLock]]) {
    if (!lock.packages?.[""]) throw new Error(`RELEASE_DEPENDENCY_MISMATCH ${label} lock root missing`);
    equal(pkg.version, lock.packages[""].version, `${label} lock version`);
    equal(pkg.dependencies, lock.packages[""].dependencies, `${label} lock dependencies`);
  }
  equal(rootPackage.version, stagePackage.version, "root/stage version");
  for (const name of Object.keys(stagePackage.dependencies)) {
    if (!stageLock.packages[`node_modules/${name}`])
      throw new Error(`RELEASE_DEPENDENCY_MISMATCH missing stage lock node_modules/${name}`);
  }
  for (const [name, entry] of Object.entries(stageLock.packages)) {
    if (!name) continue;
    // A deployed cloud package has no caller overrides. Exact, globally
    // pinned edges must resolve to the approved version in the stage lock
    // itself, or npm ci will try to install a second, missing version.
    for (const [dependency, spec] of Object.entries(entry.dependencies ?? {})) {
      const pin = stagePackage.overrides?.[dependency];
      if (typeof pin !== "string" || !/^\d+\.\d+\.\d+$/.test(pin) ||
          typeof spec !== "string" || !/^\d+\.\d+\.\d+$/.test(spec)) continue;
      equal(spec, pin, name + " exact edge " + dependency);
      equal(stageLock.packages["node_modules/" + dependency]?.version, pin, "stage pin " + dependency);
    }
    const other = rootLock.packages[name];
    if (!other) throw new Error(`RELEASE_DEPENDENCY_MISMATCH missing root lock ${name}`);
    for (const field of ["version", "resolved", "integrity"]) {
      equal(other[field], entry[field], `${name} ${field}`);
    }
  }
}
