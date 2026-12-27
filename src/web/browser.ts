import { preferences } from "./preferences.ts";
import { includes, transfer, contentType, category, movedPath, type Category } from "./transfer.ts";
import { treeMenu } from "./tree-menu.ts";
import { download, viewer } from "./viewer.ts";
import { editor } from "./editor.ts";

function browser() {
  const byId = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;
  const gate = byId("gate"), app = byId("app"), alert = byId("alert");
  const password = byId<HTMLInputElement>("token"), spaces = byId<HTMLSelectElement>("workspace");
  const list = byId("list"), more = byId<HTMLButtonElement>("page"), article = byId("article");
  let token = "", workspace = "", role = "";
  const saveButton = byId<HTMLButtonElement>("save"), search = document.querySelector<HTMLInputElement>("#search input")!;
  let query = "";
  let queue = Promise.resolve();
  let view = 0;

  function perform(fn: () => Promise<void>, scope: "view" | "global" | "focus" = "view") {
    const current = view;
    queue = queue.then(async () => {
      if (scope !== "global" && current !== view) return;
      if (scope !== "focus") alert.hidden = true;
      app.setAttribute("aria-busy","true");
      try { await fn(); }
      catch (error) {
        const message = error instanceof Error ? error.message : "Ошибка запроса";
        if (!alert.hidden) alert.textContent += " · " + message;
        else alert.textContent = message;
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
        if (!app.hidden && !opened?.source?.dirty && !opened?.saving) location.reload();
        throw new Error("Проверьте токен доступа");
      }
      const code = (await response.json()).error;
      if (code === "OCC_CONFLICT") throw new Error("Конфликт версий. Скопируйте свои правки и заново откройте документ.");
      if (code === "WORKSPACE_NOT_EMPTY") throw new Error("Можно удалить только пустое пространство.");
      if (code === "NO_CHANGES") throw new Error("Изменений нет");
      throw new Error(code);
    }
    return response;
  }

  async function json(route: string, params?: Record<string,string>, init?: RequestInit) {
    return (await request(route,params,init)).json();
  }

  function button(label: string, action: () => Promise<void>) {
    const el = document.createElement("button");
    el.textContent = label;
    el.onclick = () => perform(action);
    return el;
  }

  interface DocumentView {
    path:string;
    version:string;
    type:Category;
    source?:ReturnType<typeof editor>;
    release?:()=>void;
    deleted?:boolean;
    saving?:boolean;
  }
  let opened: DocumentView | undefined;
  const wrap = preferences(on=>opened?.source?.wrap(on));

  function changed() {
    const dirty = Boolean(opened?.source?.dirty);
    // Undo may match the old base while a different snapshot is in flight.
    const protect = dirty || Boolean(opened?.saving);
    byId("dirty").hidden = !protect;
    saveButton.disabled = !dirty || Boolean(opened?.saving);
    window.onbeforeunload = protect ? event => event.preventDefault() : null;
    if (opened?.deleted && !dirty) {
      saveButton.hidden = true;
      // Do not dispatch a new transaction inside CodeMirror's update listener.
      queueMicrotask(()=>{ if (opened?.deleted && !opened.source?.dirty) opened.source?.lock(); });
    }
  }

  function versionLabel(version: string, author: string) {
    return "v" + version + " · " + author;
  }

  async function save() {
    const doc = opened;
    if (!doc?.source?.dirty || role !== "admin") return;
    const text = doc.source.snapshot();
    doc.saving = true;
    changed();
    try {
      const result = await json("files",{workspace,path:doc.path,ifVersion:doc.version},{
        method:"PUT",body:text.toString(),headers:{"Content-Type":contentType[doc.type]},
      });
      doc.version = String(result.version);
      byId("version").textContent = versionLabel(doc.version,result.author);
      doc.source.confirm(text);
    } finally {
      doc.saving = false;
      changed();
    }
    await browse();
  }
  saveButton.onclick = () => perform(save);

  const leave = byId<HTMLDialogElement>("leave");
  for (const option of leave.querySelectorAll("button")) option.onclick = () => leave.close(option.value);

  async function navigate(action: () => Promise<void>) {
    if (opened?.source?.dirty) {
      leave.returnValue = "cancel";
      leave.showModal();
      await new Promise(resolve=>leave.addEventListener("close",resolve,{once:true}));
      if (leave.returnValue === "save") {
        await save();
        if (opened?.source?.dirty) return;
      } else if (leave.returnValue !== "discard") return;
    }
    // No new input between consent and replacement, even on a slow GET.
    article.inert = true;
    try { await action(); }
    finally { article.inert = false; }
  }

  function clearDocument(section: "files" | "history" = "files") {
    for (const id of ["files", "history"]) {
      if (id === section) byId(id).setAttribute("aria-current","page");
      else byId(id).removeAttribute("aria-current");
    }
    list.querySelector('[aria-current="true"]')?.setAttribute("aria-current","false");
    view++;
    opened?.source?.destroy();
    opened?.release?.();
    opened = undefined;
    article.className = "";
    byId("warning").hidden = true;
    saveButton.hidden = true;
    byId("tools").hidden = true;
    changed();
    article.replaceChildren();
    byId("path").textContent = workspace || "Нет доступных пространств";
    byId("version").textContent = "";
    article.parentElement!.scrollTop = 0;
  }

  function warn(message: string) {
    const warning = byId("warning");
    warning.textContent = message;
    warning.hidden = false;
  }

  window.addEventListener("focus",()=>{ if (opened?.source) perform(refresh,"focus"); });

  async function optionalFile(path:string) {
    try { return await request("files",{workspace,path}); }
    catch (error) {
      if (!(error instanceof Error && error.message === "NOT_FOUND")) throw error;
      return undefined;
    }
  }

  async function refresh() {
    if (!opened?.source) return;
    const response = await optionalFile(opened.path);
    if (!response) {
      opened.deleted = true;
      changed();
      warn("Файл удалён. Скопируйте нужный текст.");
      await browse();
      return;
    }
    if (response.headers.get("x-file-version") === opened.version) {
      await response.body?.cancel();
      return;
    }
    await display(opened.path,response,true);
    await browse();
  }

  async function open(path: string) {
    await display(path,await request("files",{workspace,path}));
  }

  async function display(path: string, response: Response, refreshing = false) {
    const type = category(response.headers.get("x-file-type"));
    const content = type === "binary" ? await response.blob() : await response.text();
    if (refreshing && opened?.source?.dirty) {
      warn("Файл изменён другим клиентом. Скопируйте свои правки.");
      return;
    }
    clearDocument();
    byId("path").textContent = path;
    const version = response.headers.get("x-file-version")!;
    opened = {path,version,type};
    const label = versionLabel(version,response.headers.get("x-file-author")!);
    byId("version").textContent = label;
    if (content instanceof Blob) {
      opened.release = await viewer(article,path,content,label);
    } else {
      article.className = "source";
      byId("tools").hidden = false;
      saveButton.hidden = role !== "admin";
      opened.source = editor(article,content,role === "admin",()=>perform(save),changed);
      opened.source.wrap(wrap.checked);
    }
    for (const el of list.querySelectorAll("button")) el.setAttribute("aria-current",String(el.dataset.path === path));
  }

  async function create(path: string, file?: File) {
    const params: Record<string,string> = {workspace,path};
    if (file) {
      const existing = await optionalFile(path);
      if (existing) {
        await existing.body?.cancel();
        params.ifVersion = existing.headers.get("x-file-version")!;
        if (!confirm("Заменить " + path + " v" + params.ifVersion + "?")) return;
      }
    }
    // A File body would make fetch inject the browser's MIME type.
    await json("files",params,{method:"PUT",body:file ? await file.arrayBuffer() : new ArrayBuffer(0)});
    if (opened?.path === path) await open(path);
    await browse();
  }

  const decorate = treeMenu(list,{
    writable: ()=>role==="admin" && !!workspace,
    deleteWorkspace: ()=>perform(()=>navigate(async ()=>{
      if (!confirm("Удалить пространство «"+workspace+"»? Доступ и публичные ссылки будут отозваны.")) return;
      await json("workspaces",{name:workspace},{method:"DELETE"});
      spaces.remove(spaces.selectedIndex);
      if (spaces.options.length) spaces.selectedIndex = 0;
      await switchSpace();
    })),
    create: entries=>perform(async ()=>{
      for (const {path,file} of entries) {
        const write = ()=>create(path,file);
        if (path === opened?.path) await navigate(write);
        else await write();
      }
    }),
    transfer: (item,destination)=>perform(async ()=>{
      const affected = opened && includes(item,opened.path) ? opened : undefined;
      const change = async ()=>{
        try {
          if (!await transfer(request,workspace,item,destination)) return;
          if (affected) {
            if (destination) await open(movedPath(item,destination,affected.path));
            else clearDocument();
          }
        } catch (error) {
          await browse().catch(()=>{ /* Preserve the paths in the transfer error. */ });
          throw error;
        }
        await browse();
      };
      if (affected) await navigate(change);
      else await change();
    }),
    download: path=>perform(async ()=>download(path,await (await request("files",{workspace,path})).blob())),
  });

  function fileButton(path: string, label: string) {
    const el = button(label,()=>navigate(()=>open(path)));
    el.dataset.path = path;
    el.setAttribute("aria-current",String(opened?.path === path));
    return el;
  }

  function fileIcon(type?: string, path = "") {
    const svg = document.createElementNS("http://www.w3.org/2000/svg","svg");
    svg.setAttribute("aria-hidden","true");
    svg.setAttribute("viewBox","0 0 24 24");
    const p = document.createElementNS("http://www.w3.org/2000/svg","path");
    const image = type === "binary" && /\.(png|jpe?g|gif|webp|avif)$/i.test(path);
    p.setAttribute("d", image
      ? "M4 5h16a1 1 0 0 1 1 1v12a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1V6a1 1 0 0 1 1-1Z M8.5 10a1 1 0 1 0 0 .01 M21 15l-5-5-6 6-2-2-5 5"
      : type === "binary"
        ? "M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8Z M14 3v5h5"
        : "M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8Z M14 3v5h5 M9 13h6 M9 17h4");
    svg.append(p);
    return svg;
  }

  const folders = new Map<string,HTMLElement>();
  function addFile(path: string, type?: string) {
    const parts = path.split("/");
    const name = parts.pop()!;
    let parent = list, prefix = "";
    for (const part of parts) {
      prefix += part + "/";
      let folder = folders.get(prefix);
      if (!folder) {
        const details = document.createElement("details"), summary = document.createElement("summary");
        const label = document.createElement("span");
        label.textContent = part;
        summary.append(label);
        decorate(summary,{path:prefix.slice(0,-1),folder:true});
        details.open = true;
        folder = document.createElement("div");
        details.append(summary,folder);
        parent.append(details);
        folders.set(prefix,folder);
      }
      parent = folder;
    }
    const el = fileButton(path,name);
    el.className = "file";
    el.prepend(fileIcon(type,path));
    parent.append(decorate(el,{path,folder:false}));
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
      ? await json("search",{...params,q:query})
      : await json("tree",params);
    if (query) {
      for (const {path,snippet} of page.results) {
        const el = fileButton(path,path);
        const text = document.createElement("small");
        text.textContent = snippet;
        el.append(text);
        list.append(decorate(el,{path,folder:false}));
      }
    } else {
      for (const file of page.files) addFile(file.path,file.type);
    }
    if (!list.childElementCount) list.textContent = query ? "Ничего не найдено" : "Пока нет файлов";
    more.hidden = !page.truncated;
    more.onclick = () => perform(() => browse(page.nextOffset));
  }

  async function switchSpace() {
    workspace = spaces.value;
    byId("rootMenu").hidden = !workspace || role !== "admin";
    showFiles();
    await browse();
  }

  function showFiles() {
    clearDocument();
    article.innerHTML = '<div class="empty">Выберите файл в дереве.</div>';
  }

  function heading(title: string, note: string) {
    clearDocument("history");
    byId("path").textContent = title;
    const h = document.createElement("h1"), p = document.createElement("p");
    h.textContent = title;
    p.textContent = note;
    p.className = "muted";
    article.append(h,p);
  }

  type Target = {targetRev:number, expectedHead:number};

  function caption(item: {createdAt:string,author:string,authorRole:string,tokenId:number}) {
    return item.createdAt + " · " + item.author + " · " + item.authorRole + " #" + item.tokenId;
  }

  function continuation(label: string, load: () => Promise<void>) {
    const next = button(label,async () => {
      if (!next.isConnected) return;
      await load();
      next.remove();
    });
    article.append(next);
  }

  async function restore(target: Target, ws?: string) {
    const rev = target.targetRev;
    const scope = ws ? "пространство «" + ws + "»" : "ВСЕ пространства";
    if (!confirm("Восстановить " + scope + " на момент r" + rev + "? Будет создана новая ревизия.")) return;
    const result = await json("rollback",{},{
      method:"POST",headers:{"Content-Type":"application/json"},
      body:JSON.stringify({...target,workspace:ws}),
    });
    heading("Откат выполнен","Снимок r" + rev + " восстановлен. Новая ревизия: r" + result.rev);
    await browse();
  }

  async function details(target: Target, offset = 0) {
    const rev = target.targetRev;
    const data = rev ? await json("revisions/"+rev,{offset:String(offset)}) : {message:"Пустой снимок",changes:[]};
    if (!offset) {
      heading("Ревизия " + rev,rev ? caption(data) : "До первой записи");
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
      continuation("Ещё изменения",()=>details(target,data.nextOffset));
    } else if (target.expectedHead !== rev) {
      const local = button("Откатить "+workspace, () => restore(target,workspace));
      const all = button("Откатить всё", () => restore(target));
      local.className = all.className = "danger";
      article.append(local,all);
    }
  }

  async function revisions(offset = 0, expected?: number) {
    const data = await json("history",{offset:String(offset)});
    if (expected !== undefined && expected !== data.headRev) throw new Error("История изменилась. Откройте её заново.");
    if (!offset) heading("История изменений","Все пространства · HEAD " + data.headRev);
    for (const item of data.revisions) {
      const row = button("r" + item.rev + "  ·  " + item.message,()=>details({targetRev:item.rev,expectedHead:data.headRev}));
      row.className = "row";
      const note = document.createElement("small");
      note.textContent = caption(item);
      row.append(note);
      article.append(row);
    }
    if (data.truncated) {
      continuation("Ещё ревизии",()=>revisions(data.nextOffset,data.headRev));
    } else if (data.headRev) {
      article.append(button("r0 · Пустой снимок",()=>details({targetRev:0,expectedHead:data.headRev})));
    }
  }

  byId("files").onclick = () => perform(async () => {
    if (app.classList.contains("collapsed")) byId("toggle").click();
    if (byId("history").hasAttribute("aria-current")) showFiles();
  });
  byId("history").onclick = () => perform(() => navigate(()=>revisions()));
  byId("login").onsubmit = event => {
    event.preventDefault();
    perform(async () => {
      token = password.value.trim();
      role = (await json("me")).role;
      spaces.replaceChildren();
      let offset = 0;
      do {
        const page = await json("workspaces",{offset:String(offset)});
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
    },"global");
  }
  byId("search").onsubmit = event => { event.preventDefault(); lookup(); };
  search.oninput = () => { if (!search.value) lookup(); };
  spaces.onchange = () => {
    const next = spaces.value;
    spaces.value = workspace;
    perform(()=>navigate(async ()=>{
      spaces.value = next;
      await switchSpace();
    }));
  };
  byId("logout").onclick = () => perform(()=>navigate(async ()=>{
    clearDocument();
    location.reload();
  }));
}

browser();
