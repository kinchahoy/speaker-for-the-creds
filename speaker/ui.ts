// The owner's pages: Hono's html templates with one shared stylesheet, htmx for the live
// Agents panel, Activity search, confirmations and form posts. Agents updates via SSE and is
// morphed (idiomorph), so open disclosures and focus stay.
import { readFileSync } from 'node:fs'
import { castle } from './castle.ts'
import { beats, story } from './castle-beats.ts'
import { clay, meta as clayMeta } from './castle-clay.ts'
import { html, raw } from 'hono/html'
import hljs from 'highlight.js/lib/core'
import bash from 'highlight.js/lib/languages/bash'
import json from 'highlight.js/lib/languages/json'
import { Marked } from 'marked'
import { markedHighlight } from 'marked-highlight'
import { type Group, type LogEntry, plural, type View } from './core.ts'
import { formatScopeLabel, singletonParam } from './grants.ts'
import type { CompiledResource, GrantSpec, ResourceKind, SetupAction, Tier } from './kinds/types.ts'
import { brokerMissing, lifetimes } from './browser.ts'
import type { SshSetup } from './jump.ts'

hljs.registerLanguage('bash', bash)
hljs.registerLanguage('json', json)
const marked = new Marked(
  markedHighlight({
    emptyLangClass: 'hljs',
    highlight: (code, lang) =>
      (lang === 'json' ? hljs.highlight(code, { language: 'json' }) : hljs.highlight(code, { language: 'bash' })).value,
  }),
)

type Html = ReturnType<typeof html>
export type Setup = {
  resources: Record<string, Record<string, unknown>>
  compiled: Record<string, CompiledResource>
  kinds: Record<string, ResourceKind>
  presets: Record<string, Record<string, unknown>>
  secretsOf: (credId: string) => Record<string, string>
  groups: Record<string, Group>
  ssh: SshSetup
  live: Record<string, number>
  brokerReady: boolean
  push: boolean
  autoUnlock?: string
  herdr?: 'off' | 'view' | 'decide'
  hosts: View['hosts']
  connected: Set<string>
  error?: string
}

