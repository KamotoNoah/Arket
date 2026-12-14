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

function sectionIDs(blocks: Token[]) {
  return blocks.filter(block => block.type === "heading" && block.depth === 2)
    .map(block => plainText(block).toLowerCase().replace(/[’']/g, "").replace(/[^a-z0-9]+/g, "-").replace(/-$/, ""));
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
        if (token.type === "link") {
          const [path, section] = token.href.split("#");
          const destination = resolve(dirname(file), path);
          const route = guideID(destination);
          if (section && !sectionIDs(marked.lexer(readFileSync(destination, "utf8"))).includes(section))
            throw new Error(`Unknown section in ${file}: ${token.href}`);
          token.href = "#help/" + route + (section ? "#" + section : "");
        }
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
        sections: body.filter(block => block.type === "heading" && block.depth === 2).map(plainText),
        sectionIDs: sectionIDs(body),
        html: renderBody(body),
      };
      return `export default ${JSON.stringify(guide)}`;
    },
  };
}

function renderBody(body: Token[]) {
  let section = 0;
  return marked.parser(body)
    .replace(/<h3>Inspect: ([^<]+)<\/h3>([\s\S]*?)(?=<h[1-3]>|$)/g,
      (_, label: string, content: string) =>
        `<details class="guide-inspection"><summary>${label}</summary>${content}</details>\n`)
    .replace(/<h2>/g, () => `<h2 id="guide-section-${++section}" tabindex="-1">`)
    .replace(
      /<p><img src="(\/assets\/help\/[^"]+)" alt="([^"]*)"(?: title="([^"]*)")?\s*\/?><\/p>/g,
      (_, src: string, alt: string, caption?: string) => {
        const description = caption ? `<figcaption>${caption}</figcaption>` : "";
        return `<figure class="guide-figure"><img src="${src}" alt="${alt}" loading="lazy" decoding="async">${description}</figure>`;
      },
    );
}
