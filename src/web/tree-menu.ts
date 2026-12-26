export interface Item { path: string; folder: boolean }

export function treeMenu(list: HTMLElement, actions: {
  writable: () => boolean;
  deleteWorkspace: () => void;
  create: (entries:{path:string; file?:File}[]) => void;
  download: (path:string) => void;
  transfer: (item:Item,destination:string|null) => void;
}) {
  const menu = document.getElementById("menu")!;
  const root = document.getElementById("rootMenu")!;
  const area = list.closest("aside")!;
  const directory = (item: Item)=>item.folder ? item.path : item.path.split("/").slice(0,-1).join("/");
  const prefix = (path:string)=>path ? path+"/" : "";

  function option(label: string, run: ()=>void) {
    const button = document.createElement("button");
    button.textContent = label;
    button.onclick = ()=>{ menu.hidePopover(); run(); };
    menu.append(button);
  }

  function show(item: Item, x:number, y:number) {
    menu.replaceChildren();
    if (!item.folder) option("Скачать",()=>actions.download(item.path));
    if (actions.writable()) {
      const base = prefix(directory(item));
      option("Создать файл",()=>{
        const path = prompt("Путь нового файла",base);
        if (path) actions.create([{path}]);
      });
      option("Загрузить",()=>{
        const input = document.createElement("input");
        input.type = "file";
        input.onchange = ()=>{
          const file = input.files?.[0];
          if (!file) return;
          const path = prompt("Путь загрузки",base+file.name);
          if (path) actions.create([{path,file}]);
        };
        input.click();
      });
      if (item.path) {
        option("Переименовать",()=>{
          const parts = item.path.split("/");
          const name = prompt("Новое имя",parts.pop());
          if (!name || name.includes("/")) return;
          actions.transfer(item,[...parts,name].join("/"));
        });
        option("Переместить",()=>{
          const path = prompt("Новый полный путь",item.path);
          if (path) actions.transfer(item,path);
        });
        option("Удалить",()=>actions.transfer(item,null));
      } else {
        option("Удалить пространство",actions.deleteWorkspace);
      }
    }
    if (!menu.childElementCount) return;
    menu.showPopover();
    menu.style.left = Math.max(0,Math.min(x,innerWidth-menu.offsetWidth))+"px";
    menu.style.top = Math.max(0,Math.min(y,innerHeight-menu.offsetHeight))+"px";
  }

  function trigger(button: HTMLElement, item: Item) {
    button.onclick = event=>{
      event.preventDefault();
      event.stopPropagation();
      const bounds = button.getBoundingClientRect();
      show(item,bounds.left,bounds.bottom);
    };
  }
  const empty = {path:"",folder:true};
  trigger(root,empty);
  area.oncontextmenu = event=>{
    if (event.target instanceof HTMLInputElement) return;
    event.preventDefault();
    show(empty,event.clientX,event.clientY);
  };

  let dragging: Item | undefined;
  let highlighted: HTMLElement | undefined;
  function clearHighlight() {
    highlighted?.classList.remove("drop");
    highlighted = undefined;
  }
  function destination(node: HTMLElement, item: Item) {
    node.ondragover = event=>{
      event.preventDefault();
      event.stopPropagation();
      if (!actions.writable()) return;
      clearHighlight();
      highlighted = node;
      node.classList.add("drop");
      event.dataTransfer!.dropEffect = dragging ? "move" : "copy";
    };
    node.ondragleave = clearHighlight;
    node.ondrop = event=>{
      event.preventDefault();
      event.stopPropagation();
      clearHighlight();
      if (!actions.writable()) return;
      const base = prefix(directory(item));
      if (dragging) {
        const path = base+dragging.path.split("/").pop();
        if (path!==dragging.path) actions.transfer(dragging,path);
      } else {
        actions.create(Array.from(event.dataTransfer!.files,file=>({path:base+file.name,file})));
      }
    };
  }
  destination(area,empty);

  return function decorate(node: HTMLElement, item: Item) {
    const row = node.tagName==="SUMMARY" ? node : document.createElement("div");
    row.className = "entry";
    if (actions.writable()) {
      row.draggable = true;
      row.ondragstart = event=>{
        dragging = item;
        event.dataTransfer!.effectAllowed = "move";
        event.dataTransfer!.setData("application/x-inf8n-item","move");
      };
      row.ondragend = ()=>{ dragging = undefined; clearHighlight(); };
      destination(row,item);
    }
    if (row!==node) row.append(node);
    row.oncontextmenu = event=>{
      event.stopPropagation();
      event.preventDefault();
      show(item,event.clientX,event.clientY);
    };
    if (!item.folder || actions.writable()) {
      const button = document.createElement("button");
      button.className = "dots";
      button.textContent = "⋯";
      button.setAttribute("aria-label","Меню "+item.path);
      trigger(button,item);
      row.append(button);
    }
    return row;
  };
}
