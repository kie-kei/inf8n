import { randomBytes } from "node:crypto";
import type { ServerResponse } from "node:http";
import { readerStyles } from "./reader.ts";

// Sent as one document. Node strips the browser function's types before
// toString(); nothing from a workspace is interpolated into this script.
export function showUI(res: ServerResponse) {
  const nonce = randomBytes(18).toString("base64");
  res.writeHead(200, {
    "Content-Type":"text/html; charset=utf-8",
    "Content-Security-Policy": "default-src 'none'; script-src 'nonce-" + nonce +
      "'; style-src 'unsafe-inline'; connect-src 'self'; img-src blob:; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
    "Referrer-Policy":"no-referrer",
    "X-Content-Type-Options":"nosniff",
  });
  res.end(`<!doctype html><html lang="ru"><head>
<meta charset="UTF-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>inf8n · Библиотека</title>
<style>${readerStyles}
*{box-sizing:border-box}
:root{--ink:#1f3130;--muted:#697776;--green:#00695c;--rule:#dfe4df;--paper:#f6f7f3}
body{margin:0;color:var(--ink);font:15px/1.5 system-ui,sans-serif}
[hidden]{display:none!important}
button,input,textarea,select{font:inherit;color:inherit}
button,select{cursor:pointer}
button{border:none;background:none;border-radius:7px;padding:8px 12px}
button:hover,summary:hover{background:#e8ede8}
button:disabled{opacity:.55;cursor:wait}
input,select,textarea{border:1px solid #cad3cd;border-radius:8px;padding:10px 12px;background:white;min-width:0}
:focus-visible{outline:3px solid #37a995;outline-offset:2px}
.primary{background:var(--green);color:white;font-weight:600}
.primary:hover{background:#035447}
.brand{font-size:26px;font-weight:720;letter-spacing:-1.6px;display:inline-flex;align-items:center;gap:8px}
.brand svg{height:28px;width:42px}
#gate{min-height:100dvh;display:grid;place-items:center;padding:24px;
background:radial-gradient(circle,#dce2dc 1px, transparent 1px) 0 0/19px 19px,var(--paper)}
#login{width:min(100%,386px);background:white;border:1px solid var(--rule);border-radius:18px;padding:36px;
box-shadow:0 16px 52px #2036260b,0 2px 6px #20362608}
#login h1{font:500 32px/1.2 Georgia,serif;letter-spacing:-1px;margin:36px 0 22px}
#login label{font-size:14px;font-weight:550}
#login input,#login button{width:100%;margin-top:8px;padding:12px 14px}
#login button{margin-top:16px}
small,.muted{color:var(--muted)}
#login small{display:block;margin-top:18px}
#alert{position:fixed;z-index:3;bottom:22px;left:50%;transform:translateX(-50%);width:max-content;max-width:90%;
padding:12px 18px;background:#822f26;color:white;border-radius:8px;box-shadow:0 4px 18px #2112}
#app{height:100dvh;display:grid;grid-template-columns:clamp(270px,24vw,360px) minmax(0,1fr);grid-template-rows:auto minmax(0,1fr)}
header{grid-column:1/-1;border-bottom:1px solid var(--rule);display:flex;align-items:center;gap:20px;padding:13px 22px}
header select{font-weight:550;border:none;background:var(--paper);max-width:44vw;padding:7px 10px}
#history{margin-left:auto}
#history[hidden]+#identity{margin-left:auto}
#identity{color:var(--muted);font-size:13px}
#logout{font-size:14px;color:var(--green)}
aside{background:var(--paper);border-right:1px solid var(--rule);overflow:auto;padding:20px 14px}
aside h2{color:var(--muted);font-weight:600;font-size:12px;letter-spacing:.09em;text-transform:uppercase;margin:0 10px 14px}
#search{display:flex;gap:6px;margin:0 0 20px}
#search input{width:100%;font-size:14px}
#search button,#edit{background:white;border:1px solid #cad3cd;color:var(--green)}
#list{font-size:14px}
#list small{display:block;color:var(--muted);font-size:13px;margin-top:3px;white-space:pre-line}
#article textarea{display:block;width:100%;height:50dvh;resize:vertical;font:15px/1.6 ui-monospace,monospace;margin-bottom:16px}
#article button{font-size:15px;margin-right:8px}
#article .row{display:block;width:100%;padding:14px 0;border-bottom:1px solid var(--rule);text-align:left}
#article .row small{display:block}
#article .danger{border:1px solid #dcbab5;color:#992f21;margin-top:12px}
#article .danger:hover{background:#fff3ef}
#article .change{display:flex;gap:14px;padding:8px 0;border-bottom:1px solid var(--rule);align-items:baseline}
#article .change small{min-width:85px}
@media(max-width:480px){header .brand svg{display:none}header select{max-width:29vw}header button{padding:7px}}
#list button,summary{text-align:left;overflow-wrap:anywhere;width:100%;padding:8px 10px}
#list button[aria-current=true]{background:#dcece6;color:#005647;font-weight:600}
details{margin:2px 0}
details>div{border-left:1px solid #d5dcd5;margin-left:15px;padding-left:9px}
summary{cursor:pointer;font-weight:500;border-radius:7px}
summary::marker{color:#879b95}
.file:before{content:'';display:inline-block;width:10px;height:13px;border:1.4px solid currentColor;
border-radius:2px;margin:0 10px -2px 2px;opacity:.65}
main{overflow:auto}
#bar{position:sticky;top:0;background:#fffffff5;border-bottom:1px solid var(--rule);
display:flex;align-items:center;gap:16px;padding:12px clamp(18px,4vw,48px);font-size:14px;min-height:58px}
#path{flex:1;overflow-wrap:anywhere}
article{max-width:820px;margin:auto;padding:clamp(20px,5vw,62px)}
#page{width:100%;border:1px solid var(--rule);margin-top:16px;background:white}
.empty{text-align:center;padding:14vh 0;color:var(--muted)}
.empty strong{display:block;font:normal 28px Georgia,serif;color:var(--ink);margin-bottom:8px}
@media(max-width:720px){
 #app{grid-template-columns:minmax(0,1fr);grid-template-rows:auto minmax(120px,32dvh) minmax(0,1fr)}
 header{gap:10px;padding:10px 12px}.brand{font-size:22px}.brand svg{width:32px}
 aside{padding:10px 12px;border-right:none;border-bottom:1px solid var(--rule)}
 #identity{display:none}#logout{margin-left:auto}#bar{flex-wrap:wrap;gap:6px}.empty{padding:5vh 0}
}
</style></head>
<body>
<section id="gate">
<form id="login">
<span class="brand">${mark}inf8n</span>
<h1>Вход в библиотеку</h1>
<label for="token">Токен доступа</label>
<input id="token" type="password" placeholder="inf8n_…" autocomplete="off" required spellcheck="false">
<button class="primary">Войти</button>
<small>Токен остаётся в памяти этой вкладки до выхода или перезагрузки.</small>
</form>
</section>
<div id="app" hidden>
<header><span class="brand">${mark}inf8n</span>
<select id="workspace" aria-label="Пространство"></select>
<button id="history" hidden>История</button><span id="identity"></span><button id="logout">Выйти</button></header>
<aside>
<form id="search"><input type="search" aria-label="Поиск" placeholder="Поиск по тексту…"><button>Найти</button></form>
<h2 id="label">Файлы</h2>
<nav aria-label="Файлы" id="list"></nav>
<button id="page" hidden>Показать ещё</button>
</aside>
<main><div id="bar"><span id="path"></span><small id="version"></small><button id="edit" hidden>Изменить</button></div>
<article id="article" class="reader"></article></main>
</div>
<div role="alert" id="alert" hidden></div>
<script nonce="${nonce}" type="module">(${browser.toString()})();</script></body></html>`);
}

