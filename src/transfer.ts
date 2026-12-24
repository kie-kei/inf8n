import type { Item } from "./tree-menu.ts";

export function includes(item: Item, path: string) {
  return item.folder ? path.startsWith(item.path+"/") : path===item.path;
}

export type Category = "text" | "markdown" | "binary";
type FileInfo = {path:string; version:number; type:Category; size:number};
type Request = (route:string, params:Record<string,string>, init?:RequestInit)=>Promise<Response>;

export function category(type:unknown): Category {
  if (type !== "text" && type !== "markdown" && type !== "binary") throw new Error("Неизвестный тип файла");
  return type;
}

export const contentType = {
  markdown:"text/markdown", text:"text/plain", binary:"application/octet-stream",
};

export function movedPath(item:Item, destination:string, path:string) {
  return destination+path.slice(item.path.length);
}

async function inventory(request: Request, workspace:string) {
  const files: FileInfo[] = [];
  let offset = 0;
  do {
    const response = await request("tree",{workspace,offset:String(offset)});
    const page = await response.json();
    for (const file of page.files) files.push({...file,type:category(file.type)});
    offset = page.nextOffset;
  } while (offset !== null);
  return files;
}

// A null destination means deletion. Finish preflight before changing any page.
export async function transfer(request:Request, workspace:string, item:Item, destination:string|null) {
  const files = await inventory(request,workspace);
  const sources = files.filter(file=>includes(item,file.path));
  if (!sources.length) throw new Error("Источник больше не существует: "+item.path);
  if (destination !== null) {
    // All descendants preserve their suffixes: a free root and its ancestors
    // imply that no leaf can collide, including with another virtual folder.
    if (files.some(({path})=>path===destination || path.startsWith(destination+"/") || destination.startsWith(path+"/"))
        || includes(item,destination)) throw new Error("Путь занят: "+destination);
  }
  if (!destination && !confirm("Удалить "+item.path+"? Файлов: "+sources.length)) return false;

  let completed = 0;
  for (const file of sources) {
    const path = file.path, ifVersion = String(file.version);
    const target = destination && movedPath(item,destination,path);
    try {
      if (target) {
        const response = await request("files",{workspace,path});
        if (response.headers.get("x-file-version") !== ifVersion) throw new Error("Источник изменён");
        // Omitting ifVersion creates only at a vacant path (even after a deletion).
        const put = await request("files",{workspace,path:target},{
          method:"PUT",body:await response.blob(),headers:{"Content-Type":contentType[file.type]},
        });
        const saved = await put.json();
        if (put.status!==201 || saved.path!==target || saved.type!==file.type || saved.size!==file.size ||
            !Number.isSafeInteger(saved.version)) throw new Error("Создание не подтверждено");
      }
      const deletion = await request("files",{workspace,path,ifVersion},{method:"DELETE"});
      const result = await deletion.json();
      if (result.path!==path || result.deleted!==true) throw new Error("Удаление не подтверждено");
      completed++;
    } catch (error) {
      const paths = target ? path+" → "+target+" (возможны обе копии)" : path;
      throw new Error("Выполнено "+completed+" из "+sources.length+". Проверьте "+paths+". "+
        (error instanceof Error ? error.message : "Ошибка запроса"));
    }
  }
  return true;
}
