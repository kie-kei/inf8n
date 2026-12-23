import { randomBytes } from "node:crypto";
import type { ServerResponse } from "node:http";
import { browser } from "./browser.ts";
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