const mark = '<svg aria-hidden="true" viewBox="0 0 44 28" fill="none" stroke="#00695c" stroke-width="4" stroke-linecap="round"><path d="M27 8C36-2 47 15 37 22S19 11 13 7C3 1-3 21 9 23C17 24 24 11 27 8Z"/><path d="M19 11l6 7" stroke="#fff" stroke-width="7"/><path d="M18 10l8 9"/></svg>';

function browser() {
  const byId = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;
  const gate = byId("gate"), app = byId("app"), alert = byId("alert");
  const password = byId<HTMLInputElement>("token"), spaces = byId<HTMLSelectElement>("workspace");
  const list = byId("list"), more = byId<HTMLButtonElement>("page"), article = byId("article");
  let token = "", workspace = "", role = "";
  const edit = byId<HTMLButtonElement>("edit"), search = document.querySelector<HTMLInputElement>("#search input")!;
  let query = "";
  let queue = Promise.resolve();

  function perform(fn: () => Promise<void>) {
    queue = queue.then(async () => {
      alert.hidden = true;
      app.setAttribute("aria-busy","true");
      try { await fn(); }
      catch (error) {
        alert.textContent = error instanceof Error ? error.message : "Ошибка запроса";
        alert.hidden = false;
      } finally { app.removeAttribute("aria-busy"); }
    });
  }

  async function request(route: string, params: Record<string,string> = {}, init: RequestInit = {}) {
    const headers = new Headers(init.headers);
    headers.set("Authorization","Bearer " + token);
    const response = await fetch("/api/" + route + "?" + new URLSearchParams(params), {
      ...init, headers, redirect:"error",
    });
    if (!response.ok) {
      if (response.status === 401) {
        if (!app.hidden) location.reload();
        throw new Error("Проверьте токен доступа");
      }
      const code = (await response.json()).error;
      if (code === "OCC_CONFLICT") throw new Error("Конфликт версий. Скопируйте свои правки и заново откройте документ.");
      if (code === "NO_CHANGES") throw new Error("Изменений нет");
      throw new Error(code);
    }
    return response;
  }

  function button(label: string, action: () => Promise<void>) {
    const el = document.createElement("button");
    el.textContent = label;
    el.onclick = () => perform(action);
    return el;
  }

  const images = new Set<string>();
  async function image(img: HTMLImageElement, response: Response) {
    // Serve only recognized raster formats via private, revocable blob URLs.
    const blob = await response.blob();
    const bytes = new Uint8Array(await blob.slice(0,12).arrayBuffer());
    const magic = String.fromCharCode(...bytes);
    const mime = magic.startsWith("\x89PNG\r\n\x1a\n") ? "image/png" :
      magic.startsWith("\xff\xd8\xff") ? "image/jpeg" :
      /^GIF8[79]a/.test(magic) ? "image/gif" :
      magic.startsWith("RIFF") && magic.endsWith("WEBP") ? "image/webp" : null;
    if (!mime) return img.replaceWith(img.alt);
    const url = URL.createObjectURL(blob.slice(0,blob.size,mime));
    images.add(url);
    img.src = url;
  }

  async function loadImages(path: string) {
    const base = new URL(path.split("/").map(encodeURIComponent).join("/"),"https://workspace.invalid/");
    for (const img of article.querySelectorAll<HTMLImageElement>("img[data-local]")) {
      try {
        const local = new URL(img.dataset.local!,base);
        if (local.origin !== base.origin || local.protocol !== "https:") throw new Error();
        const path = decodeURIComponent(local.pathname.slice(1));
        await image(img,await request("files",{workspace,path}));
      } catch { img.replaceWith(img.alt); }
    }
  }

  function editing(on: boolean) {
    list.inert = on;
    spaces.disabled = on;
    byId<HTMLButtonElement>("history").disabled = on;
    window.onbeforeunload = on ? event => event.preventDefault() : null;
  }

  async function editor(path: string, rev: string, type: string) {
    const source = await request("files",{workspace,path,rev});
    const area = document.createElement("textarea");
    area.setAttribute("aria-label","Текст документа");
    area.value = await source.text();
    const save = button("Сохранить",async () => {
      if (!area.isConnected) return;
      await request("files",{workspace,path,ifVersion:rev},{
        method:"PUT",body:area.value,headers:{"Content-Type":type === "markdown" ? "text/markdown" : "text/plain"},
      });
      editing(false);
      await open(path);
      await browse();
    });
    save.className = "primary";
    article.replaceChildren(area,save,button("Отмена",()=>open(path)));
    edit.hidden = true;
    editing(true);
    area.focus();
  }

  function clearDocument() {
    editing(false);
    edit.hidden = true;
    images.forEach(url=>URL.revokeObjectURL(url));
    images.clear();
    article.replaceChildren();
    byId("path").textContent = workspace || "Нет доступных пространств";
    byId("version").textContent = "";
    article.parentElement!.scrollTop = 0;
  }

  async function open(path: string) {
    const response = await request("files",{workspace,path});
    clearDocument();
    byId("path").textContent = path;
    const rev = response.headers.get("x-file-version")!;
    byId("version").textContent = "v" + rev;
    const type = response.headers.get("x-file-type");
    if (type === "binary") {
      const img = document.createElement("img");
      img.alt = path;
      article.append(img);
      await image(img,response);
    } else if (type === "markdown") {
      await response.body?.cancel();
      article.innerHTML = (await (await request("preview",{workspace,path,rev})).json()).html;
      await loadImages(path);
    } else {
      const text = document.createElement("pre");
      text.textContent = await response.text();
      article.append(text);
    }
    if (role === "admin" && type && type !== "binary") {
      edit.hidden = false;
      edit.onclick = () => perform(() => editor(path,rev,type));
    }
    for (const el of list.querySelectorAll("button")) el.setAttribute("aria-current",String(el.dataset.path === path));
  }

  const folders = new Map<string,HTMLElement>();
  function addFile(path: string) {
    const parts = path.split("/");
    const name = parts.pop()!;
    let parent = list, prefix = "";
    for (const part of parts) {
      prefix += part + "/";
      let folder = folders.get(prefix);
      if (!folder) {
        const details = document.createElement("details"), summary = document.createElement("summary");
        summary.textContent = part;
        details.open = true;
        folder = document.createElement("div");
        details.append(summary,folder);
        parent.append(details);
        folders.set(prefix,folder);
      }
      parent = folder;
    }
    const el = button(name, () => open(path));
    el.className = "file";
    el.dataset.path = path;
    parent.append(el);
  }

  async function browse(offset = 0) {
    if (!offset) {
      list.replaceChildren();
      folders.clear();
      more.hidden = true;
    }
    if (!workspace) return;
    byId("label").textContent = query ? "Результаты" : "Файлы";
    const params = {workspace,offset:String(offset)};
    const page = query
      ? await (await request("search",{...params,q:query})).json()
      : await (await request("tree",params)).json();
    if (query) {
      for (const {path,snippet} of page.results) {
        const el = button(path,()=>open(path));
        el.dataset.path = path;
        const text = document.createElement("small");
        text.textContent = snippet;
        el.append(text);
        list.append(el);
      }
    } else {
      for (const file of page.files) addFile(file.path);
    }
    if (!list.childElementCount) list.textContent = query ? "Ничего не найдено" : "Пока нет файлов";
    more.hidden = !page.truncated;
    more.onclick = () => perform(() => browse(page.nextOffset));
  }

  async function switchSpace() {
    workspace = spaces.value;
    clearDocument();
    article.innerHTML = '<div class="empty"><strong>Библиотека</strong>Выберите документ в списке файлов.</div>';
    await browse();
  }

  function heading(title: string, note: string) {
    clearDocument();
    byId("path").textContent = title;
    const h = document.createElement("h1"), p = document.createElement("p");
    h.textContent = title;
    p.textContent = note;
    p.className = "muted";
    article.append(h,p);
  }

  async function restore(rev: number, head: number, ws?: string) {
    const scope = ws ? "пространство «" + ws + "»" : "ВСЕ пространства";
    if (!confirm("Восстановить " + scope + " на момент r" + rev + "? Будет создана новая ревизия.")) return;
    const result = await (await request("rollback",{},{
      method:"POST",headers:{"Content-Type":"application/json"},
      body:JSON.stringify({targetRev:rev,expectedHead:head,workspace:ws}),
    })).json();
    heading("Откат выполнен","Снимок r" + rev + " восстановлен. Новая ревизия: r" + result.rev);
    await browse();
  }

  async function details(rev: number, head: number, offset = 0) {
    const data = await (await request("revisions/"+rev,{offset:String(offset)})).json();
    if (!offset) {
      heading("Ревизия " + rev,data.createdAt + " · " + data.authorRole + " #" + data.tokenId);
      const message = document.createElement("p");
      message.textContent = data.message;
      article.append(message);
    }
    for (const change of data.changes) {
      const row = document.createElement("div"), kind = document.createElement("small"), name = document.createElement("span");
      row.className = "change";
      kind.textContent = change.kind;
      name.textContent = change.workspace + "/" + change.path;
      row.append(kind,name);
      article.append(row);
    }
    if (data.truncated) {
      const next = button("Ещё изменения",async () => {
        await details(rev,head,data.nextOffset);
        next.remove();
      });
      article.append(next);
    } else if (head !== rev) {
      const local = button("Откатить "+workspace, () => restore(rev,head,workspace));
      const all = button("Откатить всё", () => restore(rev,head));
      local.className = all.className = "danger";
      article.append(local,all);
    }
  }

  async function revisions(offset = 0, expected?: number) {
    const data = await (await request("history",{offset:String(offset)})).json();
    if (expected !== undefined && expected !== data.headRev) throw new Error("История изменилась. Откройте её заново.");
    if (!offset) heading("История изменений","Все пространства · HEAD " + data.headRev);
    for (const item of data.revisions) {
      const row = button("r" + item.rev + "  ·  " + item.message,()=>details(item.rev,data.headRev));
      row.className = "row";
      const note = document.createElement("small");
      note.textContent = item.createdAt + " · " + item.authorRole + " #" + item.tokenId;
      row.append(note);
      article.append(row);
    }
    if (data.truncated) {
      const next = button("Ещё ревизии",async () => {
        await revisions(data.nextOffset,data.headRev);
        next.remove();
      });
      article.append(next);
    }
  }

  byId("history").onclick = () => perform(() => revisions());
  byId("login").onsubmit = event => {
    event.preventDefault();
    perform(async () => {
      token = password.value.trim();
      role = (await (await request("me")).json()).role;
      spaces.replaceChildren();
      let offset = 0;
      do {
        const page = await (await request("workspaces",{offset:String(offset)})).json();
        for (const ws of page.workspaces) spaces.add(new Option(ws.name,ws.name));
        offset = page.nextOffset;
      } while (offset !== null);
      password.value = "";
      byId("identity").textContent = role;
      byId("history").hidden = role !== "admin";
      gate.hidden = true;
      app.hidden = false;
      await switchSpace();
    });
  };
  function lookup() {
    perform(async () => {
      query = search.value.trim();
      await browse();
    });
  }
  byId("search").onsubmit = event => { event.preventDefault(); lookup(); };
  search.oninput = () => { if (!search.value) lookup(); };
  spaces.onchange = () => perform(switchSpace);
  byId("logout").onclick = () => location.reload();
}
