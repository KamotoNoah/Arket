import { readFileSync, existsSync } from "node:fs";
import { dirname, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { marked, type Token } from "marked";
import type { Plugin } from "vite";
import type { Guide } from "./src/help/library.ts";

const guides = fileURLToPath(new URL("./src/help/guides/", import.meta.url));
const assets = fileURLToPath(new URL("./public/", import.meta.url));

function guideID(file: string) {
  const path = relative(guides, file).replaceAll("\\", "/");
  if (!/^[a-z0-9-]+\/[a-z0-9-]+\.md$/.test(path) || !existsSync(file))
    throw new Error(`Unknown help guide: ${path}`);
  return path.slice(0, -3);
}

function plainText(block: Token) {
  const words: string[] = [];
  marked.walkTokens([block], token => {
    if ((token.type === "text" && !token.tokens?.length) || token.type === "codespan" || token.type === "escape")
      words.push(token.text);
  });
  return words.join("").replace(/\s+/g, " ").trim();
}

// Only repository-authored Markdown enters this build step. The reader gets
// static HTML and searchable text, without a browser Markdown parser.
export function helpMarkdown(): Plugin {
  return {
    name: "arket-help-markdown",
    enforce: "pre",
    load(id) {
      if (!id.endsWith(".md?guide")) return;
      const file = id.slice(0, -"?guide".length);
      const [title, intro, ...body] = marked.lexer(readFileSync(file, "utf8")).filter(token => token.type !== "space");
      if (title?.type !== "heading" || title.depth !== 1 || intro?.type !== "paragraph")
        throw new Error(`${file} needs a title followed by a one-paragraph introduction.`);
      marked.walkTokens(body, token => {
        if (token.type === "link")
          token.href = "#help/" + guideID(resolve(dirname(file), token.href));
        if (token.type === "image") {
          const image = resolve(dirname(file), token.href);
          const path = relative(assets, image).replaceAll("\\", "/");
          if (!path.startsWith("assets/help/") || !existsSync(image))
            throw new Error(`Unknown help illustration in ${file}: ${token.href}`);
          token.href = "/" + path;
        }
        if (token.type === "html") throw new Error(`Use Markdown for help content in ${file}.`);
      });
      const guide: Guide = {
        id: guideID(file),
        title: plainText(title),
        intro: plainText(intro),
        passages: body.flatMap(block => block.type === "list" ? block.items.map(plainText) : [plainText(block)]).filter(Boolean),
        html: marked.parser(body).replace(
          /(?:<p>)?<img src="(\/assets\/help\/[^"]+)" alt="([^"]*)"[^>]*>(?:<\/p>)?/g,
          (markup: string, path: string, label: string) => {
            const image = markup.replace(/^<p>|<\/p>$/g, "");
            const summary = path.startsWith("/assets/help/screens/") ? "View screen" : "View illustration";
            return `<details class="guide-screen"><summary>${summary} · ${label}</summary><template>${image}</template></details>`;
          },
        ),
      };
      return `export default ${JSON.stringify(guide)}`;
    },
  };
}