const css = `
:root{
 color-scheme:light dark;
 --bg:light-dark(#fafafe,#10121b);
 --surface:light-dark(#fff,#191c2b);
 --surface-2:light-dark(#f2f3fa,#222638);
 --ink:light-dark(#202237,#f1f2fc);
 --muted:light-dark(#565c74,#b1b7ce);
 --line:light-dark(#d4d6e4,#35394f);
 --strong:light-dark(#bfc2d4,#494d65);
 --accent:light-dark(#5341be,#c5baff);
 --tint:light-dark(#efebff,#302a50);
 --routine-bg:light-dark(#dfedfd,#1b2b40);
 --routine-ink:light-dark(#155789,#8acaff);
 --warning:light-dark(#834600,#ffcf90);
 --warm:light-dark(#fff0d9,#34271e);
 --danger:light-dark(#a33139,#ffacaa);
 --danger-bg:light-dark(#fef2f2,#361b1f);
 --ok:light-dark(#1b7a46,#52d18a);
 accent-color:var(--accent);
}
*{box-sizing:border-box}
html{scrollbar-gutter:stable;scrollbar-width:thin}
[hidden]{display:none!important}
body{margin:auto;max-width:1110px;min-width:320px;overflow-x:clip;background:var(--bg);color:var(--ink);font:15px/1.45 system-ui,-apple-system,sans-serif;padding:0 26px calc(48px + env(safe-area-inset-bottom))}
[id]{scroll-margin-top:68px}
time,code,.count{font-variant-numeric:tabular-nums}
code{font:13px/1.4 ui-monospace,SFMono-Regular,Menlo,monospace;overflow-wrap:anywhere}
a{color:var(--accent)}
small,.muted{font-size:13px;color:var(--muted)}
.danger{color:var(--danger)}
.ok{color:var(--ok)}
.masked{-webkit-text-security:disc}
form.inline{display:contents}
form.htmx-request{opacity:.55}
body>header,.brand{display:flex;align-items:center;gap:10px}
body>header{position:sticky;top:0;background:var(--bg);z-index:10;height:60px;gap:26px;border-bottom:1px solid var(--line);padding-top:env(safe-area-inset-top)}
.brand{text-decoration:none;color:inherit}
.brand strong{letter-spacing:-.5px;font-weight:800;font-size:17px;white-space:nowrap}
.brand em{color:var(--accent);font-style:normal}
.logo{display:grid;place-items:center;background:#584ed4;color:#fff;width:32px;height:32px;padding:7px;border-radius:10px;flex:none}
.logo svg,.ic{width:18px;height:18px;fill:none;stroke:currentColor;stroke-width:2;stroke-linecap:round;stroke-linejoin:round;flex:none}
body>header nav{display:flex;align-items:stretch;align-self:stretch;gap:24px}
body>header nav a{display:inline-flex;align-items:center;gap:6px;color:var(--muted);border-bottom:3px solid transparent;text-decoration:none;padding:3px 2px 0;font-weight:550;white-space:nowrap}
body>header nav a:hover{color:var(--ink)}
body>header nav a[aria-current]{color:var(--accent);border-color:currentColor}
header a .count{padding:1px 6px;border-radius:999px;background:var(--tint);color:var(--accent);font-size:12px;font-weight:700;line-height:1.35}
.header-right{margin-left:auto;display:flex;align-items:center;gap:8px}
#live-status{padding:2px 9px;border-radius:999px;background:var(--danger-bg);color:var(--danger);border:1px solid color-mix(in srgb,var(--danger) 35%,transparent);font-size:12px;font-weight:650;white-space:nowrap}
#theme{display:grid;place-items:center;border:none;padding:9px;min-height:38px;min-width:38px;color:var(--muted);background:transparent;border-radius:7px}
button,select,input:not([type=checkbox]):not([type=radio]),textarea,.btn{font:inherit;color:inherit;background:transparent;border:1px solid var(--strong);border-radius:7px;min-height:38px;padding:0 12px}
.btn{display:inline-flex;align-items:center;justify-content:center;gap:6px;text-decoration:none;cursor:pointer;white-space:nowrap}
button,summary,select{cursor:pointer}
button:hover,summary:hover,.btn:hover{background:var(--tint)}
:focus-visible{outline:2px solid var(--accent);outline-offset:2px}
.primary{color:var(--accent);background:var(--tint);border-color:color-mix(in srgb,var(--accent) 65%,var(--bg));font-weight:650}
.primary:hover{border-color:var(--accent)}
p.warn,.host-warn{padding:9px 13px;border-radius:8px;background:var(--danger-bg);color:var(--danger);border:1px solid color-mix(in srgb,var(--danger) 35%,transparent);font-size:13.5px;margin:12px 0}
.host-warn{background:var(--warm);color:var(--warning);border-color:color-mix(in srgb,var(--warning) 35%,transparent)}
.host-warn a{color:inherit;font-weight:650}
.tbadge{display:inline-block;margin-left:6px;padding:1px 6px;border-radius:5px;border:1px solid var(--line);background:var(--surface-2);color:var(--muted);font-size:12px;font-weight:600;vertical-align:middle}
.warn-pill{display:inline-block;margin-left:6px;padding:0 6px;border-radius:999px;background:var(--warm);color:var(--warning);font-size:12px;font-weight:600;vertical-align:middle;text-decoration:none}

/* Agents: queue */
#queue{display:grid;gap:10px;margin:14px 0}
#queue section{background:var(--surface);border:1px solid var(--strong);border-radius:12px;padding:14px 16px;scroll-margin-top:64px;overflow-wrap:anywhere}
#queue section.old{background:var(--surface-2);border-color:var(--line)}
#queue section>form{display:grid;grid-template-columns:34% minmax(0,1fr);column-gap:3%}
#queue .intro{grid-row:1/3;padding-right:6%;border-right:1px solid var(--line);position:relative}
#queue .intro:before{content:'Access request';display:block;font-size:13px;font-weight:600;color:var(--accent);margin-bottom:4px}
#queue section[data-host] .intro:before{content:'Host registration'}
#queue .intro>small.age{position:absolute;top:0;right:0}
#queue h1{font-size:22px;letter-spacing:-.5px;line-height:1.18;margin:0 0 5px}
#agents i{float:right;font-variant-numeric:tabular-nums;font-style:normal;font-size:13px;color:var(--muted)}
#queue i{margin:0 12px 0 0}
.identity,.held{font-size:13px;color:var(--muted)}
.identity span{white-space:nowrap}
.intro p{margin:12px 0;line-height:1.45}
.intro .notice{font-size:12.5px;color:var(--warning);background:var(--warm);padding:5px 9px;border-radius:6px;margin:8px 0}
.held{margin-top:10px}
.held b{font-weight:600;color:var(--ink)}
.requested{min-width:0}
.group-hdr{font-size:12.5px;color:var(--muted);padding:6px 0 2px;border-top:1px solid var(--line)}
.group-hdr:first-child{border-top:0;padding-top:0}
.group-hdr b{color:var(--ink);font-weight:600}
.requested svg.ico{flex:none;width:26px;height:26px;padding:5px;border-radius:8px;background:var(--routine-bg);color:var(--routine-ink);fill:none;stroke:currentColor;stroke-width:2;stroke-linecap:round;stroke-linejoin:round}
.requested svg.ico.notable{background:var(--tint);color:var(--accent)}
.requested svg.ico.sensitive,.requested article{background:var(--warm);color:var(--warning)}
.requested article{font-size:13px;padding:7px 12px;border-left:2px solid currentColor;border-radius:4px;margin-top:7px}
.requested article a{color:inherit;font-weight:600}
.permission{display:flex;align-items:flex-start;gap:4px}
.permission+.permission{border-top:1px solid var(--line)}
.permission>label{display:grid;place-items:center;min-height:36px;min-width:28px;cursor:pointer;flex:none}
.permission input[type=checkbox]{width:17px;height:17px;margin:0;cursor:pointer}
.permission:has(input[type=checkbox]:not(:checked)) b{text-decoration:line-through;color:var(--muted)}
.row,.group{flex:1;min-width:0}
.row,.group summary{display:flex;gap:9px;align-items:center;min-height:36px;padding:3px 0;line-height:1.25;list-style:none}
.row>div,.group summary>div{display:grid;grid-template-columns:9.5rem 6.2rem minmax(0,1fr);align-items:center;gap:6px;flex:1;min-width:0}
.row small:first-of-type,.group summary small:first-of-type{color:var(--ink)}
.row small.any,.group summary small.any,.any{color:var(--warning);font-weight:550}
.group summary::-webkit-details-marker{display:none}
.group summary:after{content:attr(data-more);flex:none;color:var(--accent);font-size:13px;font-weight:550}
.group[open] summary:after{content:'Hide'}
.group[open] summary small:last-child{visibility:hidden}
.group ul{list-style:none;margin:0 0 6px 35px;padding:0;display:grid;grid-template-columns:repeat(auto-fit,minmax(min(100%,180px),1fr));gap:1px 12px;font-size:13px;line-height:1.7}
.group.detailed ul{display:block}
.group li small{margin-left:10px}
#queue footer{display:flex;gap:10px;margin-top:12px;align-self:end;flex-wrap:wrap;align-items:center}
#queue footer .err{flex:1 1 100%;margin:0}
#queue footer select{max-width:34%}
#queue footer .spacer{flex:1}
#queue footer button.allow{background:var(--tint);color:var(--accent);border-color:color-mix(in srgb,var(--accent) 65%,var(--bg));font-weight:650;min-width:130px}
#queue footer button.allow:hover{border-color:var(--accent)}
#queue footer button:disabled{opacity:.55;cursor:default}

/* Agents: roster */
#roster{margin-top:16px}
#roster h2{font-size:15px;margin:16px 0 6px}
.active-list{display:grid;gap:0}
#roster details.agent{border-top:1px solid var(--line)}
#roster details.agent>summary{display:flex;align-items:stretch;gap:10px;padding:8px 0;list-style:none;cursor:pointer;overflow-wrap:anywhere}
#roster details.agent>summary::-webkit-details-marker{display:none}
#roster details.agent>summary small{display:block}
#roster details.agent>summary>div{min-width:0;flex:1}
.ktag{flex:none;display:grid;place-items:center;width:6.6em;white-space:nowrap;overflow-wrap:normal;border-radius:7px;border:1px solid var(--line);background:var(--surface-2);color:var(--muted);font-size:11px;font-weight:650;letter-spacing:.02em}
.ktag.host{color:var(--accent);background:var(--tint)}
#roster .agent-body{padding:2px 0 12px}
#roster .grant{display:flex;flex-wrap:wrap;gap:6px 12px;align-items:center;justify-content:space-between;padding:8px 0;border-top:1px solid var(--line);overflow-wrap:anywhere}
#roster .grant-actions,#roster .agent-actions{display:flex;gap:8px;align-items:center;flex-wrap:wrap}
#roster .agent-actions{margin-top:10px}
#roster .agent-body button,#roster .agent-body .btn{min-height:32px;padding:0 10px;font-size:13px}
#roster details.idle>summary{font-size:13px;color:var(--muted);padding:12px 0;cursor:pointer}
.footnote{margin-top:14px}

/* Activity */
#activity{margin:14px 0}
#activity .tools{display:flex;align-items:center;gap:8px;margin:8px 0}
#activity .tools input[type=search]{min-width:0;flex:1;max-width:410px}
#activity .count{margin-left:auto;font-size:13px;color:var(--muted)}
#activity .chips{display:flex;flex-wrap:wrap;gap:6px;margin:0 0 8px}
#activity .chip{display:inline-flex;align-items:center;gap:6px;padding:3px 10px;border-radius:999px;border:1px solid var(--line);background:var(--surface);color:var(--ink);text-decoration:none;font-size:13px;min-height:28px}
#activity .chip:hover{background:var(--tint)}
#activity details{border-top:1px solid var(--line)}
#activity summary{display:grid;grid-template-columns:72px 145px minmax(0,1fr) minmax(125px,auto);align-items:center;gap:10px;min-height:35px;font-size:14px;padding:3px 0;overflow-wrap:anywhere;list-style:none}
#activity summary::-webkit-details-marker{display:none}
#activity time{font-size:13px;color:var(--muted)}
#activity .agent{text-decoration:none;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
#activity .agent:hover{text-decoration:underline}
#activity .resource{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
#activity .result{text-align:right;font-size:13px;color:var(--muted)}
#activity .result.denied{color:var(--warning)}
#activity .kv{display:grid;grid-template-columns:max-content 1fr;gap:2px 12px;margin:0;padding:4px 12px 10px 237px;font-size:13px;color:var(--muted)}
#activity .kv dt{font-weight:600}
#activity .kv dd{margin:0;font-family:ui-monospace,SFMono-Regular,Menlo,monospace;overflow-wrap:anywhere}

/* Setup */
#setup{margin:10px auto;color:var(--ink)}
#setup .tabs{display:flex;gap:5px;overflow:auto;border-bottom:1px solid var(--line);margin-bottom:6px}
#setup .tabs button{border:0;border-radius:8px 8px 0 0;background:transparent;color:var(--muted);padding:8px 12px;min-height:38px;white-space:nowrap}
#setup .tabs button[aria-selected=true]{color:var(--ink);background:var(--tint);box-shadow:inset 0 -2px var(--accent)}
#setup .head{display:flex;align-items:center;flex-wrap:wrap;gap:10px;margin-bottom:6px}
#setup .head p,#setup .intro{font-style:italic;font-size:13px;color:var(--muted);margin:6px 0;flex:1}
#setup .card{border-top:1px solid var(--line);padding:0}
#setup .card.new-kind{border-top:2px solid var(--strong)}
#setup .card[open]{padding-bottom:10px}
#setup .summary{display:flex;align-items:center;gap:9px;min-width:0;min-height:38px;padding:4px 0;line-height:1.25;cursor:pointer;list-style:none}
#setup .summary::-webkit-details-marker{display:none}
#setup .summary:after{content:'⌄';color:var(--accent);margin-left:4px}
#setup details[open]>.summary:after{content:'⌃'}
#setup .type{display:flex;align-items:center;gap:8px;flex:0 0 106px;font-size:13px;color:var(--muted)}
#setup .kind{width:26px;height:26px;flex:none;padding:5px;background:var(--routine-bg);color:var(--routine-ink);border-radius:8px;fill:none;stroke:currentColor;stroke-width:2;stroke-linecap:round;stroke-linejoin:round}
#setup .desc{flex:1;min-width:0;display:grid;grid-template-columns:minmax(150px,28%) minmax(0,1fr);align-items:center;gap:10px;overflow-wrap:anywhere}
#setup .rid{font-weight:400;color:var(--muted);margin-left:6px;font-size:12.5px}
#setup .readiness{flex:none;width:7.5em;text-align:right}
#setup .readiness.live{color:var(--accent);font-weight:600}
#setup .readiness.warn{color:var(--warning);font-weight:600}
#setup .card-body{padding:4px 0 6px}
#setup label{display:block;font-size:13px;color:var(--muted);margin:9px 0 4px}
#setup label:has(input[type=checkbox]){display:flex;align-items:center;gap:8px;cursor:pointer}
#setup input:not([type=checkbox]),#setup select,#setup textarea{display:block;width:100%;margin-top:4px;background:var(--surface);border:1px solid var(--line);border-radius:8px;padding:8px 10px;min-height:39px}
#setup textarea{font:13px/1.45 ui-monospace,SFMono-Regular,Menlo,monospace;resize:vertical;min-height:120px}
#setup .grid{display:grid;grid-template-columns:1fr 1fr;gap:0 12px}
#setup .actions{display:flex;gap:7px;align-items:center;flex-wrap:wrap;margin:10px 0}
#setup .actions select{width:auto;margin-top:0;min-height:36px;padding:0 10px}
#setup .actions button,#setup .actions .btn{min-height:36px}
#setup .keyline{display:flex;gap:8px;align-items:center;margin:8px 0}
#setup .keyline input{margin:0;min-width:0;flex:1;font:13px ui-monospace,SFMono-Regular,Menlo,monospace}
#setup .keyline button{flex:none}
#setup .device{display:flex;align-items:center;gap:10px;flex-wrap:wrap;padding:10px 0}
#setup .device b{margin-right:auto}
#setup details.add-box{border-top:1px solid var(--line);margin-top:6px}
#setup details.add-box>summary{padding:10px 0;font-weight:600;color:var(--accent);list-style:none}
#setup details.add-box>summary::-webkit-details-marker{display:none}
#setup .hint{margin:6px 0}

/* Confirm dialog */
dialog#confirm-dialog{padding:0;border:1px solid var(--strong);border-radius:12px;background:var(--surface);color:var(--ink);max-width:440px;width:calc(100% - 32px);box-shadow:0 12px 36px rgba(0,0,0,.28)}
dialog#confirm-dialog::backdrop{background:rgba(16,18,27,.55)}
dialog#confirm-dialog article{padding:18px 20px}
dialog#confirm-dialog h3{margin:0 0 8px;font-size:17px}
dialog#confirm-dialog p{margin:0 0 16px;font-size:14px;color:var(--muted)}
dialog#confirm-dialog footer{display:flex;justify-content:flex-end;gap:8px}

/* Auth pages */
.auth-wrap{min-height:90dvh;display:grid;place-items:center;padding:20px 0}
.auth{width:100%;max-width:380px}
.auth-brand{display:flex;align-items:center;gap:10px;margin-bottom:18px;font-size:19px;font-weight:800;letter-spacing:-.5px}
.auth-brand em{color:var(--accent);font-style:normal}
.auth-card{background:var(--surface);border:1px solid var(--strong);border-radius:12px;padding:20px}
.auth-card h1{font-size:22px;margin:0 0 6px;letter-spacing:-.4px}
.auth-card p{margin:0 0 14px;color:var(--muted);font-size:14px}
.auth-card label{display:block;font-size:13px;color:var(--muted);margin-bottom:12px}
.auth-card input{display:block;width:100%;margin-top:5px;min-height:42px;background:var(--bg)}
.auth-card button{display:block;width:100%;min-height:42px;margin-top:6px}

/* Front page (Markdown) */
.front{max-width:720px;margin:0 auto;padding:22px 0 44px}
.front>header{display:flex;align-items:center;justify-content:space-between;flex-wrap:wrap;gap:12px;padding-bottom:12px;margin-bottom:18px;border-bottom:1px solid var(--line)}
.front .auth-brand{margin:0;font-size:17px}
.front-intro{max-width:60ch;margin:18px auto 22px;text-align:center;line-height:1.55;text-wrap:balance}
.front-intro h1{display:none}
.front-intro p{margin:0}
.front-intro p+p{margin-top:6px;color:var(--muted);font-size:14px}
.front-nav{display:flex;align-items:center;gap:12px}
.front-nav>a:not(.btn){font-size:13px;color:var(--muted);text-decoration:none}
.front-nav>a:not(.btn):hover{color:var(--accent)}
.front canvas{display:block;width:100%;height:auto;image-rendering:pixelated;background:#060315;border-radius:10px;border:1px solid var(--line);box-shadow:0 10px 40px -12px var(--accent)}
.front .scene{position:relative}
.front .moon{position:absolute;left:59%;top:18%;width:8%;height:14%;border-radius:50%}
.front .clay .moon{top:11%}
.front .toggles{display:flex;flex-wrap:wrap;gap:4px 16px;margin-top:8px;font-size:14px}
.front .toggles a{padding:6px 0;scroll-margin-top:100vh}
.front .toggles a:first-child{margin-right:auto}
.front .toggles a:target,.front .toggles:not(:has(:target)) #taffy{font-weight:700;text-decoration:underline}
.front .clay canvas{aspect-ratio:8/5;image-rendering:auto}
.front .clay p{position:absolute;inset:0;display:grid;place-items:center;margin:0;color:#fff7c6;pointer-events:none}
.front .mode{display:grid;place-items:center;width:36px;height:36px;padding:0;border:1px solid var(--line);border-radius:8px;background:none;color:var(--text,inherit);font-size:20px;line-height:1;cursor:pointer}
.front .mode::before{content:'\u25D1'}
:root[data-theme=light] .mode::before{content:'\u2600'}
:root[data-theme=dark] .mode::before{content:'\u263E'}
.front .mode:hover{color:var(--accent)}
.front button{border:0;min-height:36px;padding:0 8px;color:var(--accent);font-size:13px;font-weight:600}
.agent-guide{border-block:1px solid var(--line);padding:6px 0}
.agent-guide button{float:right}
.agent-guide summary{min-height:36px;line-height:36px;font-weight:650;width:fit-content}
.agent-guide summary::marker{color:var(--accent)}
.doc{clear:both;font-size:15px;line-height:1.6;overflow-wrap:anywhere;padding:8px 0}
.doc h2{font-size:18px;letter-spacing:-.3px;margin:1.5em 0 .5em;color:var(--accent)}
.doc p,.doc ul{margin:.8em 0}
.doc li+li{margin-top:.45em}
.doc ul{padding-left:20px}
.doc pre{padding:12px 14px;background:var(--surface-2);border-radius:8px;white-space:pre-wrap;line-height:1.5}
.doc pre:has(button)::before{content:'Shell';color:var(--muted);font:600 12px/36px system-ui}
.doc pre code{display:block;clear:both}
.hljs-comment{color:var(--muted);font-style:italic}
.hljs-string,.hljs-attr{color:light-dark(#1b7a46,#7fdca8)}
.hljs-built_in,.hljs-keyword,.hljs-literal{color:var(--accent)}
.hljs-number,.hljs-variable,.hljs-meta{color:light-dark(#834600,#ffcf90)}
.doc :not(pre)>code{color:color-mix(in srgb,var(--accent) 40%,var(--ink))}
.doc>a,.doc summary{font-size:14px;color:var(--accent);line-height:36px}
.doc summary{font-weight:550}
.doc table{width:100%;border-collapse:collapse;font-size:14px;line-height:1.5}
.doc th,.doc td{text-align:left;padding:10px 8px;border-bottom:1px solid var(--line);vertical-align:top}
.doc th{color:var(--muted);font-weight:600;font-size:13px}
.doc td:first-child{width:23%;font-weight:600}
.doc td:nth-child(2){width:25%}
@media(max-width:640px){
 .doc table,.doc tbody,.doc td{display:block}
 .doc thead{display:none}
 .doc tr{display:grid;gap:4px;padding:12px 0;border-bottom:1px solid var(--line)}
 .doc tr td{width:100%;border:0;padding:0}
 .doc td:first-child{font-size:15px}
 .doc td:nth-child(2)::before{content:'Grant · ';color:var(--muted);font-size:13px}
}
@media(max-width:450px){
 .front>header,.front-nav,.front .auth-brand{gap:6px}
 .front .auth-brand{font-size:15px}
 .front .btn{padding:0 8px;font-size:14px}
 .front .logo{display:none}
 .agent-guide summary{font-size:14px}
 .agent-guide>button{padding:0 2px;font-size:12px}
}

/* Browser live view */
.browser-view{padding:18px 0}
.browser-view h1{font-size:20px;margin:0 0 6px}
.browser-view canvas{display:block;width:100%;aspect-ratio:16/9;border:1px solid var(--line);border-radius:8px;background:var(--surface-2);margin-top:12px}

@media(max-width:960px){
 .row>div,.group summary>div{display:flex;flex-wrap:wrap;gap:1px 8px;align-items:baseline}
 .permission>label{min-height:43px}
 .group[open] summary small:last-child{display:none}
 .group summary small:last-child{width:100%}
}
@media(max-width:780px){
 body{padding:0 16px calc(48px + env(safe-area-inset-bottom));font-size:16px}
 body>header{gap:15px;height:52px;font-size:14px}
 body>header nav{gap:15px}
 .brand strong{display:none}
 .logo{height:29px;width:29px;padding:6px;border-radius:8px}
 button,select,.btn{min-height:44px}
 #queue{margin:10px -6px}
 #queue section{padding:10px;border-left:3px solid var(--accent);scroll-margin-top:56px}
 #queue section>form{display:block}
 #queue .intro{padding:0;border:none;margin-bottom:6px}
 #queue .intro:before{display:none}
 #queue .intro>small.age{top:4px}
 #queue .intro h1{padding-right:58px;font-size:20px}
 #queue .intro p{margin:5px 0 7px;font-size:15px;line-height:1.35}
 #queue .intro i{font-size:13px;margin:0}
 #queue .intro .identity,#queue .intro .held{line-height:1.3}
 #queue .intro .held{font-size:12.5px;margin-bottom:7px}
 .held br{display:none}
 .held b:after{content:' · '}
 .requested{border-top:1px solid var(--line)}
 .row,.group summary{min-height:43px;padding:3px 0}
 #queue .permission small{font-size:13px}
 #queue footer{gap:7px;margin-top:10px}
 #queue footer .spacer{display:none}
 #queue footer button,#queue footer select{padding:0 9px}
 #queue footer button.allow{flex:1;min-width:0}
 #queue footer select{max-width:34%}
}
@media(max-width:760px){
 #activity{margin:8px 0}
 #activity .tools{flex-wrap:wrap;gap:6px}
 #activity .count{width:100%;margin-left:0}
 #activity select{padding:0 6px}
 #activity summary{grid-template-columns:64px 1fr auto;gap:1px 7px;padding:4px 0;min-height:44px}
 #activity .resource{grid-row:2;grid-column:1/-1;white-space:normal}
 #activity .kv{padding-left:0}
 #activity .result{max-width:130px}
 #activity .agent{font-size:13px}
}
@media(max-width:670px){
 #setup .type{flex:0 0 50px;flex-direction:column;gap:1px;font-size:12px}
 #setup .type svg{width:22px;height:22px;padding:3px}
 #setup .summary{gap:6px;min-height:44px}
 #setup .readiness{width:auto}
 #setup .desc{display:block}
 #setup .desc small{display:block}
 #setup .tabs{justify-content:space-between;gap:0}
 #setup .tabs button{font-size:13px;padding:6px 4px}
 #setup .grid{grid-template-columns:1fr}
 #setup .keyline{flex-wrap:wrap}
 #setup .keyline input{flex:1 1 100%}
}
@media(max-width:355px){body>header,body>header nav{gap:8px}}
@media(prefers-reduced-motion:reduce){*,*::before,*::after{transition-duration:.01ms!important;animation-duration:.01ms!important}}
`

