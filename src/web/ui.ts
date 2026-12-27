import { randomBytes } from "node:crypto";
import type { ServerResponse } from "node:http";
import { readFileSync } from "node:fs";

// Only the UI needs the client build; CLI and API consumers do not.
let bundle: string | undefined;
export function showUI(res: ServerResponse) {
  bundle ??= readFileSync(new URL("../../dist/browser.js",import.meta.url),"utf8");
  const nonce = randomBytes(18).toString("base64");
  res.writeHead(200, {
    "Content-Type":"text/html; charset=utf-8",
    "Content-Security-Policy": "default-src 'none'; script-src 'nonce-" + nonce +
      "'; style-src 'unsafe-inline'; connect-src 'self'; img-src blob:; frame-src blob:; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
    "Referrer-Policy":"no-referrer",
    "X-Content-Type-Options":"nosniff",
  });
  res.end(`<!doctype html><html lang="ru"><head>
<meta charset="UTF-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>inf8n</title>
<link rel="icon" href="data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 32 32'%3E%3Cstyle%3E@media(prefers-color-scheme:dark){rect{fill:white}}%3C/style%3E%3Crect width='32' height='32' rx='7'/%3E%3C/svg%3E">
<style>
*{box-sizing:border-box}
:root{color-scheme:light dark;--paper:light-dark(#fff,#191919);--ink:light-dark(#202020,#eee);
--muted:light-dark(#686868,#aaa);--rule:light-dark(#eaeaea,#323232);--soft:light-dark(#f2f2f2,#262626);
--active:light-dark(white,#404040);--danger:light-dark(#992f21,#ffaca1)}
body{margin:0;accent-color:var(--ink);background:var(--paper);color:var(--ink);font:14px/1.5 system-ui,sans-serif}
[hidden]{display:none!important}
button,input,textarea,select{font:inherit;color:inherit}
button,select{cursor:pointer}
button{border:none;background:none;border-radius:7px;padding:8px 12px}
button:hover,summary:hover{background:var(--soft)}
button:disabled{opacity:.55;cursor:wait}
input,select,textarea{border:1px solid var(--rule);border-radius:8px;padding:10px 12px;background:var(--paper);min-width:0}
:focus-visible{outline:2px solid currentColor;outline-offset:2px}
.primary{background:var(--ink);color:var(--paper);font-weight:550}
.primary:hover{opacity:.85}
svg{width:17px;height:17px;flex:none;stroke:currentColor;fill:none;stroke-width:1.65;stroke-linecap:round;stroke-linejoin:round}
#gate{min-height:100dvh;display:grid;place-items:center;padding:24px}
#login{width:min(100%,320px)}
#login h1{font-size:24px;font-weight:600;margin:0 0 24px}
#login input,#login button{width:100%;margin-top:8px;padding:11px 14px}
#login button{margin-top:16px}
small,.muted{color:var(--muted)}
#login small{display:block;margin-top:18px;font-size:13px}
dialog{border:1px solid var(--rule);border-radius:12px;padding:22px;color:inherit}dialog::backdrop{background:#15252155}
#alert{position:fixed;z-index:3;bottom:22px;left:50%;transform:translateX(-50%);width:max-content;max-width:90%;
padding:12px 18px;background:#822f26;color:white;border-radius:8px;box-shadow:0 4px 18px #2112}
#app{height:100dvh;display:grid;grid-template-columns:min(var(--tree),55vw) 6px minmax(0,1fr);grid-template-rows:auto minmax(0,1fr)}
#app.collapsed{grid-template-columns:minmax(0,1fr);grid-template-rows:auto minmax(0,1fr)}
.collapsed aside,.collapsed #resize{cursor:col-resize;touch-action:none}
#resize:hover,#resize:focus{background:var(--rule)}
header{grid-column:1/-1;display:grid;grid-template-columns:1fr auto 1fr;align-items:center;margin:24px 3vw 30px}
header div,header button,header nav,#search,#tools{display:flex;align-items:center}
header div{gap:6px;min-width:0}
header div:last-child{justify-content:flex-end;color:var(--muted);font-size:13px}
header select{font-weight:550;border:none;padding:7px;max-width:180px}
header nav{background:var(--soft);padding:4px;border-radius:99px;gap:2px}
header nav button{gap:8px;padding:9px 18px;font-weight:500;color:var(--muted);border-radius:99px;transition:background .14s,color .14s}
header nav button:hover{color:var(--ink)}
header nav button[aria-current=page]{background:var(--active);color:var(--ink);box-shadow:0 1px 4px #0001,0 1px 2px #0001}
aside{border-right:1px solid var(--rule);overflow:auto;padding:0 18px 20px 3vw}
aside h2{color:var(--muted);font-weight:500;font-size:13px;margin:12px 10px 6px}
#search{background:var(--soft);border-radius:7px}
#search input{width:100%;background:none;border:none;padding:8px 8px 8px 0}
#search button{display:flex;color:var(--muted);padding:10px}
#tools{font-size:13px;color:var(--muted)}
#tools button{padding:5px}
#save{background:var(--soft);padding:6px 12px}
#save:hover{background:var(--rule)}
#list{min-height:80px}
#rootMenu{float:right;padding:0 10px}
#menu{position:fixed;inset:auto;margin:0;padding:5px;border:1px solid var(--rule);border-radius:10px;box-shadow:0 6px 24px #20362622;color:inherit}
#menu button{display:block;width:100%;text-align:left}
.entry{position:relative}
.drop{outline:2px solid var(--muted);outline-offset:-2px;background:var(--soft)}
#list .entry>.dots{position:absolute;right:0;top:2px;width:auto;padding:5px 8px;opacity:0}
.entry:hover>.dots,#list .entry:focus-within>.dots{opacity:1!important;background:var(--paper)}
#list .entry>.file,#list summary{padding-right:34px}
#list small{display:block;color:var(--muted);font-size:13px;margin-top:3px;white-space:pre-line}
main{display:flex;flex-direction:column;min-height:0}
article{width:100%;overflow:auto}
#article.viewer{display:flex;flex-direction:column;align-items:center;gap:12px;padding:12px;overflow-wrap:anywhere}
.viewer iframe{width:100%;flex:1;border:0}
.viewer img{max-width:100%;object-fit:contain;min-height:0}
.viewer a{color:inherit}
#article.source,#article.viewer{flex:1;min-height:0;max-width:none;padding:0}
.cm-editor{height:100%;font-size:var(--size)}
.cm-editor.cm-focused{outline:none}
.cm-editor .cm-gutters,.cm-editor .cm-panels{background:var(--paper);color:var(--muted);border-color:var(--rule)}
.cm-editor .cm-activeLine{background:var(--soft)}
.cm-editor .cm-content{caret-color:var(--ink)}
.cm-editor .cm-searchMatch{background:light-dark(#ffdc7c,#765c17)}
.cm-editor .cm-searchMatch.cm-searchMatch-selected{background:light-dark(#ffb959,#8c420b)}
.cm-editor .cm-scroller{overflow:auto}
.cm-content{padding-block:12px}
#article button{font-size:15px;margin-right:8px}
#article .row{display:block;width:100%;padding:14px 0;border-bottom:1px solid var(--rule);text-align:left}
#article .row small{display:block}
#article .danger{border:1px solid var(--rule);color:var(--danger);margin-top:12px}
#article .danger:hover{background:var(--soft)}
#article .change{display:flex;gap:14px;padding:8px 0;border-bottom:1px solid var(--rule);align-items:baseline}
#article .change small{min-width:85px}
#list button,summary{text-align:left;overflow-wrap:anywhere;width:100%;padding:6px 10px}
#list button[aria-current=true]{background:var(--soft);font-weight:500}
details>div{margin-left:16px}
summary{display:flex;align-items:flex-start;gap:8px;cursor:pointer;border-radius:7px;list-style:none}
summary::-webkit-details-marker{display:none}
summary:before{content:'';flex:none;width:6px;height:6px;border:solid var(--muted);border-width:0 1.5px 1.5px 0;
transform:rotate(-45deg);margin:7px 3px 0 3px}
details[open]>summary:before{transform:rotate(45deg)}
#list .file{display:flex;align-items:flex-start;gap:8px}
#list .file svg{width:15px;height:15px;margin-top:3px;color:var(--muted)}
main{overflow:auto;padding:0 3vw 18px}
#bar{position:sticky;top:0;background:var(--paper);z-index:1;display:flex;align-items:center;flex-wrap:wrap;gap:10px;padding-bottom:12px;font-size:14px;min-height:40px}
#warning{background:light-dark(#fff0d3,#543c19);padding:10px 18px}
#path{flex:1;overflow-wrap:anywhere}
article{max-width:820px;margin:0 auto;padding:0;overflow-wrap:anywhere}
#app:has(#history[aria-current]) #bar{display:none}
article h1{font-size:24px;font-weight:600;margin:0}
#page{width:100%;border:1px solid var(--rule);margin-top:16px}
.empty{text-align:center;padding:14vh 0;color:var(--muted)}
@media(max-width:720px){
 #app{grid-template-columns:minmax(0,1fr);grid-template-rows:auto minmax(120px,30dvh) minmax(0,1fr)}
 #resize,#identity{display:none}
 header{grid-template-columns:1fr auto;gap:10px;margin:14px 12px 10px}
 header nav{grid-row:1;grid-column:1/-1;justify-self:center}
 aside{padding:0 12px 10px;border-right:none;border-bottom:1px solid var(--rule)}
 #bar{gap:6px;padding:8px 0}#path{flex-basis:65%}.empty{padding:5vh 0}
}
</style></head>
<body>
<section id="gate">
<form id="login">
<h1>Вход</h1>
<label for="token">Токен доступа</label>
<input id="token" type="password" placeholder="inf8n_…" autocomplete="off" required spellcheck="false">
<button class="primary">Войти</button>
<small>Токен остаётся в памяти этой вкладки до выхода или перезагрузки.</small>
</form>
</section>
<div id="app" hidden>
<header>
<div><button id="toggle" title="Дерево">${icon("M3 4h18v16H3z M9 4v16")}</button>
<select id="workspace" aria-label="Пространство"></select></div>
<nav aria-label="Разделы">
<button id="files" aria-current="page">${icon("M3 7V5a2 2 0 0 1 2-2h5l3 3h6a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V7Z M3 9h18")}Файлы</button>
<button id="history" hidden>${icon("M3 11a9 9 0 1 1 2 7 M3 5v6h6 M12 7v5l3 2")}История</button>
</nav>
<div><span id="identity"></span><button id="logout" aria-label="Выйти" title="Выйти">${icon("M10 4H4v16h6 M9 12h12 M16 7l5 5-5 5")}</button></div>
</header>
<aside>
<form id="search"><button aria-label="Найти">${icon("M17 10a7 7 0 1 1-14 0 7 7 0 1 1 14 0z M15 15l6 6")}</button><input type="search" aria-label="Поиск" placeholder="Поиск по тексту…"></form>
<button id="rootMenu" aria-label="Меню дерева">⋯</button><h2 id="label">Файлы</h2>
<nav aria-label="Файлы" id="list"></nav>
<button id="page" hidden>Показать ещё</button>
</aside>
<div id="resize" role="separator" aria-orientation="vertical" aria-label="Ширина дерева" tabindex="0"></div>
<main><div id="bar"><span id="path"></span><small id="version"></small><div id="tools" hidden><button id="smaller" aria-label="Уменьшить шрифт">A−</button><button id="larger" aria-label="Увеличить шрифт">A+</button>
<label><input id="wrap" type="checkbox" checked>Перенос строк</label></div>
<small id="dirty" hidden>Не сохранено</small><button id="save" hidden>Сохранить</button></div>
<div id="warning" role="status" hidden></div>
<article id="article"></article></main>
</div>
<div popover id="menu" role="menu"></div>
<dialog id="leave" aria-label="Несохранённые изменения">
<p>Сохранить изменения перед уходом?</p>
<button value="save" class="primary">Сохранить</button>
<button value="discard">Не сохранять</button><button value="cancel">Отмена</button>
</dialog>
<div role="alert" id="alert" hidden></div>
<script nonce="${nonce}" type="module">${bundle}</script></body></html>`);
}

function icon(path: string) {
  return `<svg aria-hidden="true" viewBox="0 0 24 24"><path d="${path}"/></svg>`;
}
