import ts from "typescript";
import { readFileSync, readdirSync } from "node:fs";
import { resolve, dirname, relative } from "node:path";
import { fileURLToPath } from "node:url";

const repo = dirname(dirname(fileURLToPath(import.meta.url)));
const config = ts.readConfigFile(resolve(repo, "web/tsconfig.json"), ts.sys.readFile);
if (config.error)
  throw new Error(ts.flattenDiagnosticMessageText(config.error.messageText, "\n"));
const { options: compilerOptions, errors } = ts.parseJsonConfigFileContent(
  config.config,
  ts.sys,
  resolve(repo, "web"),
);
if (errors.length)
  throw new Error(
    errors.map((error) => ts.flattenDiagnosticMessageText(error.messageText, "\n")).join("\n"),
  );

// Concrete ownership rules, using the parser already installed for types.
// Types do not load a runtime owner. Imports of fixtures are forbidden even as types.
export function checkBoundaries(sources, options = compilerOptions) {
  const files = new Map(sources.map((source) => [resolve(repo, source.path), source.text]));
  const directories = new Set();
  for (const file of files.keys())
    for (let dir = dirname(file); !directories.has(dir); dir = dirname(dir))
      directories.add(dir);

  const host = {
    fileExists: (path) => files.has(path),
    readFile: (path) => files.get(path),
    directoryExists: (path) => directories.has(path),
    getCurrentDirectory: () => repo,
  };
  const cache = ts.createModuleResolutionCache(repo, (path) => path, options);
  const edges = new Map();
  const failures = [];
  const fixture = (path) =>
    /(?:^|\/)(?:test|dev)\//.test(path) || /\.(?:test|spec)\.[cm]?[jt]sx?$/.test(path);

  for (const { path, text } of sources) {
    const imports = [];
    const tree = ts.createSourceFile(
      path,
      text,
      ts.ScriptTarget.Latest,
      true,
      path.endsWith("x") ? ts.ScriptKind.TSX : ts.ScriptKind.TS,
    );
    const add = (node, specifier, typeOnly = false) => {
      if (ts.isStringLiteralLike(specifier)) {
        const module = ts.resolveModuleName(
          specifier.text,
          resolve(repo, path),
          options,
          host,
          cache,
        ).resolvedModule;
        imports.push({
          to: module ? relative(repo, module.resolvedFileName) : specifier.text,
          typeOnly,
          line: ts.getLineAndCharacterOfPosition(tree, node.getStart(tree)).line + 1,
        });
      }
    };
    const visit = (node) => {
      if (ts.isImportDeclaration(node)) {
        const clause = node.importClause;
        const bindings = clause?.namedBindings;
        const typeOnly =
          !!clause &&
          (clause.isTypeOnly ||
            (!clause.name &&
              bindings &&
              ts.isNamedImports(bindings) &&
              bindings.elements.length > 0 &&
              bindings.elements.every((element) => element.isTypeOnly)));
        add(node, node.moduleSpecifier, !!typeOnly);
      } else if (ts.isExportDeclaration(node) && node.moduleSpecifier) {
        add(
          node,
          node.moduleSpecifier,
          node.isTypeOnly ||
            (!!node.exportClause &&
              ts.isNamedExports(node.exportClause) &&
              node.exportClause.elements.length > 0 &&
              node.exportClause.elements.every((element) => element.isTypeOnly)),
        );
      } else if (ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument)) {
        add(node, node.argument.literal, true);
      } else if (
        ts.isCallExpression(node) &&
        (node.expression.kind === ts.SyntaxKind.ImportKeyword ||
          (ts.isIdentifier(node.expression) && node.expression.text === "require")) &&
        node.arguments[0]
      ) {
        add(node, node.arguments[0]);
      }
      ts.forEachChild(node, visit);
    };
    visit(tree);
    edges.set(path, imports);
    if (!fixture(path))
      for (const edge of imports)
        if (fixture(edge.to))
          failures.push(`${path}:${edge.line} production imports fixture ${edge.to}`);
  }

  const walk = (start, invalid, label) => {
    const visited = new Set();
    const visit = (path, chain) => {
      if (visited.has(path)) return;
      visited.add(path);
      for (const edge of edges.get(path) ?? []) {
        if (edge.typeOnly) continue;
        const route = [...chain, edge.to];
        if (invalid(edge.to)) failures.push(`${label}: ${route.join(" → ")}`);
        else visit(edge.to, route);
      }
    };
    visit(start, [start]);
  };

  const isUiOrReact = (path) =>
    path.startsWith("web/src/ui/") || path.endsWith(".tsx") || /^react(?:$|\/|-)/.test(path);
  const liveOwners = new Set([
    "web/src/wallet/contract-signing.ts",
    "web/src/wallet/trade.ts",
    "web/src/wallet/client.ts",
    "web/src/wallet/worker.ts",
    "web/src/trade/client.ts",
    "web/src/trade/storage.ts",
    "web/src/wallet/recovery-store.ts",
    "web/src/wallet/storage.ts",
    "web/src/wallet/vault.ts",
    "web/src/service.ts",
  ]);

  for (const entry of [
    "web/src/trade/view.ts",
    "web/src/trade/room-view.ts",
    "web/src/trade/trade-guidance.ts",
    "web/src/trade/listings.ts",
    "web/src/trade/lifecycle.ts",
    "web/src/trade/market-reads.ts",
    "web/src/trade/persona-grants.ts",
    "web/src/trade/owned-trades.ts",
    "web/src/trade/follow-up.ts",
    "web/src/trade/trade-chat.ts",
    "web/src/trade/attention.ts",
    "web/src/trade/funding-request.ts",
    "web/src/trade/update-view.ts",
    "web/src/trade/terms.ts",
    "web/src/trade/catalog.ts",
    "web/src/trade/offer-draft.ts",
    "web/src/trade/offer-actions.ts",
    "web/src/trade/rates.ts",
    "web/src/trade/signatures.ts",
    "web/src/trade/standing.ts",
  ]) {
    walk(
      entry,
      (path) =>
        path === "@arkade-os/sdk" ||
        path.startsWith("web/src/wallet/") ||
        path === "web/src/service.ts" ||
        liveOwners.has(path) ||
        isUiOrReact(path),
      "Pure trade presentation imports a runtime owner",
    );
  }
  walk(
    "web/src/trade/model.ts",
    (path) => liveOwners.has(path) || isUiOrReact(path),
    "Pure trade model imports a live or UI owner",
  );
  walk("web/src/wallet/worker.ts", isUiOrReact, "Wallet worker imports UI");
  walk(
    "web/src/dev/trade-lab.tsx",
    (path) => liveOwners.has(path),
    "Visual lab imports a live owner",
  );
  return failures;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const sources = [];
  const scan = (dir) => {
    for (const entry of readdirSync(resolve(repo, dir), { withFileTypes: true })) {
      const path = dir + "/" + entry.name;
      if (entry.isDirectory()) scan(path);
      else if (/\.[cm]?[jt]sx?$/.test(path))
        sources.push({ path, text: readFileSync(resolve(repo, path), "utf8") });
    }
  };
  scan("web/src");
  scan("web/test");
  const failures = checkBoundaries(sources);
  if (failures.length) {
    console.error(failures.join("\n"));
    process.exitCode = 1;
  } else {
    console.log(
      "Import boundaries passed: production/fixtures, pure trade presentation/model, worker/UI, lab/live owners.",
    );
  }
}
