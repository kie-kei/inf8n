import type { ServerResponse } from "node:http";
import { escape, renderFile } from "./render.ts";

export async function showPage(res: ServerResponse, file: string, title: string) {
  const html = await renderFile(file,false);
  res.writeHead(200,{
    "Content-Type":"text/html; charset=utf-8",
    "Content-Security-Policy":"default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
    "Referrer-Policy":"no-referrer",
    "X-Content-Type-Options":"nosniff",
    "X-Robots-Tag":"noindex, nofollow, noarchive",
  });
  res.end(`<!doctype html><html><head><meta charset="UTF-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>${escape(title)}</title>
<style>${readerStyles}
body{margin:0 auto;padding:clamp(24px,6vw,80px) 6%;max-width:740px}
header{border-bottom:1px solid #dfe4df;margin-bottom:36px;padding-bottom:16px;
color:#47685f;font:500 15px system-ui,sans-serif;overflow-wrap:anywhere}
</style></head>
<body><header>${escape(title)}</header><article class="reader">${html}</article></body></html>`);
}

export const readerStyles = `
.reader{font:17px/1.75 system-ui,sans-serif;color:#293635;overflow-wrap:anywhere}
.reader h1,.reader h2,.reader h3{font-family:Georgia,serif;letter-spacing:-.02em;line-height:1.25;color:#142d2b}
.reader h1{font-size:2.2em;margin:0 0 .8em}.reader h2{margin-top:1.7em;font-size:1.55em}
.reader img{display:block;max-width:100%;margin:1em auto;border-radius:6px}
.reader a{color:#00695c;text-underline-offset:3px}
.reader blockquote{margin:1em 0;border-left:3px solid #82ab9d;padding-left:1em;color:#516865}
.reader table{display:block;overflow:auto;border-collapse:collapse}
.reader td,.reader th{padding:6px 12px;border:1px solid #dfe4df}
.reader code{font-size:.92em;background:#f3f5f3;border-radius:4px;padding:.13em .28em}
.reader pre:has(code){padding:1em;background:#f3f5f3;border-radius:8px}
.reader pre{white-space:pre-wrap;overflow:auto;font:15px/1.65 ui-monospace,monospace}
`;
