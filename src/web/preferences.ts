export function preferences(wrapChanged: (value:boolean)=>void) {
  const app = document.getElementById("app")!;
  const handle = document.getElementById("resize")!;
  const toggle = document.getElementById("toggle")!;
  const wrap = document.querySelector<HTMLInputElement>("#wrap")!;
  const clamp = (n:number,min:number,max:number)=>Math.max(min,Math.min(n,max));
  const minWidth = 210, maxWidth = 650;
  const treeWidth = (n:number)=>clamp(n,minWidth,maxWidth);
  const fontSize = (n:number)=>clamp(n,11,32);
  handle.setAttribute("aria-valuemin",String(minWidth));
  handle.setAttribute("aria-valuemax",String(maxWidth));
  let width = 300, hidden = false, size = 15;
  try {
    const data = JSON.parse(localStorage.getItem("layout") ?? "{}");
    if (Number.isFinite(data.width)) width = treeWidth(data.width);
    if (Number.isFinite(data.size)) size = fontSize(data.size);
    hidden = data.hidden === true;
    wrap.checked = data.wrap !== false;
  } catch { /* Storage may be unavailable. */ }

  function apply() {
    app.style.setProperty("--tree",width+"px");
    app.style.setProperty("--size",size+"px");
    app.classList.toggle("collapsed",hidden);
    toggle.setAttribute("aria-label",hidden ? "Показать дерево" : "Скрыть дерево");
    handle.setAttribute("aria-valuenow",String(width));
    try { localStorage.setItem("layout",JSON.stringify({width,hidden,size,wrap:wrap.checked})); }
    catch { /* Private browsing can disallow persistence. */ }
  }

  toggle.onclick = ()=>{ hidden = !hidden; apply(); };
  handle.onpointerdown = e=>handle.setPointerCapture(e.pointerId);
  handle.onpointermove = e=>{
    if (handle.hasPointerCapture(e.pointerId)) {
      width = treeWidth(e.clientX);
      apply();
    }
  };
  handle.onkeydown = e=>{
    if (!["ArrowLeft","ArrowRight"].includes(e.key)) return;
    e.preventDefault();
    width = treeWidth(width + (e.key==="ArrowLeft" ? -20 : 20));
    apply();
  };
  document.getElementById("larger")!.onclick = ()=>{ size = fontSize(size+1); apply(); };
  document.getElementById("smaller")!.onclick = ()=>{ size = fontSize(size-1); apply(); };
  wrap.onchange = ()=>{ apply(); wrapChanged(wrap.checked); };
  apply();
  return wrap;
}