export const icons: Record<string, [icon: string, hue: number, label?: string]> = {
  brand: ['key-round', 264],
  http: ['server', 225, 'Service (read)'],
  'http-rw': ['server-cog', 264, 'Service (read/write)'],
  service: ['server', 225, 'Service (read)'],
  'service-rw': ['server-cog', 264, 'Service (read/write)'],
  secret: ['key-round', 68, 'Secret'],
  site: ['globe', 225, 'Website'],
  folder: ['folder', 225, 'Folder (read-only)'],
  'folder-rw': ['folder-pen', 264, 'Folder (read/write)'],
  mcp: ['wrench', 225, 'In-sandbox MCP'],
  ext: ['puzzle', 225, 'Pi extension'],
  group: ['layers', 225, 'Access list'],
  host: ['shield-check', 68, 'Bottle host'],
  ssh: ['terminal', 68, 'SSH'],
  browser: ['app-window', 264, 'Browser'],
}

const glyph = (kind: string, cls = 'ic', title?: string) =>
  html`<svg class="${cls}" ${raw(title ? `role="img" aria-label="${String(html`${title}`)}"` : 'aria-hidden="true"')}>${title ? html`<title>${title}</title>` : ''}<use href="/admin/assets/icons.svg#i-${icons[kind] ? kind : 'service'}"></use></svg>`

const themeHeadScript = `try{const t=localStorage.getItem('speaker-theme');if(t==='light'||t==='dark'){document.documentElement.style.colorScheme=t;document.documentElement.dataset.theme=t}}catch{}`
const modeButton = `<button class="mode" type="button" onclick="(function(b){var r=document.documentElement,c=localStorage.getItem('speaker-theme'),n={light:'dark',dark:'auto'}[c]||'light';n=='auto'?(localStorage.removeItem('speaker-theme'),r.style.colorScheme='',delete r.dataset.theme):(localStorage.setItem('speaker-theme',n),r.style.colorScheme=r.dataset.theme=n);b.title='Colour mode: '+n})(this)" title="Colour mode: click to cycle auto, light, dark" aria-label="Colour mode: cycle auto, light, dark"></button>`

const pageScript = `const units = [['d', 86400], ['h', 3600], ['m', 60]]
Idiomorph.defaults.callbacks.beforeAttributeUpdated = (name) => name !== 'open'
Idiomorph.defaults.callbacks.beforeNodeMorphed = (old, next) =>
  !old.hasAttribute?.('data-card-version') || old.dataset.cardVersion !== next.getAttribute?.('data-card-version')

const systemDark = matchMedia('(prefers-color-scheme: dark)')
const syncTheme = () => {
  const btn = document.getElementById('theme')
  if (!btn) return
  let saved = null
  try { saved = localStorage.getItem('speaker-theme') } catch {}
  const dark = (saved === 'light' || saved === 'dark' ? saved : systemDark.matches ? 'dark' : 'light') === 'dark'
  const sun = document.getElementById('sun'), moon = document.getElementById('moon')
  if (sun) sun.style.display = dark ? '' : 'none'
  if (moon) moon.style.display = dark ? 'none' : ''
  const target = dark ? 'light' : 'dark'
  btn.title = 'Switch to ' + target + ' mode'
  btn.setAttribute('aria-label', btn.title)
  btn.dataset.nextTheme = target
}
systemDark.addEventListener('change', syncTheme)

const secretFieldsFor = (cfg, rules) => {
  if (!cfg || typeof cfg !== 'object') return ['token', 'value']
  const byKind = rules?.[cfg.kind]
  if (!byKind) return []
  return byKind[cfg.auth?.type] ?? byKind['*'] ?? []
}
const syncAddSecrets = (form) => {
  if (!form) return
  let fields = ['token', 'value']
  try { fields = secretFieldsFor(JSON.parse(form.elements.config.value), JSON.parse(form.dataset.secretRules || '{}')) } catch {}
  form.querySelectorAll('[data-secret-field]').forEach((el) => { el.hidden = !fields.includes(el.dataset.secretField) })
}
const syncHeaderField = () => {
  const root = document.querySelector('[data-root]')
  if (root) root.hidden = document.querySelector('[name=account]')?.value.trim() !== 'root'
  syncAddSecrets(document.querySelector('form[data-add-resource]'))
}

const setupTabIds = ['setup-resources', 'groups', 'hosts', 'setup-password']
const syncSetupTabs = () => {
  const root = document.getElementById('setup')
  if (!root) return
  const h = decodeURIComponent(location.hash.slice(1))
  const active = setupTabIds.includes(h) ? h : 'setup-resources'
  for (const id of setupTabIds) {
    const panel = document.getElementById(id)
    const tab = root.querySelector('[data-setup-tab="' + id + '"]')
    if (panel) panel.hidden = id !== active
    if (tab) tab.setAttribute('aria-selected', String(id === active))
  }
}

const reveal = () => {
  syncSetupTabs()
  const target = document.getElementById(decodeURIComponent(location.hash.slice(1)))
  if (!target || setupTabIds.includes(target.id)) return
  for (let d = target.closest('details'); d; d = d.parentElement?.closest('details')) d.open = true
  target.scrollIntoView()
}

const syncCard = (form) => {
  const boxes = [...form.querySelectorAll('[data-perm-toggle]')]
  for (const cb of boxes) {
    for (const h of cb.closest('.permission').querySelectorAll('input[type=hidden][name=items]')) h.disabled = !cb.checked
  }
  const b = form.querySelector('button[data-sync]')
  if (b) {
    const n = boxes.filter((c) => c.checked).length
    const count = n === boxes.length ? '' : n + ' of ' + boxes.length + ' '
    const d = form.elements.duration?.value ?? ''
    b.disabled = n === 0
    b.textContent = n ? 'Allow ' + count + (d === 'permanent' ? 'until revoked' : 'for ' + d) : 'Select access'
  }
  for (const rem of form.querySelectorAll('article[data-reminder]')) {
    const kind = rem.dataset.reminder
    rem.hidden = !boxes.some((c) => c.checked && c.closest('.permission')?.dataset.kinds?.split(' ').includes(kind))
  }
}

const tick = () => {
  document.querySelectorAll('time[data-local]').forEach((t) => {
    const at = new Date(t.dateTime)
    const full = at.toLocaleString([], { dateStyle: 'medium', timeStyle: 'medium' })
    const secs = Math.round((at - Date.now()) / 1000)
    const [unit, size] = units.find(([, size]) => Math.abs(secs) >= size) ?? []
    const clock = at.toLocaleTimeString([], { hourCycle: 'h23', hour: '2-digit', minute: '2-digit', second: '2-digit' })
    const day = at.toDateString() === new Date().toDateString() ? '' : at.toLocaleDateString([], { day: 'numeric', month: 'short' }) + ' '
    t.textContent = 'rel' in t.dataset
      ? (unit ? Math.trunc(Math.abs(secs) / size) + unit + (secs < 0 ? ' ago' : '') : secs < 0 ? 'just now' : '<1m')
      : 'short' in t.dataset ? day + clock : full
    if ('rel' in t.dataset || 'short' in t.dataset) t.title = (t.dataset.rel ?? '') + full
  })
  document.querySelectorAll('#queue form').forEach(syncCard)
  const pending = document.getElementById('agents')?.dataset.pending
  const badge = document.getElementById('nav-count')
  if (badge && pending !== undefined) { badge.textContent = pending; badge.hidden = pending === '0' }
  if (pending !== undefined) document.title = (pending === '0' ? '' : '(' + pending + ') ') + document.title.replace(/^(\\(\\d+\\) )+/, '')
  syncHeaderField()
  syncTheme()
}

let pendingConfirm = null
document.addEventListener('change', (e) => {
  if (e.target.matches('[data-perm-toggle],[name=duration]')) {
    const form = e.target.closest('form')
    if (form) syncCard(form)
  }
  if (e.target.matches('[data-preset-picker]')) {
    const opt = e.target.selectedOptions[0], form = e.target.closest('form')
    if (opt && form) {
      if (opt.value) form.elements.id.value = opt.value
      if (opt.dataset.config) form.elements.config.value = opt.dataset.config
      syncAddSecrets(form)
    }
  }
  if (e.target.matches('[name=account]')) syncHeaderField()
})
document.addEventListener('click', (e) => {
  const themeBtn = e.target.closest('#theme')
  if (themeBtn) {
    const next = themeBtn.dataset.nextTheme || 'dark'
    try { localStorage.setItem('speaker-theme', next) } catch {}
    document.documentElement.style.colorScheme = next
    syncTheme()
    return
  }
  const tab = e.target.closest('[data-setup-tab]')
  if (tab) {
    history.replaceState(null, '', '#' + tab.dataset.setupTab)
    syncSetupTabs()
    return
  }
  if (e.target.matches('[data-copy]')) {
    const b = e.target
    b.closest('.keyline').querySelector('input').select()
    const done = () => { const was = b.textContent; b.textContent = 'Copied'; setTimeout(() => { b.textContent = was }, 1500) }
    if (navigator.clipboard) navigator.clipboard.writeText(b.dataset.copy).then(done, () => {})
  }
  const dlg = document.getElementById('confirm-dialog')
  if (!dlg) return
  if (e.target.matches('[data-no]') || e.target === dlg) { pendingConfirm = null; dlg.close() }
  if (e.target.matches('[data-yes]')) { const run = pendingConfirm; pendingConfirm = null; dlg.close(); if (run) run(true) }
})
document.addEventListener('htmx:confirm', (e) => {
  const dlg = document.getElementById('confirm-dialog')
  if (!dlg || !e.detail.question) return
  e.preventDefault()
  const btn = e.detail.elt.querySelector('button:not([type=button])')
  const action = btn?.getAttribute('aria-label') || btn?.textContent?.trim() || 'Confirm'
  const [ask, ...rest] = e.detail.question.split('? ')
  document.getElementById('confirm-title').textContent = rest.length ? ask + '?' : action
  document.getElementById('confirm-body').textContent = rest.length ? rest.join('? ') : e.detail.question
  document.getElementById('confirm-yes').textContent = action
  pendingConfirm = e.detail.issueRequest
  dlg.showModal()
})

const say = (text, bad) => {
  const live = document.getElementById('live-status')
  if (!live) return
  live.hidden = !bad
  if (bad) live.textContent = text
}
document.addEventListener('htmx:afterRequest', (e) => {
  if (e.detail.elt?.id === 'agents' || !e.detail.xhr.status) say(e.detail.successful ? '' : 'Offline', !e.detail.successful)
})
document.addEventListener('htmx:beforeSwap', (e) => {
  const { xhr, target } = e.detail
  if (xhr.status < 400 || target?.id !== 'agents') return
  e.detail.shouldSwap = false
  const error = e.detail.requestConfig?.elt?.querySelector('[data-decision-error]')
  if (error && xhr.status === 502) {
    error.textContent = xhr.responseText
    error.hidden = false
  } else say(xhr.responseText.trim().slice(0, 100) || 'Request failed', true)
})
document.addEventListener('input', (e) => {
  if (e.target.matches('form[data-add-resource] [name=config]')) syncAddSecrets(e.target.form)
})
document.addEventListener('htmx:afterSwap', () => { tick(); syncSetupTabs() })
const b64 = (s) => Uint8Array.from(atob((s + '='.repeat((4 - s.length % 4) % 4)).replace(/-/g, '+').replace(/_/g, '/')), (c) => c.charCodeAt(0))
document.addEventListener('htmx:sseOpen', () => say('', false))
document.addEventListener('htmx:sseError', () => say('Offline', true))

const syncPush = async () => {
  const btn = document.querySelector('[data-push-toggle]')
  const note = document.getElementById('push-status')
  if (!btn || !note) return
  if (!('serviceWorker' in navigator) || !('PushManager' in window)) {
    btn.disabled = true
    note.textContent = 'Unavailable here (on iOS, use Share -> Add to Home Screen over HTTPS first).'
    return
  }
  const reg = await navigator.serviceWorker.register('/admin/sw.js', { scope: '/admin' }).catch(() => null)
  const sub = await reg?.pushManager.getSubscription()
  btn.textContent = sub ? 'Turn off' : 'Turn on'
  btn.setAttribute('aria-pressed', String(Boolean(sub)))
  note.textContent = sub ? 'Enabled on this device.' : 'Off on this device.'
  const test = document.querySelector('[data-push-test]')
  if (test) test.hidden = !sub
}
document.addEventListener('click', async (e) => {
  if (e.target.matches('[data-push-test]')) {
    const btn = e.target
    const note = document.getElementById('push-status')
    btn.disabled = true
    try {
      const res = await fetch('/admin/push/test', { method: 'POST' })
      if (!res.ok) throw new Error((await res.text()).trim() || 'Test push failed')
      if (note) note.textContent = 'Test push sent.'
    } catch (err) {
      if (note) note.textContent = err.message || 'Test push failed'
    } finally {
      btn.disabled = false
    }
    return
  }
  if (!e.target.matches('[data-push-toggle]')) return
  const btn = e.target
  const note = document.getElementById('push-status')
  btn.disabled = true
  try {
    const reg = await navigator.serviceWorker.register('/admin/sw.js', { scope: '/admin' })
    const existing = await reg.pushManager.getSubscription()
    if (existing) {
      await fetch('/admin/push/unsubscribe', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ endpoint: existing.endpoint }) })
      await existing.unsubscribe()
    } else {
      const perm = await Notification.requestPermission()
      if (perm !== 'granted') throw new Error('Notification permission denied')
      const { publicKey } = await (await fetch('/admin/push/key')).json()
      const sub = await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: b64(publicKey) })
      const res = await fetch('/admin/push/subscribe', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(sub.toJSON()) })
      if (!res.ok) throw new Error('Could not save subscription')
    }
    await syncPush()
  } catch (err) {
    if (note) note.textContent = err.message || 'Push setup failed'
  } finally {
    btn.disabled = false
  }
})
document.addEventListener('DOMContentLoaded', () => { tick(); reveal(); syncPush() })
document.addEventListener('htmx:afterSettle', () => { tick(); syncPush(); syncSetupTabs() })
addEventListener('hashchange', reveal)
setInterval(tick, 60_000)`

