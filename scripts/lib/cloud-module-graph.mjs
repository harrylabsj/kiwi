// Build-time check only. Parse the planned package without evaluating its code.
import { readFileSync } from "node:fs";
import { isBuiltin } from "node:module";
import { join, posix } from "node:path";
import ts from "typescript";
import { verifierFiles } from "./merchant-opening-package.mjs";

const managed = "app/cloud/managed-upgrade/";
const loader = managed + "artifacts.js";
const verifier = managed + "verifier/";
const roots = [
  "index.js", "prepare.mjs", "scripts/check-install-toolchain.mjs",
  "app/cloud/receive-device-decision.js", managed + "provision.js",
];

// Only the immutable program is inspected. Platform-supplied files, store
// state, installed third-party packages and network services are not inputs.
export function cloudModuleGraph(directory, files, dependencies) {
  const listed = new Set(files.filter(row => row.size !== 0).map(row => row.path));
  const modules = new Set();
  const external = new Set();
  let edges = 0;
  function include(file, parent) {
    if (!listed.has(file) || file.startsWith("../") || posix.isAbsolute(file) ||
        file.includes("\\") || file.includes("\0") || posix.normalize(file) !== file) {
      throw Error(`CLOUD_MODULE_MISSING: ${parent} -> ${file}`);
    }
    // prepare.mjs copies only the deployment roots. Shipping metadata and
    // the preparer itself remain outside the running program.
    if (parent !== "package" && parent !== "prepare.mjs" &&
        !/^(?:app|contracts|scripts)\//.test(file) && !["index.js", "package.json"].includes(file)) {
      throw Error(`CLOUD_MODULE_NOT_DEPLOYED: ${parent} -> ${file}`);
    }
    modules.add(file);
  }
  for (const file of roots) include(file, "package");
  for (const file of modules) {
    if (file.endsWith(".json")) continue;
    const source = ts.createSourceFile(file, readFileSync(join(directory, file), "utf8"),
      ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);
    if (source.parseDiagnostics.length) throw Error("CLOUD_MODULE_SYNTAX: " + file);
    const verifierRoot = file === loader && source.statements.some(statement =>
      ts.isVariableStatement(statement) && statement.declarationList.declarations.some(decl => {
        const value = decl.initializer;
        return ts.isIdentifier(decl.name) && decl.name.text === "verifierDirectory" &&
          value && ts.isNewExpression(value) && value.expression.getText(source) === "URL" &&
          value.arguments?.length === 2 && ts.isStringLiteralLike(value.arguments[0]) &&
          value.arguments[0].text === "./verifier/" && value.arguments[1].getText(source) === "import.meta.url";
      }));
    function follow(arg) {
      if (!arg || !ts.isStringLiteralLike(arg)) throw Error("CLOUD_DYNAMIC_IMPORT_UNVERIFIED: " + file);
      const specifier = arg.text;
      if (isBuiltin(specifier)) return;
      if (specifier.startsWith("./") || specifier.startsWith("../")) {
        include(posix.join(posix.dirname(file), specifier), file);
        edges++;
        return;
      }
      const pkg = specifier.split("/").slice(0, specifier.startsWith("@") ? 2 : 1).join("/");
      if (!pkg || !Object.hasOwn(dependencies, pkg)) throw Error(`CLOUD_DEPENDENCY_MISSING: ${file} -> ${pkg}`);
      external.add(pkg);
    }
    function visit(node) {
      if (ts.isImportDeclaration(node) || (ts.isExportDeclaration(node) && node.moduleSpecifier)) {
        follow(node.moduleSpecifier);
      } else if (ts.isCallExpression(node)) {
        const callee = node.expression;
        const arg = node.arguments[0];
        if (callee.kind === ts.SyntaxKind.ImportKeyword) {
          // The managed verifier loads a fixed set of sibling scripts through
          // load("..."). Check each literal call below, not an inferred glob.
          const knownLoader = verifierRoot && ts.isArrowFunction(node.parent) &&
            ts.isVariableDeclaration(node.parent.parent) && node.parent.parent.name.getText(source) === "load" &&
            arg?.getText(source) === "new URL(name, verifierDirectory).href";
          if (!knownLoader) follow(arg);
        } else if (ts.isIdentifier(callee) && callee.text === "require") {
          follow(arg);
        } else if (file === loader && ts.isIdentifier(callee) && callee.text === "load") {
          if (!arg || !ts.isStringLiteralLike(arg) || !arg.text.endsWith(".mjs") || !verifierFiles.includes(arg.text)) {
            throw Error("CLOUD_VERIFIER_IMPORT_UNVERIFIED");
          }
          include(verifier + arg.text, file);
          edges++;
        }
      }
      ts.forEachChild(node, visit);
    }
    visit(source);
  }
  return { files: [...modules].sort(), local_edges: edges, external_packages: [...external].sort() };
}
