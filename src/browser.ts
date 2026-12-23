export function browser() {
  const byId = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;
  const gate = byId("gate"), app = byId("app"), alert = byId("alert");
  const password = byId<HTMLInputElement>("token"), spaces = byId<HTMLSelectElement>("workspace");
  const list = byId("list"), more = byId<HTMLButtonElement>("page"), article = byId("article");
  let token = "", workspace = "", role = "";
  const edit = byId<HTMLButtonElement>("edit"), search = document.querySelector<HTMLInputElement>("#search input")!;
  let query = "";
  let queue = Promise.resolve();
  let view = 0;

  function perform(fn: () => Promise<void>, tiedToView = true) {
    const current = view;
    queue = queue.then(async () => {
      if (tiedToView && current !== view) return;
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

  async function json(route: string, params?: Record<string,string>, init?: RequestInit) {
    return (await request(route,params,init)).json();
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
      area.readOnly = true;
      try {
        await request("files",{workspace,path,ifVersion:rev},{
          method:"PUT",body:area.value,headers:{"Content-Type":type === "markdown" ? "text/markdown" : "text/plain"},
        });
      } finally { area.readOnly = false; }
      editing(false);
      await open(path);
      await browse();
    });
    save.className = "primary";
    view++;
    article.replaceChildren(area,save,button("Отмена",()=>open(path)));
    edit.hidden = true;
    editing(true);
    area.focus();
  }

  function clearDocument() {
    view++;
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
      try {
        article.innerHTML = (await json("preview",{workspace,path,rev})).html;
        await response.body?.cancel();
        await loadImages(path);
      } catch {
        const raw = document.createElement("pre");
        raw.textContent = await response.text();
        article.replaceChildren(raw);
      }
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

  function fileButton(path: string, label: string) {
    const el = button(label,()=>open(path));
    el.dataset.path = path;
    return el;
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
    const el = fileButton(path,name);
    el.className = "file";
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
      ? await json("search",{...params,q:query})
      : await json("tree",params);
    if (query) {
      for (const {path,snippet} of page.results) {
        const el = fileButton(path,path);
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

  type Target = {targetRev:number, expectedHead:number};

  function caption(item: {createdAt:string,authorRole:string,tokenId:number}) {
    return item.createdAt + " · " + item.authorRole + " #" + item.tokenId;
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

  byId("history").onclick = () => perform(() => revisions());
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
    },false);
  }
  byId("search").onsubmit = event => { event.preventDefault(); lookup(); };
  search.oninput = () => { if (!search.value) lookup(); };
  spaces.onchange = () => perform(async () => {
    if (spaces.disabled) spaces.value = workspace;
    else await switchSpace();
  },false);
  byId("logout").onclick = () => location.reload();
}