const htmxConfig = JSON.stringify({
  includeIndicatorStyles: false,
  allowEval: false,
  allowScriptTags: false,
  responseHandling: [
    { code: '204', swap: false },
    { code: '.*', swap: true },
  ],
})

const head = (nonce = '', pending = 0) =>
  html`<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover"><meta name="color-scheme" content="light dark"><meta name="apple-mobile-web-app-capable" content="yes"><meta name="apple-mobile-web-app-status-bar-style" content="default"><meta name="htmx-config" content="${htmxConfig}"><title>${pending ? `(${pending}) ` : ''}Speaker for the creds</title><link rel="manifest" href="/admin/manifest.json"><link rel="apple-touch-icon" href="/admin/assets/icon.svg"><style>${raw(css)}</style><script nonce="${nonce}">${raw(themeHeadScript)}</script><script src="/admin/assets/htmx.js"></script><script src="/admin/assets/idiomorph.js"></script><script src="/admin/assets/sse.js"></script><script nonce="${nonce}">${raw(pageScript)}</script></head>`

const sections = [
  ['agents', 'Agents', '/admin'],
  ['log', 'Activity', '/admin/log'],
  ['setup', 'Setup', '/admin/setup'],
] as const
type Section = (typeof sections)[number][0]

const logo = html`<span class="logo" aria-hidden="true">${glyph('brand')}</span>`
const themeButton = html`<button type="button" id="theme" aria-label="Change theme"><svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"><g id="sun"><circle cx="12" cy="12" r="4"/><path d="M12 2v2m0 16v2M2 12h2m16 0h2M5 5l1.5 1.5m11 11L19 19M5 19l1.5-1.5m11-11L19 5"/></g><path id="moon" d="M21 13A9 9 0 1 1 11 3a7 7 0 0 0 10 10Z"/></svg></button>`
const confirmDialog = html`<dialog id="confirm-dialog" aria-labelledby="confirm-title" aria-describedby="confirm-body"><article><h3 id="confirm-title">Confirm</h3><p id="confirm-body"></p><footer><button type="button" data-no>Keep</button><button type="button" class="danger" id="confirm-yes" data-yes>Confirm</button></footer></article></dialog>`

export const layout = (nonce: string | undefined, section: Section, body: Html | string, pending = 0) =>
  html`${head(nonce, pending)}<body hx-boost="true" hx-ext="morph,sse" sse-connect="/admin/events"><header><a class="brand" href="/admin">${logo}<strong>Speaker for the <em>creds</em></strong></a><nav aria-label="Sections">${sections.map(
    ([id, label, href]) =>
      html`<a href="${href}" ${raw(id === section ? 'aria-current="page"' : '')}>${label}${id === 'agents' ? html`<span class="count" id="nav-count" ${raw(pending ? '' : 'hidden')}>${pending}</span>` : ''}</a>`,
  )}</nav><div class="header-right"><span id="live-status" role="status" hidden></span>${themeButton}</div></header><main>${typeof body === 'string' ? raw(body) : body}</main>${confirmDialog}</body></html>`

const authPage = (
  nonce: string | undefined,
  heading: string,
  intro: string,
  fields: Html,
  buttonLabel: string,
  action: string,
  exposed: boolean,
  moved?: string,
  error?: string,
) =>
  html`<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover"><meta name="color-scheme" content="light dark"><title>Speaker for the creds</title><style>${raw(css)}</style><script nonce="${nonce ?? ''}">${raw(themeHeadScript)}</script></head><body><main class="auth-wrap"><div class="auth"><div class="auth-brand">${logo}<span>Speaker for the <em>creds</em></span></div><section class="auth-card"><h1>${heading}</h1><p>${intro}</p>${exposed ? html`<p class="warn" role="note">This page uses plain HTTP, so your password crosses the network unencrypted.</p>` : ''}${moved ? html`<p class="warn" role="note">Open speaker at ${moved}, or set PUBLIC_URL to this address and restart; signing in from here will be refused.</p>` : ''}${error ? html`<p class="warn" role="alert">${error}</p>` : ''}<form method="post" action="${action}">${fields}<button class="primary">${buttonLabel}</button></form></section></div></main></body></html>`

const password = (name: string, label: string, autocomplete: string) =>
  html`<label>${label}<input name="${name}" type="password" autocomplete="${autocomplete}" required></label>`

// Public visitors may need to sign in before they can load /admin/assets.
const frontIcon = readFileSync(new URL(import.meta.resolve('lucide-static/icons/key-round.svg')), 'utf8')
const castleArt = readFileSync(new URL('./castle.png', import.meta.url), 'base64')

function guideControls() {
  const guide = document.querySelector('.agent-guide')!
  if (!navigator.clipboard) return
  const copy = (parent: Element, label: string, text: string) => {
    const button = document.createElement('button')
    button.textContent = label
    button.setAttribute('aria-live', 'polite')
    button.onclick = async () => {
      try {
        await navigator.clipboard.writeText(text)
        button.textContent = 'Copied'
      } catch {
        button.textContent = 'Copy failed'
      }
      setTimeout(() => (button.textContent = label), 1800)
    }
    parent.prepend(button)
  }
  copy(
    guide,
    'Copy agent prompt',
    'Use speaker-creds for temporary access. Fetch ' + location.origin + '/ and follow the agent instructions there.',
  )
  const source = guide.querySelector('template')!
  copy(guide.querySelector('article')!, 'Copy Markdown', source.content.textContent!)
  for (const code of guide.querySelectorAll('pre code')) copy(code.parentElement!, 'Copy', code.textContent!)
}

const sceneLabel =
  'The Speaker keeps the original keys. A little tracked droid receives a temporary key that lights just one castle door.'
// Links that switch castle, and pick by #hash how the key is copied. A picked link is the page's :target.
const castleToggles = (inClay: boolean) =>
  html`<nav class="toggles" aria-label="Animation"><a href="${inClay ? '/' : '/_speaker/clay'}" onclick="this.hash=location.hash">${inClay ? 'See it in pixels' : 'See it in clay'}</a>${['taffy', 'shadow', 'wax', 'bud', 'match'].map((style) => html`<a id="${style}" href="#${style}">${style}</a>`)}</nav>`
const pixelScene = html`<div class="scene"><canvas width="240" height="150" data-art="data:image/png;base64,${castleArt}" role="img" aria-label="${sceneLabel}"></canvas><a class="moon" href="/_speaker/clay" onclick="this.hash=location.hash" aria-label="The moon"></a></div>${castleToggles(false)}<script>(${raw(castle.toString())})(${raw(beats.toString())}, ${raw(JSON.stringify(story))})</script>`

// The easter egg behind the moon: the same story in clay (github.com/fournarin/claymation). Its moon leads back.
export const clayFiles = '/_speaker/clay/files'
const clayScene = html`<div class="scene clay"><canvas role="img" aria-label="${sceneLabel}"></canvas><p>Rolling out the clay…</p><a class="moon" href="/" onclick="this.hash=location.hash" aria-label="The moon"></a></div>${castleToggles(true)}<script type="importmap">${raw(JSON.stringify({ imports: { three: `${clayFiles}/three/build/three.module.js`, 'three/addons/': `${clayFiles}/three/examples/jsm/`, 'claymation/mount': `${clayFiles}/claymation/skills/claymation/assets/stage/stage.js` } }))}</script><script type="module">import { mountStage } from 'claymation/mount'
const [canvas, note] = document.querySelector('.clay').children
mountStage({ canvas, note, params: new URLSearchParams(location.search), scene: { meta: ${raw(JSON.stringify(clayMeta))}, build: (ctx) => (${raw(clay.toString())})(ctx, ${raw(beats.toString())}) } }).catch((error) => { note.textContent = 'The clay needs WebGL to set.'; throw error })</script>`

export const frontPage = (help: string, inClay = false) => {
  const clean = help.replace(/^---\n[\s\S]*?\n---\n/, '')
  const split = clean.indexOf('\n---\n')
  const introMd = split === -1 ? '' : clean.slice(0, split)
  const agentMd = (split === -1 ? clean : clean.slice(split + 5)).replace(
    /^\*No POSIX shell\?\* (.+)$/m,
    '<details><summary>Enroll without a POSIX shell</summary>\n\n$1\n\n</details>',
  )
  return html`<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="color-scheme" content="light dark"><title>Speaker for the creds</title><style>${raw(css)}</style><script>${raw(themeHeadScript)}</script></head><body><main class="front"><header><div class="auth-brand"><span class="logo" aria-hidden="true">${raw(frontIcon)}</span><span>Speaker for the <em>creds</em></span></div><div class="front-nav">${raw(modeButton)}<a href="https://github.com/kinchahoy/speaker-for-the-creds" rel="noopener" aria-label="Source on GitHub" title="Source on GitHub" class="gh"><svg viewBox="0 0 16 16" width="22" height="22" fill="currentColor" aria-hidden="true"><path d="M8 0c4.42 0 8 3.58 8 8a8.013 8.013 0 0 1-5.45 7.59c-.4.08-.55-.17-.55-.38 0-.27.01-1.13.01-2.2 0-.75-.25-1.23-.54-1.48 1.78-.2 3.65-.88 3.65-3.95 0-.88-.31-1.59-.82-2.15.08-.2.36-1.02-.08-2.12 0 0-.67-.22-2.2.82-.64-.18-1.32-.27-2-.27-.68 0-1.36.09-2 .27-1.53-1.03-2.2-.82-2.2-.82-.44 1.1-.16 1.92-.08 2.12-.51.56-.82 1.28-.82 2.15 0 3.06 1.86 3.75 3.64 3.95-.23.2-.44.55-.51 1.07-.46.21-1.61.55-2.33-.66-.15-.24-.6-.83-1.23-.82-.67.01-.27.38.01.53.34.19.73.9.82 1.13.16.45.68 1.31 2.69.94 0 .67.01 1.3.01 1.49 0 .21-.15.45-.55.38A7.995 7.995 0 0 1 0 8c0-4.42 3.58-8 8-8Z"/></svg></a><a href="/admin" class="btn primary">Sign in →</a></div></header>${inClay ? clayScene : pixelScene}${introMd ? html`<section class="front-intro">${raw(marked.parse(introMd, { async: false }))}<p>Sign in above to manage access. Agents follow the instructions below.</p></section>` : ''}<section class="agent-guide"><details><summary>Agent instructions</summary><article class="doc"><a href="/_speaker/help">View Markdown</a>${raw(marked.parse(agentMd, { async: false }))}</article></details><template>${help}</template></section><script>(${raw(guideControls.toString())})()</script></main></body></html>`
}

