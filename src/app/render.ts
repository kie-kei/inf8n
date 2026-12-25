import { Worker, parentPort, workerData } from "node:worker_threads";
import { readFileSync } from "node:fs";
import { ApiError } from "../shared/validation.ts";
import { marked, type MarkedToken, type Token, type Tokens } from "marked";

export function escape(text: string) {
  return text.replaceAll("&","&amp;").replaceAll("<","&lt;").replaceAll(">","&gt;").replaceAll('"',"&quot;");
}

// Marked is only a lexer. No generated HTML, attributes, or URLs from the
// input pass through verbatim. Private images are inert until a UI fetch.
function render(source: string, privateView: boolean) {
  function group(parts: Token[]): string {
    return parts.map(part => html(part as MarkedToken)).join("");
  }
  function alt(parts: Token[]): string {
    return parts.map(part => {
      const t = part as MarkedToken;
      if ("tokens" in t && t.tokens) return alt(t.tokens);
      return "text" in t && t.type !== "html" ? escape(t.text) : "";
    }).join("");
  }
  function cells(row: Tokens.TableCell[], tag: "th" | "td") {
    return "<tr>" + row.map(cell => "<"+tag+">" + group(cell.tokens) + "</"+tag+">").join("") + "</tr>";
  }
  function html(t: MarkedToken): string {
    switch(t.type) {
      case "space": case "def": return "";
      case "hr": return "<hr>";
      case "br": return "<br>";
      case "heading": return "<h"+t.depth+">"+group(t.tokens)+"</h"+t.depth+">";
      case "paragraph": return "<p>"+group(t.tokens)+"</p>";
      case "strong": case "em": case "del": case "blockquote":
        return "<"+t.type+">"+group(t.tokens)+"</"+t.type+">";
      case "code": return "<pre><code>"+escape(t.text)+"</code></pre>";
      case "codespan": return "<code>"+escape(t.text)+"</code>";
      case "list": return t.ordered ? "<ol>"+group(t.items)+"</ol>" : "<ul>"+group(t.items)+"</ul>";
      case "list_item": return "<li>"+group(t.tokens)+"</li>";
      case "checkbox": return t.checked ? "☑ " : "☐ ";
      case "table": return "<table>"+cells(t.header,"th")+t.rows.map(row => cells(row,"td")).join("")+"</table>";
      case "image":
        return privateView && !/^(?:[a-z][a-z\d+.\-]*:|\/\/)/i.test(t.href)
          ? '<img data-local="'+escape(t.href)+'" alt="'+alt(t.tokens)+'">' : alt(t.tokens);
      case "link": {
        const label = group(t.tokens);
        if (!/^https:\/\//i.test(t.href) || !URL.canParse(t.href)) return label;
        return '<a rel="noopener noreferrer" target="_blank" href="'+escape(t.href)+'">'+label+"</a>";
      }
      case "text": return t.tokens ? group(t.tokens) : escape(t.text);
      case "escape": case "html": return escape(t.text);
      default: return "";
    }
  }
  return group(marked.lexer(source));
}

// Bound concurrent parsing and keep untrusted Markdown off the HTTP loop.
let running = 0;
export async function renderFile(file: string, privateView: boolean) {
  if (running >= 2) throw new ApiError(503,"SERVER_BUSY");
  const worker = new Worker(new URL(import.meta.url), {
    workerData:{file,privateView},resourceLimits:{maxOldGenerationSizeMb:96},
  });
  running++;
  const timer = setTimeout(() => void worker.terminate(), 8000);
  try {
    return await new Promise<string>((resolve,reject) => {
      const fail = () => reject(new ApiError(422,"RENDER_FAILED"));
      worker.once("message",resolve);
      worker.once("error",fail);
      worker.once("exit",fail);
    });
  } finally {
    clearTimeout(timer);
    await worker.terminate();
    running--;
  }
}

if (parentPort && workerData?.file) {
  parentPort.postMessage(render(readFileSync(workerData.file,"utf8"),workerData.privateView));
}