export const signInPage = (
  nonce: string | undefined,
  exposed: boolean,
  moved?: string,
  error?: string,
  request?: string,
) =>
  authPage(
    nonce,
    'Admin sign-in',
    'Signing in unlocks the keys speaker stores.',
    password('password', 'Owner password', 'current-password'),
    'Sign in',
    request ? `/admin/signin?request=${request}` : '/admin/signin',
    exposed,
    moved,
    error,
  )

export const setPasswordPage = (
  nonce: string | undefined,
  exposed: boolean,
  moved?: string,
  error?: string,
  request?: string,
) =>
  authPage(
    nonce,
    'Set the owner password',
    'It protects every key speaker stores, and the owner signs in with it after each restart. Use at least 8 characters.',
    html`${password('password', 'Owner password', 'new-password')}${password('confirm', 'Repeat the password', 'new-password')}`,
    'Set password',
    request ? `/admin/setup?request=${request}` : '/admin/setup',
    exposed,
    moved,
    error,
  )

const labels: Record<string, string> = {
  permanent: 'Until revoked',
}
const hidden = (name: string, value: string) => html`<input name="${name}" type="hidden" value="${value}">`
const input = (name: string, label: string, type = 'text', value = '') =>
  html`<label>${label}<input name="${name}" type="${type}" value="${value}"></label>`
const area = (name: string, label: string, value = '', rows = 4) =>
  html`<label>${label}<textarea name="${name}" rows="${rows}">${value}</textarea></label>`
const postBtn = (action: string, fields: Html | Html[] | string, label: string, confirm = '', cls = '') =>
  html`<form class="inline" method="post" action="${action}" ${raw(confirm ? `hx-confirm="${String(html`${confirm}`)}"` : '')}>${fields}<button ${raw(cls ? `class="${cls}"` : '')}>${label}</button></form>`

const time = (ms: number) => new Date(ms).toISOString().replace('T', ' ').slice(0, 16)
const local = (ms: number, rel?: string, short?: '') =>
  html`<time datetime="${new Date(ms).toISOString()}" data-local ${raw(rel !== undefined ? `data-rel="${rel}"` : short === undefined ? '' : `data-short="${short}"`)}>${time(ms)} UTC</time>`
const registered = (h: { source: string; registeredAt: number }) =>
  html`from ${h.source} · registered ${local(h.registeredAt)}`
const empty = (text: string) => html`<p class="muted">${text}</p>`

type Card = View['cards'][number]
type CardItem = Card['items'][number]
type Grant = View['grants'][number]

const tierRank: Record<Tier, number> = { routine: 0, notable: 1, sensitive: 2 }
const tierLabel: Record<Tier, string> = { routine: 'Routine', notable: 'Notable', sensitive: 'Sensitive' }
const scopeNames: Record<string, string> = { repo: 'repository', argv: 'command', subpath: 'subfolder' }

const enforcing = {
  sent: ['not confirmed', 'Approved, applying'],
  'host-offline': ['offline', 'Host unavailable; enforcement unconfirmed'],
} as const

const span = (ms: number) =>
  ms % 86_400_000 === 0
    ? `${ms / 86_400_000}d`
    : ms % 3_600_000 === 0
      ? `${ms / 3_600_000}h`
      : `${Math.round(ms / 60_000)}m`
const addr = (url: string) => url.replace(/^https?:\/\//, '').replace(/\/$/, '')
const fmtVal = (v: string | string[]) => (Array.isArray(v) ? v.join(' ') : v)

export const chipLabel = (grant: GrantSpec) => {
  const target = grant.params[singletonParam[grant.resource]]
  if (typeof target !== 'string') return grant.resource
  return grant.resource === 'site' ? target.replace(/^\*\./, '') : target
}

const itemIcon = (kind: string, action: string) =>
  (kind === 'http' || kind === 'folder') && action === 'write' ? `${kind}-rw` : kind

const resourceTitle = (item: Pick<CardItem, 'kind' | 'title' | 'grant'>) => {
  if (item.kind === 'site') return 'Web'
  if (item.kind === 'ext') return 'Extensions'
  if (item.kind === 'mcp') return 'MCP'
  if (item.kind === 'host') return 'Bottle host'
  return item.title || item.grant.resource
}

const opLabel = (items: readonly CardItem[]) => {
  const kind = items[0].kind
  if (kind === 'site') return items.length > 1 ? `${items.length} sites` : 'Connect'
  if (kind === 'browser') return 'Browser'
  if (kind === 'ssh') return 'Run'
  if (kind === 'secret') return 'Secret'
  if (kind === 'host') return 'Register'
  if (kind === 'ext' || kind === 'mcp') return 'Use'
  return items.some((i) => i.grant.action === 'write' || !i.readOnly) ? 'Read & write' : 'Read only'
}

const itemScope = (i: CardItem): { preview: string; detail: string; unscoped: boolean } => {
  if (i.kind === 'site') {
    const host = String(i.grant.params.host ?? chipLabel(i.grant))
    return { preview: host, detail: host, unscoped: host.startsWith('*.') }
  }
  if (i.kind === 'ext' || i.kind === 'mcp' || i.kind === 'host') {
    const label = chipLabel(i.grant)
    return {
      preview: label,
      detail: i.summary && i.summary !== label ? `${label} · ${i.summary}` : label,
      unscoped: false,
    }
  }
  if (i.kind === 'ssh') {
    const argv = i.grant.params.argv
    if (Array.isArray(argv)) {
      const cmd = `Only ${argv.join(' ')}`
      return { preview: `${i.summary} · ${cmd}`, detail: `${i.summary} · ${cmd}`, unscoped: false }
    }
    return { preview: `${i.summary} · Any command`, detail: `${i.summary} · Any command`, unscoped: true }
  }
  if (i.kind === 'browser') {
    const dest = addr(i.summary)
    return { preview: dest, detail: dest, unscoped: false }
  }
  if (i.kind === 'secret') {
    return {
      preview: i.grant.resource,
      detail: i.warning ? `${i.grant.resource} · ${i.warning}` : i.grant.resource,
      unscoped: false,
    }
  }
  const unscoped = i.params.some((p) => p.value === undefined)
  const parts = i.params.map(({ name, value }) =>
    value === undefined ? `Any ${scopeNames[name] ?? name}` : `${scopeNames[name] ?? name}: ${fmtVal(value)}`,
  )
  if (!parts.length && i.summary && i.summary !== i.title) parts.push(addr(i.summary))
  if (i.grant.max) parts.push(`${plural(i.grant.max, 'call', 'calls')} max`)
  const base = parts.join(' · ') || 'All'
  const detail = i.warning && !base.includes(i.warning) ? `${base} · ${i.warning}` : base
  return { preview: base, detail, unscoped: unscoped || Boolean(i.warning) }
}

// The Agents panel: pending requests in #queue, then active and idle agents in #roster.
// Idiomorph skips unchanged request cards via data-card-version so selections and chosen duration stay.
export function agents(
  { hosts, agents: all, cards, grants, sessions }: View,
  groups: Record<string, Group>,
  connected: Set<string>,
  compiled: Record<string, CompiledResource>,
) {
  const byId = new Map(all.map((a) => [a.id, a]))
  const twin = (a: View['agents'][number] | undefined) => {
    const earlier = a
      ? all.filter(
          (o) =>
            o.id !== a.id &&
            o.label === a.label &&
            o.agent === a.agent &&
            a.createdAt - o.createdAt > 0 &&
            a.createdAt - o.createdAt < 1_800_000,
        )
      : []
    return a && earlier.length
      ? html`<div class="notice">Same agent enrolled ${Math.round((a.createdAt - Math.max(...earlier.map((o) => o.createdAt))) / 60_000)}m earlier</div>`
      : ''
  }
  const isPrivate = (resource: string) => Boolean(compiled[resource]?.isPrivate)
  const isWeb = (kind: string, reach?: string[]) => kind === 'site' || (kind === 'ext' && (reach?.length ?? 0) > 1)

  const renderResourceRow = (items: CardItem[]) => {
    const first = items[0]
    const tier = items.reduce<Tier>(
      (hi, i) => (tierRank[i.tier ?? 'routine'] > tierRank[hi] ? (i.tier ?? 'routine') : hi),
      'routine',
    )
    const hasWrite = items.some((i) => i.grant.action === 'write')
    const icon = itemIcon(first.kind, hasWrite ? 'write' : first.grant.action)
    const name = resourceTitle(first)
    const op = opLabel(items)
    const kindsAttr = [...new Set(items.map((i) => i.kind))].join(' ')
    const hiddenInputs = items.map((i) => html`<input type="hidden" name="items" value="${i.key}">`)
    const check = html`<label><input type="checkbox" data-perm-toggle checked aria-label="Include ${name}">${hiddenInputs}</label>`

    if (items.length === 1) {
      const sc = itemScope(first)
      return html`<div class="permission" data-kinds="${kindsAttr}">${check}<div class="row">${glyph(icon, `ico ${tier}`, tierLabel[tier])}<div><b>${name}</b><small>${op}</small><small class="${sc.unscoped ? 'any' : ''}">${sc.detail}</small></div></div></div>`
    }

    const scoped = items.map((i) => ({ item: i, ...itemScope(i) }))
    const anyUnscoped = scoped.some((x) => x.unscoped)
    const previewText = scoped
      .slice(0, 3)
      .map((x) => x.preview)
      .join(', ')
    const moreText = items.length > 3 ? `+${items.length - 3}` : `${items.length} items`
    const mixed = items.some((i) => i.grant.action === 'write') || items.some((i) => i.grant.max || i.warning)
    return html`<div class="permission" data-kinds="${kindsAttr}">${check}<details class="group${mixed ? ' detailed' : ''}"><summary data-more="${moreText}">${glyph(icon, `ico ${tier}`, tierLabel[tier])}<div><b>${name}</b><small>${op}</small><small class="${anyUnscoped ? 'any' : ''}">${previewText}</small></div></summary><ul>${scoped.map(
      ({ item, detail, unscoped }) => {
        const itemOp =
          item.kind === 'site' ? '' : item.grant.action === 'write' ? 'Read & write' : item.readOnly ? 'Read only' : ''
        return html`<li class="${unscoped ? 'any' : ''}">${detail}${itemOp && mixed ? html`<small>${itemOp}</small>` : ''}</li>`
      },
    )}</ul></details></div>`
  }

  const cardHtml = (r: Card) => {
    const host = r.type === 'host'
    const registering = r.items.some((i) => i.kind === 'host')
    const a = byId.get(r.subject)
    const heldGrants = registering ? [] : grants.filter((g) => g.subject === r.subject)
    const reqPrivate = !registering && r.items.some((i) => isPrivate(i.grant.resource))
    const reqWeb = !registering && r.items.some((i) => isWeb(i.kind))
    const heldPrivate = heldGrants.some((g) => isPrivate(g.grant.resource))
    const heldWeb = heldGrants.some((g) => isWeb(g.kind, g.detail.reach))
    const combo =
      reqPrivate && reqWeb
        ? 'Combines private access with web egress.'
        : reqPrivate && heldWeb
          ? 'Agent already holds web egress.'
          : reqWeb && heldPrivate
            ? 'Agent already holds private access.'
            : ''

    // Preserve group:* boundaries; group by resource within each section using Object.groupBy.
    const loose = new Set(r.items)
    const sectionsOnCard: { name?: string; description?: string; items: CardItem[] }[] = []
    for (const want of r.want) {
      if (!want.startsWith('group:') || !Object.hasOwn(groups, want.slice(6))) continue
      const name = want.slice(6)
      const group = groups[name]
      const members = [...loose].filter((i) =>
        group.items.some((x) =>
          typeof x === 'string' ? x === i.key : x.resource === i.grant.resource && x.action === i.grant.action,
        ),
      )
      for (const i of members) loose.delete(i)
      if (members.length) sectionsOnCard.push({ name, description: group.description, items: members })
    }
    if (loose.size) sectionsOnCard.push({ items: [...loose] })

    const rows = sectionsOnCard.map((sec) => {
      const byRes = Object.groupBy(sec.items, (i) => i.grant.resource)
      return html`${sec.name ? html`<div class="group-hdr"><b>${sec.name}</b>${sec.description ? html` · ${sec.description}` : ''}</div>` : ''}${Object.values(byRes).map((list) => (list?.length ? renderResourceRow(list) : ''))}`
    })

    const hasFullSsh = r.items.some((i) => i.kind === 'ssh' && !i.grant.params.argv)
    const hasBrowser = r.items.some((i) => i.kind === 'browser')
    const hasSecret = r.items.some((i) => i.kind === 'secret')

    const tpl = r.template ?? a?.template
    const durationControl =
      r.durations.length > 1
        ? html`<select name="duration" aria-label="Duration">${r.durations.map((value) => html`<option value="${value}" ${raw(value === r.duration ? 'selected' : '')}>${labels[value] ?? value}</option>`)}</select>`
        : hidden('duration', r.durations[0])

    const allowText = registering
      ? 'Approve host'
      : `Allow ${r.duration === 'permanent' ? 'until revoked' : `for ${r.duration}`}`

    return html`<section id="request-${r.id}" ${raw(registering ? 'data-host' : '')} class="${Date.now() - r.createdAt > 2 * 3600_000 ? 'old' : ''}" data-card-version="${JSON.stringify([r.reason, r.duration, r.items])}"><form method="post" action="/admin/requests/${r.id}/approve">
      ${r.items.map((i) => hidden('shown', i.key))}
      <div class="intro">
        <small class="age"><i>${local(r.createdAt, 'Requested ')}</i></small>
        <h1>${a ? a.label : r.who.label}${tpl ? html`<span class="tbadge" title="Template ${tpl}">${tpl}</span>` : ''}</h1>
        <div class="identity">${
          host
            ? registered({ source: r.who.source, registeredAt: r.who.at as number })
            : html`${r.who.source}${r.who.agent ? html` · <span>${r.who.agent}</span>` : ''}${a?.sandboxHost ? html` <span>[Bottle VM]</span>` : ''}${r.as ? html` · as <code>${r.as}</code>` : ''}`
        }</div>
        ${registering ? html`<p>Wants to register as a bottle host.</p>` : host ? html`<p>The host itself asks, not an agent on it.</p>${r.reason ? html`<p>“${r.reason}”</p>` : ''}` : r.reason ? html`<p>“${r.reason}”</p>` : html`<p class="muted">No reason given</p>`}
        ${r.trigger ? html`<small>Triggered by <code>${r.trigger}</code></small>` : ''}
        ${twin(a)}
        ${combo ? html`<div class="notice">${combo}</div>` : ''}
        ${
          heldGrants.length
            ? html`<div class="held"><b>Current</b>${heldGrants.map((g) => {
                const sc = formatScopeLabel(g.grant)
                const gName = compiled[g.grant.resource]?.title ?? chipLabel(g.grant)
                return html`<br>${gName}${sc ? ` ${sc}` : ''} · ${g.detail.readOnly ? 'Read only' : g.grant.action} · ${g.expiresAt ? local(Date.parse(g.expiresAt), 'Expires ') : 'Until revoked'}`
              })}</div>`
            : ''
        }
      </div>
      <div class="requested" aria-label="Requested permissions">
        ${rows}
        ${hasFullSsh ? html`<article data-reminder="ssh">Full SSH command access</article>` : ''}
        ${hasBrowser ? html`<article data-reminder="browser">Signed-in browser access · <a href="/admin/setup#setup-resources" hx-boost="false">Manage session</a></article>` : ''}
        ${hasSecret ? html`<article data-reminder="secret">Agent receives the secret value directly</article>` : ''}
      </div>
      <footer>
        <p class="warn err" role="alert" data-decision-error hidden></p>
        ${durationControl}
        <span class="spacer"></span>
        <button type="submit" formaction="/admin/requests/${r.id}/deny">${registering ? 'Deny host' : 'Deny request'}</button>
        <button type="submit" class="allow" ${raw(registering ? '' : 'data-sync')}>${allowText}</button>
      </footer>
    </form></section>`
  }

  const end = (g: { expiresAt: string | null }) => (g.expiresAt ? Date.parse(g.expiresAt) : Number.POSITIVE_INFINITY)
  const agentRow = (a: View['agents'][number]) => {
    const mine = grants.filter((g) => g.subject === a.id).sort((x, y) => end(x) - end(y))
    const open = sessions.filter((s) => s.agent === a.id)
    const held = a.launched ?? []
    const waiting = cards.filter((r) => r.subject === a.id)
    const c = a.counts
    const extendable = (g: Grant) => g.expiresAt !== null && g.grantedMs !== undefined
    const toExtend = mine.filter(extendable)
    const span1 = (g: Grant) => span(g.grantedMs ?? 0)
    const ids = (list: Grant[]) => list.map((g) => hidden('id', g.id))

    const shortest = mine.length ? end(mine[0]) : undefined
    const shortestEl =
      shortest === undefined
        ? ''
        : shortest === Number.POSITIVE_INFINITY
          ? html`<i>Until revoked</i>`
          : html`<i>${local(shortest, 'Expires ')}</i>`

    const resNames = [
      ...new Set([
        ...mine.map((g) => (g.kind === 'site' ? 'Web' : (compiled[g.grant.resource]?.title ?? chipLabel(g.grant)))),
        ...open.map(() => 'SSH'),
        ...held.map((h) => (h.startsWith('ext:') ? h.slice(4) : h)),
      ]),
    ]

    const hasOffline = mine.some((g) => g.enforcement === 'host-offline')
    const hasUnconfirmed = !hasOffline && mine.some((g) => g.enforcement !== 'enforced')
    const refused = [c.refused && `${c.refused} refused`, c.blocked && `${c.blocked} blocked`]
      .filter(Boolean)
      .join(' · ')

    return html`<details class="agent" id="agent-${a.id}"><summary><span class="ktag">${a.sandboxHost ? 'Agent (VM)' : 'Agent'}</span><div>${shortestEl}<b>${a.label}</b>${a.template && a.template !== a.label ? html`<span class="tbadge">${a.template}</span>` : ''}${hasOffline ? html`<span class="warn-pill" title="Host unavailable; enforcement unconfirmed">offline</span>` : ''}${hasUnconfirmed ? html`<span class="warn-pill" title="Some access is not yet confirmed in force">not confirmed</span>` : ''}${refused ? html`<span class="warn-pill" title="${c.lastRefusal ?? ''}">${refused}</span>` : ''}${open.length ? html`<span class="warn-pill">live SSH</span>` : ''}${waiting.length ? html`<span class="warn-pill">request waiting</span>` : ''}<small>${resNames.join(' · ') || 'No active grants'}</small></div></summary><div class="agent-body"><small>${a.source} · ${a.agent}${a.sandboxHost ? ` [Bottle VM · ${a.sandboxHost}]` : ''}${a.title ? ` · ${a.title}` : ''} · id <code>${a.id}</code> · enrolled ${local(a.createdAt)}${a.lastUsedAt ? html` · last used ${local(a.lastUsedAt)}` : ''}</small>${mine.map(
      (g) => {
        const gTitle =
          g.kind === 'site'
            ? `Web · ${chipLabel(g.grant)}`
            : `${compiled[g.grant.resource]?.title ?? chipLabel(g.grant)}${formatScopeLabel(g.grant) ? ` · ${formatScopeLabel(g.grant)}` : ''}`
        const gOp =
          g.kind === 'site'
            ? 'Connect'
            : g.detail.readOnly
              ? 'Read only'
              : g.grant.action === 'write'
                ? 'Read & write'
                : g.grant.action
        const st = enforcing[g.enforcement as keyof typeof enforcing]
        const gone = `Revoke ${g.item} for ${a.label}? New calls stop immediately. Streaming responses may finish.`
        return html`<div class="grant"><div><b>${gTitle}</b>${st ? html`<span class="warn-pill" title="${st[1]}">${st[0]}</span>` : ''}<br><small>${gOp} · ${g.expiresAt ? html`${local(Date.parse(g.expiresAt), 'Expires ')} left` : 'Until revoked'}${g.uses ? html` · <a href="/admin/log?grant=${encodeURIComponent(g.id)}">${plural(g.uses, 'use', 'uses')}</a>` : ''}</small></div><div class="grant-actions">${extendable(g) ? postBtn('/admin/grants/extend', hidden('id', g.id), `+${span1(g)}`) : ''}${postBtn('/admin/grants/revoke', hidden('id', g.id), 'Revoke', gone)}</div></div>`
      },
    )}${open.map((s) => html`<div class="grant"><div><b>SSH · ${s.what}</b><span class="warn-pill">live</span><br><small>Open since ${local(s.started, 'Open since ')}</small></div><div class="grant-actions">${postBtn('/admin/ssh/sessions/end', hidden('id', s.id), 'End session', `End this SSH session now? ${s.what}`)}</div></div>`)}${
      held.length
        ? html`<div class="grant"><div><b>Launch extensions</b><br><small>${held.map((x) => x.replace(/^ext:/, '')).join(', ')}</small></div></div>`
        : ''
    }<div class="agent-actions"><a class="btn" href="/admin/log?agent=${encodeURIComponent(a.id)}">Activity</a>${toExtend.length > 1 ? postBtn('/admin/grants/extend', ids(toExtend), `Extend all +${span1(toExtend[0])}`) : ''}${mine.length > 1 ? postBtn('/admin/grants/revoke', ids(mine), 'Revoke all', `Revoke all ${mine.length} grants for ${a.label}? New calls stop immediately.`) : ''}${postBtn(`/admin/agents/${a.id}/revoke`, '', 'Revoke agent', `Revoke the token for ${a.label} and end all its grants? The agent must enroll again to request access.`, 'danger')}</div></div></details>`
  }

  const idle = (a: View['agents'][number]) =>
    !grants.some((g) => g.subject === a.id) &&
    !sessions.some((s) => s.agent === a.id) &&
    !a.launched?.length &&
    !cards.some((r) => r.subject === a.id)
  const current = all.filter((a) => !idle(a))
  const rest = all.filter(idle)
  const downHosts = hosts.filter((h) => h.grant && !connected.has(h.id))
  const hostRow = (h: View['hosts'][number]) =>
    html`<details class="agent" id="host-grant-${h.id}"><summary><span class="ktag host">VM Host</span><div><b>${h.name}</b>${connected.has(h.id) ? '' : html`<span class="warn-pill">Not connected</span>`}<small>${connected.has(h.id) ? 'Connected' : 'Not connected'}</small></div></summary><div class="agent-body"><div class="grant"><div><b>host:${h.id}</b><br><small>Until revoked</small></div><div class="grant-actions">${postBtn(`/admin/hosts/${h.id}/remove`, '', 'Revoke', `Revoke bottle host ${h.name}? Its agents end.`)}</div></div>${grants.filter((g) => g.subject === h.id).map((g) => html`<div class="grant"><div><b>${compiled[g.grant.resource]?.title ?? g.key}</b><br><small>${g.key} · ${g.expiresAt ? html`${local(Date.parse(g.expiresAt), 'Expires ')} left` : 'Until revoked'}</small></div><div class="grant-actions">${postBtn('/admin/grants/revoke', hidden('id', g.id), 'Revoke', `Revoke ${g.key} for bottle host ${h.name}?`)}</div></div>`)}</div></details>`
  const approvedHosts = hosts.filter((h) => h.grant)

  return String(
    html`<div id="agents" hx-get="/admin/panel/agents" hx-trigger="sse:change" hx-target="#agents" hx-swap="morph:outerHTML" hx-sync="body:queue all" data-pending="${cards.length}">${
      downHosts.length
        ? html`<p class="host-warn">${plural(downHosts.length, 'Bottle host', 'Bottle hosts')} disconnected (${downHosts.map((h) => h.name).join(', ')}). <a href="/admin/setup#hosts">Manage bottle hosts</a></p>`
        : ''
    }${cards.length ? html`<div id="queue">${cards.map(cardHtml)}</div>` : ''}<div id="roster"><h2>Active · ${current.length + approvedHosts.length}</h2>${current.length + approvedHosts.length ? html`<div class="active-list">${approvedHosts.map(hostRow)}${current.map(agentRow)}</div>` : empty('No agent has current access.')}${
      rest.length
        ? html`<details class="idle"><summary>No current access · ${rest.length}</summary><div class="active-list">${rest.map(agentRow)}</div></details>`
        : ''
    }<p class="footnote"><small>Expiry and revocation block new calls; a response already streaming may finish.</small></p></div></div>`,
  )
}

const commonSecretFields = ['token', 'value', 'password', 'segment', 'clientSecret', 'privateKeyPem'] as const
const setupKindOrder = ['http', 'ssh', 'folder', 'browser', 'secret']
const setupKindName: Record<string, string> = {
  http: 'Service',
  ssh: 'SSH',
  folder: 'SFTP',
  browser: 'Browser',
  secret: 'Secret',
}

export function setup({
  resources,
  push,
  autoUnlock,
  herdr,
  compiled,
  kinds: kindMap,
  presets,
  secretsOf,
  groups,
  ssh,
  live,
  brokerReady,
  hosts,
  connected,
  error,
}: Setup) {
  // A credential is masked text, not a password field, so browsers do not offer to save it as a login.
  const secretField = (name: string, hint = '', wrap = false) => {
    const label = html`Secret <code>${name}</code>${hint ? html` <small>${hint}</small>` : ''}`
    const inner = name.toLowerCase().includes('pem')
      ? html`<label>${label}<textarea name="secret.${name}" rows="3" class="masked" spellcheck="false" autocomplete="off" data-1p-ignore data-lpignore="true"></textarea></label>`
      : html`<label>${label}<input name="secret.${name}" type="text" class="masked" autocomplete="off" spellcheck="false" autocapitalize="off" data-1p-ignore data-lpignore="true"></label>`
    return wrap ? html`<div data-secret-field="${name}">${inner}</div>` : inner
  }

  const actionEl = (a: SetupAction) =>
    a.method === 'POST'
      ? postBtn(a.href, '', a.label)
      : html`<a class="btn" href="${a.href}" hx-boost="false">${a.label}</a>`

  const keyLine = (line: string) =>
    html`<div class="keyline"><input readonly value="${line}" aria-label="Line for authorized_keys" spellcheck="false" data-1p-ignore><button type="button" data-copy="${line}">Copy</button><button type="button" data-copy="echo '${line}' >> ~/.ssh/authorized_keys">Copy as command</button></div>`

  const browserActions = (id: string, until: number | undefined) => {
    const path = `/admin/browser/${encodeURIComponent(id)}`
    if (until) {
      return html`<a class="btn primary" href="${path}" hx-boost="false">View</a>${postBtn(`${path}/close`, '', 'Close session', `Close ${id}? Its login ends.`)}`
    }
    if (!brokerReady) return html`<small class="danger">${brokerMissing}.</small>`
    return html`<form method="post" action="${path}/open" hx-boost="false" class="actions"><select name="life" aria-label="Lifetime for ${id}">${Object.keys(lifetimes).map((life) => html`<option>${life}</option>`)}</select><button class="primary">Open session</button></form>`
  }

  const sortedResources = Object.entries(resources).sort(([idA, a], [idB, b]) => {
    const ka = setupKindOrder.indexOf(String(a.kind ?? ''))
    const kb = setupKindOrder.indexOf(String(b.kind ?? ''))
    const diff = (ka === -1 ? 99 : ka) - (kb === -1 ? 99 : kb)
    return diff !== 0 ? diff : idA.localeCompare(idB)
  })

  const resourceRows = sortedResources.map(([id, rawCfg], idx) => {
    const kind = String(rawCfg.kind ?? '')
    const prevKind = idx > 0 ? String(sortedResources[idx - 1][1].kind ?? '') : kind
    const newKind = idx > 0 && kind !== prevKind
    const kindObj = kindMap[kind]
    const comp = compiled[id]
    const credId = typeof rawCfg.credential === 'string' ? rawCfg.credential : id
    const sec = secretsOf(credId)
    const secretsSchema = kindObj?.secretsSchemaFor?.(rawCfg) ?? kindObj?.secretsSchema
    const secretKeys = secretsSchema ? Object.keys(secretsSchema.shape) : []
    const keyed = kindObj?.ready ? kindObj.ready(rawCfg, sec) : secretKeys.every((k) => Boolean(sec[k]))
    const actions: SetupAction[] = kindObj?.setupActions?.(id, rawCfg, sec) ?? []
    const target = kind === 'ssh' && ssh.targets[id]
    const until = kind === 'browser' ? live[id] : undefined

    const dest =
      typeof rawCfg.baseUrl === 'string'
        ? addr(rawCfg.baseUrl)
        : Array.isArray(rawCfg.hosts)
          ? rawCfg.hosts.join(', ')
          : typeof rawCfg.path === 'string'
            ? `${String(rawCfg.target ?? '')}:${rawCfg.path}`
            : typeof rawCfg.startUrl === 'string'
              ? addr(rawCfg.startUrl)
              : typeof rawCfg.host === 'string'
                ? `${String(rawCfg.account ?? '')}@${rawCfg.host}${rawCfg.port ? `:${String(rawCfg.port)}` : ''}`
                : id

    const complete =
      kind === 'http'
        ? Boolean(rawCfg.baseUrl || (Array.isArray(rawCfg.hosts) && rawCfg.hosts.length))
        : kind === 'ssh'
          ? Boolean(rawCfg.host && rawCfg.account && rawCfg.hostKey && rawCfg.from)
          : kind === 'folder'
            ? Boolean(rawCfg.path && rawCfg.target)
            : kind === 'browser'
              ? Boolean(rawCfg.startUrl && Array.isArray(rawCfg.domains) && rawCfg.domains.length)
              : true

    const statusEl = until
      ? html`<small class="readiness live">Active ${local(until, 'Closes ')}</small>`
      : !complete
        ? html`<small class="readiness warn">Finish setup</small>`
        : secretKeys.length && !keyed
          ? html`<small class="readiness warn">Needs key</small>`
          : html`<small class="readiness">Configured</small>`

    const displayTitle = comp?.title || id
    const showRid = displayTitle.toLowerCase() !== id.toLowerCase()
    const delConfirm = target
      ? `Delete SSH target ${id}? Its shares, sessions, and grants are removed.`
      : `Delete resource ${id}? Its stored credential (if unused elsewhere), grants, and pending requests are removed.`

    const deleteBtn = target
      ? postBtn('/admin/ssh/targets/delete', hidden('alias', id), 'Delete', delConfirm, 'danger')
      : postBtn('/admin/resources/delete', hidden('id', id), 'Delete', delConfirm, 'danger')

    const ops = html`${actions.map(actionEl)}${kind === 'browser' ? browserActions(id, until) : ''}${target ? postBtn('/admin/ssh/targets/check', hidden('alias', id), 'Re-check') : ''}<a class="btn" href="/admin/log?resource=${encodeURIComponent(id)}">Activity</a>${deleteBtn}`

    return html`<details class="card${newKind ? ' new-kind' : ''}"><summary class="summary"><span class="type">${glyph(kind, 'kind')}${setupKindName[kind] ?? kind}</span><span class="desc"><span><b>${displayTitle}</b>${showRid ? html`<code class="rid">${id}</code>` : ''}</span><small>${dest}</small></span>${statusEl}</summary><div class="card-body">${target ? html`${keyLine(target.line)}<p class="hint"><small>Host key <code>${target.fingerprint}</code></small></p>` : ''}<div class="actions">${ops}</div><form method="post" action="/admin/resources/save">${hidden('id', id)}<label>JSON config<textarea name="config" rows="8">${JSON.stringify(rawCfg, null, 2)}</textarea></label>${secretKeys.map((k) => secretField(k, sec[k] ? '· leave blank to keep current' : '· not set'))}<p class="hint"><small>Saving ends any grant that now reaches further or is no longer allowed.</small></p><div class="actions"><button class="primary">Save</button></div></form></div></details>`
  })

  const secretRules = Object.fromEntries(
    Object.entries(kindMap).flatMap(([k, kind]) =>
      kind.secretFieldRules
        ? [[k, kind.secretFieldRules]]
        : kind.secretsSchema
          ? [[k, { '*': Object.keys(kind.secretsSchema.shape) }]]
          : [],
    ),
  )
  const allSecretFields = [
    ...new Set([
      ...commonSecretFields,
      ...Object.values(secretRules).flatMap((byType) => Object.values(byType).flat()),
    ]),
  ]
  const blanks = Object.entries(kindMap).flatMap(([k, kind]) => (kind.blank ? [[k, kind.blank] as const] : []))
  const addResourceForm = html`<form method="post" action="/admin/resources/save" data-add-resource data-secret-rules="${JSON.stringify(secretRules)}"><div class="grid"><label>Preset or template<select data-preset-picker><option value="">Choose a preset or template…</option><optgroup label="Presets">${Object.entries(
    presets,
  ).map(
    ([pid, pcfg]) =>
      html`<option value="${pid}" data-config="${JSON.stringify(pcfg, null, 2)}">${pid} — ${String(pcfg.title ?? pcfg.kind ?? '')}</option>`,
  )}</optgroup><optgroup label="Templates">${blanks.map(
    ([k, tcfg]) =>
      html`<option value="" data-config="${JSON.stringify(tcfg, null, 2)}">Blank ${k} (${kindMap[k]?.title ?? k})</option>`,
  )}</optgroup></select></label>${input('id', 'Resource ID')}</div><label>JSON config<textarea name="config" rows="8">${JSON.stringify(kindMap.http?.blank, null, 2)}</textarea></label>${allSecretFields.map((f) => secretField(f, '· stored separately', true))}<p class="hint"><small>Saving validates the config and updates available resources immediately.</small></p><div class="actions"><button class="primary">Save</button></div></form>`

  const targetForm = html`<form method="post" action="/admin/ssh/targets/add"><div class="grid">${input('alias', 'Name (agents ask for <name>.run)')}${input('host', 'Host name or address')}</div><div class="grid">${input('account', 'Account (a limited login, not root)')}${input('port', 'SSH port', 'number', '22')}</div><label data-root hidden><input type="checkbox" name="confirmRoot"> I understand: root has no limits</label>${input('from', 'Addresses speaker connects from (blank: detected)')}<div class="actions"><button class="primary">Add target and pin host key</button></div></form>`

  const fmtGroupItem = (item: Group['items'][number]) => (typeof item === 'string' ? item : JSON.stringify(item))
  const groupForm = (id: string, group: Group) =>
    html`<form method="post" action="/admin/groups/save"><div class="grid">${input('id', 'List name', 'text', id)}${input('description', 'Description (optional)', 'text', group.description)}</div>${area('items', 'Permissions · one per line (shorthand or JSON)', group.items.map(fmtGroupItem).join('\n'), 5)}<div class="actions"><button class="primary">Save</button></div></form>`

  const groupRows = Object.entries(groups).map(([id, group]) => {
    const delConfirm = `Delete access list ${id}? Agents can no longer request it. Existing grants stay.`
    return html`<details class="card"><summary class="summary"><span class="desc"><b>${id}</b><small>${group.description ?? group.items.map(fmtGroupItem).join(', ')}</small></span><small class="readiness">${plural(group.items.length, 'item', 'items')}</small></summary><div class="card-body">${groupForm(id, group)}<div class="actions">${postBtn('/admin/groups/delete', hidden('id', id), 'Delete', delConfirm, 'danger')}</div></div></details>`
  })

  const hostRows = hosts.map((h) => {
    const online = connected.has(h.id)
    const delConfirm = `Revoke bottle host ${h.name} and disconnect its agents?`
    return html`<details class="card" id="host-${h.id}"><summary class="summary"><span class="desc"><b>${h.name}</b><small>${h.source} · ${h.kinds.join(', ') || 'no kinds'}</small></span><small class="readiness${online ? '' : ' warn'}">${online ? 'Connected' : 'Not connected'}</small></summary><div class="card-body"><p class="hint"><small>Id <code>${h.id}</code> · ${registered(h)} · kinds: ${h.kinds.join(', ') || 'none'}</small></p><div class="actions">${postBtn(`/admin/hosts/${h.id}/remove`, '', 'Revoke host', delConfirm, 'danger')}</div></div></details>`
  })

  const tabs = [
    ['setup-resources', 'Resources'],
    ['groups', 'Access lists'],
    ['hosts', 'Bottle hosts'],
    ['setup-password', 'Account'],
  ] as const

  return html`<div id="setup">
    ${error ? html`<p class="warn" role="alert">${error}</p>` : ''}
    <div class="tabs" role="tablist" aria-label="Setup sections">${tabs.map(
      ([id, label], i) =>
        html`<button type="button" role="tab" id="tab-${id}" aria-controls="${id}" aria-selected="${i === 0 ? 'true' : 'false'}" data-setup-tab="${id}">${label}</button>`,
    )}</div>
    <section class="panel" id="setup-resources" role="tabpanel" aria-labelledby="tab-setup-resources">
      <div class="head"><p>Configure the resources agents can request</p></div>
      ${ssh.note ? html`<p class="host-warn" role="status">${ssh.note}</p>` : ''}
      ${resourceRows.length ? html`<div>${resourceRows}</div>` : empty('No resources configured. Add one from a preset or template below.')}
      <details class="add-box"><summary>＋ Add resource</summary>${addResourceForm}</details>
      <details class="add-box"><summary>＋ Add SSH target with host key probe</summary>${ssh.publicKey ? keyLine(`from="<speaker's address>",restrict ${ssh.publicKey}`) : ''}${targetForm}</details>
    </section>
    <section class="panel" id="groups" role="tabpanel" aria-labelledby="tab-groups" hidden>
      <div class="head"><p>Bundle permissions agents often request together</p></div>
      ${groupRows.length ? html`<div>${groupRows}</div>` : empty('No access lists yet.')}
      <details class="add-box"><summary>＋ Add access list</summary>${groupForm('', { items: [] })}</details>
      <p class="hint"><small>Deleting an access list leaves active grants in place.</small></p>
    </section>
    <section class="panel" id="hosts" role="tabpanel" aria-labelledby="tab-hosts" hidden>
      <div class="head"><p>Manage the machines that run agents in disposable VMs</p></div>
      ${hostRows.length ? html`<div>${hostRows}</div>` : empty('No approved bottle hosts. Pending host registrations appear in Agents.')}
    </section>
    <section class="panel" id="setup-password" role="tabpanel" aria-labelledby="tab-setup-password" hidden>
      <p class="intro">Configure admin controls</p>
      <details class="card"><summary class="summary"><b>Password</b></summary><div class="card-body"><form method="post" action="/admin/password"><div class="grid">${password('current', 'Current password', 'current-password')}${password('password', 'New password', 'new-password')}</div>${password('confirm', 'Repeat new password', 'new-password')}<div class="actions"><button class="primary">Update password</button></div></form></div></details>
      <p class="hint"><small>Unlocks itself: ${autoUnlock ? `on (key at ${autoUnlock})` : 'off'}</small></p>
      <details class="card"><summary class="summary"><b>Herdr remembers its sign-in</b></summary><div class="card-body"><form method="post" action="/admin/herdr">
        <label><input type="radio" name="level" value="off" ${herdr === 'off' ? 'checked' : ''}> Off: Herdr asks for the password every 12 hours.</label>
        <label><input type="radio" name="level" value="view" ${herdr === 'view' ? 'checked' : ''}> Herdr can always see requests. A view token is kept in ~/.config/herdr-app/ (on a Mac or Windows PC, in the Keychain or DPAPI file); it cannot approve or deny.</label>
        <label><input type="radio" name="level" value="decide" ${herdr === 'decide' ? 'checked' : ''}> Herdr can see and decide. On a Mac the decide token is kept in your login Keychain (entry speaker-herdr), on Windows in a file only your user can read (DPAPI), and on Linux Herdr keeps only a view token in ~/.config/herdr-app/ and asks for the password to decide. Any program running as you on a Mac or Windows machine that can reach that store could approve requests.</label>
        <div class="actions"><button class="primary">Save</button></div></form>
        ${herdr !== 'off' ? html`<form method="post" action="/admin/herdr/signout"><div class="actions"><button>Sign Herdr out</button><small>Invalidates the saved tokens; the next Herdr sign-in issues new ones.</small></div></form>` : ''}</div></details>
      ${push ? html`<div class="card device"><b>Approval alerts</b><button type="button" data-push-toggle aria-pressed="false">Turn on</button><button type="button" data-push-test hidden>Send test</button><small id="push-status"></small></div>` : ''}
    </section>
  </div>`
}

const s = (value: unknown) => String(value ?? '')
const arr = (v: unknown) => (Array.isArray(v) ? v.map(s) : [])
const itemKind = (item: string) =>
  /^(site|ext|secret|folder|ssh|mcp|browser):/.exec(item)?.[1] ?? (/\.(read|write|full)/.test(item) ? 'http' : '')
const tokens: Record<string, string> = {
  request_created: 'request',
  request_decided: 'decision',
  grant_created: 'grant +',
  grant_revoked: 'grant −',
}
const what = (e: LogEntry) => {
  const items = [e.item, ...arr(e.items), ...arr(e.granted)].filter(Boolean).map(s)
  const same = new Set(items.map(itemKind)).size === 1
  if (e.event === 'proxy')
    return `${s(e.resource ?? e.service)}${e.mcp ? ` · ${s(e.mcp)}` : ''} · ${s(e.method)} ${s(e.path)}`
  return [
    tokens[e.event] ?? e.event.replaceAll('_', ' '),
    e.resource ?? e.share ?? e.target ?? e.site ?? e.secret,
    e.op,
    e.path,
    e.command ?? (e.event === 'ssh_session' ? 'sftp' : ''),
    ...items.map((i) => (same ? i.replace(/^(site|ext|secret|folder|ssh|mcp|browser):/, '') : i)),
    e.why,
    e.reason,
  ]
    .filter(Boolean)
    .map(s)
    .join(' · ')
}
const outcome = (e: LogEntry): { text: string; denied?: boolean } => {
  if (e.event === 'proxy') return { text: `${s(e.status)} · ${s(e.latencyMs)} ms`, denied: Number(e.status) >= 400 }
  if (e.event === 'upstream_failed') return { text: 'Unreachable', denied: true }
  if (e.event === 'request_decided') {
    const granted = arr(e.granted).length
    const denied = arr(e.denied).length
    if (!granted && denied) return { text: 'Denied', denied: true }
    if (granted && denied) return { text: `Approved ${granted}/${granted + denied}` }
    return { text: 'Approved' }
  }
  if (e.event === 'request_unavailable' || e.event.endsWith('_refused')) return { text: 'Denied', denied: true }
  if (e.event.endsWith('_failed')) return { text: 'Failed', denied: true }
  if (e.event === 'grant_expired') return { text: 'Expired' }
  if (e.event === 'grant_revoked') return { text: 'Revoked' }
  if (e.event === 'request_created') return { text: 'Waiting' }
  if (e.event === 'ssh_command' || e.event === 'ssh_file' || e.event === 'browser_command') return { text: 'Allowed' }
  return { text: '' }
}

const structuredKeys = ['agent', 'resource', 'grant', 'target', 'share'] as const

const countText = (shown: number, total: number, callCount: number) =>
  `${total > shown ? `${shown} of ${total} events` : plural(total, 'event', 'events')} · ${plural(callCount, 'call', 'calls')}`

export function logList(
  entries: LogEntry[],
  total: number,
  callCount: number,
  query: Record<string, string | undefined>,
  choices: Record<string, [string, string][]>,
  oob = false,
) {
  const names = Object.fromEntries(Object.entries(choices).map(([n, o]) => [n, new Map(o)]))
  const activeStructured = structuredKeys.filter((k) => query[k] || (k === 'resource' && query.service))
  const buildHref = (override: Record<string, string | undefined>) => {
    const params = new URLSearchParams()
    for (const [k, v] of Object.entries({ ...query, ...override })) if (v) params.set(k, v)
    const qs = params.toString()
    return qs ? `/admin/log?${qs}` : '/admin/log'
  }
  const rows = entries.map((e) => {
    const summaryText = what(e)
    const out = outcome(e)
    const agentId = typeof e.agent === 'string' ? e.agent : ''
    const agentLabel = s(e.label) || (agentId ? (names.agent?.get(agentId) ?? agentId.slice(0, 8)) : '')
    return html`<details><summary>${local(Date.parse(e.time), undefined, '')}${
      agentId
        ? html`<a class="agent" href="${buildHref({ agent: agentId })}">${agentLabel}</a>`
        : html`<span class="agent muted">${agentLabel}</span>`
    }<span class="resource" title="${summaryText}">${summaryText}</span><span class="result${out.denied ? ' denied' : ''}">${out.text}</span></summary><dl class="kv">${Object.entries(e).map(([k, v]) => html`<dt>${k}</dt><dd>${typeof v === 'string' ? v : JSON.stringify(v)}</dd>`)}</dl></details>`
  })
  return html`${oob ? html`<small id="log-count" class="count" aria-live="polite" hx-swap-oob="outerHTML">${countText(entries.length, total, callCount)}</small>` : ''}<div id="log-list">${
    activeStructured.length
      ? html`<div class="chips">${activeStructured.map((k) => {
          const val = k === 'resource' ? (query.resource ?? query.service ?? '') : (query[k] ?? '')
          const label = names[k]?.get(val) ?? val
          const drop = k === 'resource' ? { resource: undefined, service: undefined } : { [k]: undefined }
          return html`<a class="chip" href="${buildHref(drop)}" aria-label="Remove ${k} filter">${k[0].toUpperCase() + k.slice(1)}: ${label} ×</a>`
        })}<a class="chip" href="/admin/log">Clear all</a></div>`
      : ''
  }${entries.length ? html`<div class="list">${rows}</div>` : empty('No matching activity.')}</div>`
}

export function log(
  entries: LogEntry[],
  total: number,
  callCount: number,
  query: Record<string, string | undefined>,
  choices: Record<string, [string, string][]>,
) {
  const type = query.type ?? ''
  return html`<div id="activity"><form method="get" action="/admin/log" class="tools" hx-get="/admin/log" hx-trigger="input changed delay:250ms, change" hx-target="#log-list" hx-swap="outerHTML" hx-push-url="true">${structuredKeys.map(
    (k) => {
      const v = k === 'resource' ? (query.resource ?? query.service) : query[k]
      return v ? hidden(k, v) : ''
    },
  )}<input type="search" name="q" value="${query.q ?? ''}" placeholder="Search activity" aria-label="Search activity"><select name="type" aria-label="Filter activity"><option value="" ${raw(type === '' ? 'selected' : '')}>All activity</option><option value="decisions" ${raw(type === 'decisions' ? 'selected' : '')}>Decisions</option><option value="calls" ${raw(type === 'calls' ? 'selected' : '')}>Calls</option><option value="request_created" ${raw(type === 'request_created' ? 'selected' : '')}>Requests</option></select><small id="log-count" class="count" aria-live="polite">${countText(entries.length, total, callCount)}</small></form>${logList(entries, total, callCount, query, choices)}</div>`
}

// The live view of one open browser site: frames drawn on a canvas, the owner's mouse and keys sent back (browser.ts relays
// only input events). No htmx here, so leaving the page closes the stream.
const viewScript = `const canvas = document.querySelector('canvas'), ctx = canvas.getContext('2d'), status = document.querySelector('#status')
const ws = new WebSocket(location.origin.replace(/^http/, 'ws') + location.pathname + '/ws')
ws.binaryType = 'blob'
ws.onmessage = async (e) => { ctx.drawImage(await createImageBitmap(e.data), 0, 0, canvas.width, canvas.height); status.textContent = 'Live' }
ws.onclose = () => { status.textContent = 'Closed: reopen it from Setup' }
const send = (message) => ws.readyState === 1 && ws.send(JSON.stringify(message))
const at = (e) => { const r = canvas.getBoundingClientRect(); return { x: Math.round((e.clientX - r.left) * 1280 / r.width), y: Math.round((e.clientY - r.top) * 720 / r.height) } }
const mouse = (eventType, e, more = {}) => send({ type: 'input_mouse', eventType, ...at(e), button: 'left', clickCount: 1, ...more })
canvas.onmousedown = (e) => { canvas.focus(); mouse('mousePressed', e) }
canvas.onmouseup = (e) => mouse('mouseReleased', e)
canvas.onmousemove = (e) => mouse('mouseMoved', e, { button: 'none', clickCount: 0 })
canvas.onwheel = (e) => { e.preventDefault(); mouse('mouseWheel', e, { button: 'none', clickCount: 0, deltaX: e.deltaX, deltaY: e.deltaY }) }
const codes = { Enter: 13, Backspace: 8, Delete: 46, Tab: 9, Escape: 27, ArrowLeft: 37, ArrowUp: 38, ArrowRight: 39, ArrowDown: 40 }
const char = (text) => send({ type: 'input_keyboard', eventType: 'char', text })
canvas.onkeydown = (e) => {
  if (e.ctrlKey || e.metaKey || e.altKey) return
  e.preventDefault()
  if (codes[e.key]) for (const eventType of ['keyDown', 'keyUp'])
    send({ type: 'input_keyboard', eventType, key: e.key, code: e.code, windowsVirtualKeyCode: codes[e.key], ...(e.key === 'Enter' && eventType === 'keyDown' ? { text: '\\r' } : {}) })
  else if (e.key.length === 1) char(e.key)
}
// A pasted password (from a password manager) is typed in, one character at a time.
document.onpaste = (e) => { for (const c of e.clipboardData.getData('text')) char(c) }
document.querySelectorAll('time[data-local]').forEach((t) => { t.textContent = new Date(t.dateTime).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' }) })`

export const browserPage = (nonce: string | undefined, site: string, until: number) =>
  html`<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover"><meta name="color-scheme" content="light dark"><title>${site} · Speaker for the creds</title><style>${raw(css)}</style><script nonce="${nonce ?? ''}">${raw(themeHeadScript)}</script></head><body><main class="browser-view"><h1>${site} <small id="status">Connecting</small></h1><p>Click into the page and sign in; paste works for passwords. Agents holding <code>${site}.use</code> use this session until ${local(until)}. <a href="/admin/setup#setup-resources">Back to Setup</a></p><canvas width="1280" height="720" tabindex="0" aria-label="Live view of ${site}"></canvas><script nonce="${nonce ?? ''}">${raw(viewScript)}</script></main></body></html>`
