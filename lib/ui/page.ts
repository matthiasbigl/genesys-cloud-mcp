import { createHash } from "node:crypto";

export function escapeHtml(value: string): string {
  return value.replace(/[&<>"'`]/g, (c) => `&#${c.charCodeAt(0)};`);
}

/** Copies the value of the element named by data-copy into the clipboard. The only script any page runs. */
const COPY_SCRIPT =
  'document.querySelectorAll("[data-copy]").forEach(function(b){b.addEventListener("click",function(){' +
  'var t=document.getElementById(b.getAttribute("data-copy"));var v=t.value!==undefined?t.value:t.textContent;' +
  'function ok(){var l=b.textContent;b.textContent="Copied";setTimeout(function(){b.textContent=l},1600)}' +
  'if(t.select)t.select();if(navigator.clipboard){navigator.clipboard.writeText(v).then(ok,function(){document.execCommand("copy")&&ok()})}' +
  'else if(document.execCommand("copy")){ok()}})});';
const COPY_SCRIPT_HASH = createHash("sha256").update(COPY_SCRIPT).digest("base64");

const MARK =
  '<svg class="mark" viewBox="0 0 64 64" aria-hidden="true"><rect width="64" height="64" rx="15" fill="#12161c"/>' +
  '<g fill="none" stroke-width="5.2" stroke-linecap="round" stroke-linejoin="round" transform="translate(32 32) scale(.78) translate(-33.6 -32.6) rotate(-45 32 32)">' +
  '<g stroke="#FF4F1F"><rect x="9" y="15" width="28" height="14" rx="7"/><circle cx="43" cy="10" r="5"/></g>' +
  '<g stroke="#fff"><path d="M34 22H45a8.5 8.5 0 0 1 0 17H33"/><path d="M20 39H45a8.5 8.5 0 0 1 0 17H22a3 3 0 0 0-3 3v4"/></g></g></svg>';

const FONT_URL = "/fonts/general-sans.woff2";

const STYLE = `
@font-face{font-family:"General Sans";src:url(${FONT_URL}) format("woff2");font-weight:200 700;font-style:normal;font-display:swap}
@font-face{font-family:"General Sans Fallback";src:local("Arial"),local("Liberation Sans");size-adjust:103.2%;ascent-override:97.87%;descent-override:23.26%;line-gap-override:9.69%}
:root{color-scheme:light dark;--surface:#fafaf9;--sunken:#f2f1f0;--line:#e7e5e3;--line-strong:#8a8784;--ink:#0f0e0d;--ink-hover:#2e2c29;--muted:#5e5b57;--faint:#aba8a4;
--markup:#c42b1c;--markup-soft:#fbe9e6;--ring:0 0 0 2px #fafaf9,0 0 0 4px #0f0e0d;
--sans:"General Sans","General Sans Fallback","Helvetica Neue",Helvetica,Arial,sans-serif;--mono:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;--ease:cubic-bezier(.16,1,.3,1)}
@media (prefers-color-scheme:dark){:root{--surface:#0f0e0d;--sunken:#1a1918;--line:#2c2a27;--line-strong:#75726e;--ink:#f5f4f2;--ink-hover:#dad8d5;--muted:#a6a39e;--faint:#5a5754;
--markup:#ff7a6b;--markup-soft:#3a1511;--ring:0 0 0 2px #0f0e0d,0 0 0 4px #f5f4f2}}
*{box-sizing:border-box}
html{-webkit-text-size-adjust:100%}
body{margin:0;background:var(--surface);color:var(--ink);font:500 16px/24px var(--sans);letter-spacing:.01em;-webkit-font-smoothing:antialiased}
.wrap{max-width:600px;margin:0 auto;padding:0 24px 48px}
.brand{display:flex;align-items:center;gap:12px;height:64px;border-bottom:1px solid var(--line);font-size:14px;line-height:20px}
.brand .host{margin-left:auto;color:var(--muted);overflow-wrap:anywhere;text-align:right}
.mark{width:28px;height:28px;flex:none}
main{padding-top:40px}
h1{font-size:32px;line-height:38px;font-weight:500;letter-spacing:.005em;margin:0 0 16px;text-wrap:balance}
h2{font-size:12px;line-height:16px;font-weight:500;color:var(--muted);margin:40px 0 12px;padding-top:16px;border-top:1px solid var(--line)}
p{margin:0 0 16px}.lede{font-size:20px;line-height:28px;color:var(--ink)}.muted{color:var(--muted);font-size:14px;line-height:20px}
b,strong{font-weight:600}
code{font:400 13px/20px var(--mono);letter-spacing:0;background:var(--sunken);padding:1px 4px;overflow-wrap:anywhere}
a{color:var(--ink);text-decoration:underline;text-decoration-thickness:1px;text-underline-offset:.25em}a:hover{text-decoration-thickness:2px}
a:focus-visible{outline:none;box-shadow:var(--ring)}
dl{display:grid;grid-template-columns:max-content 1fr;gap:12px 24px;margin:24px 0;padding:16px 0;border-top:1px solid var(--line);border-bottom:1px solid var(--line)}
dt{color:var(--muted);font-size:14px;line-height:24px}dd{margin:0;overflow-wrap:anywhere}dd .muted{font-size:14px}
.note,.error{margin:24px 0;padding:16px 24px;background:var(--sunken);border-left:2px solid var(--line-strong);font-size:14px;line-height:20px}
.error{background:var(--markup-soft);border-left-color:var(--markup)}
label{display:block;margin:24px 0 4px}
.hint{margin:8px 0 0}
input[type=password],select,textarea{display:block;width:100%;font:500 16px/20px var(--sans);letter-spacing:.01em;color:var(--ink);background:var(--surface);border:1px solid var(--line-strong);border-radius:0;padding:12px 16px;transition:border-color .2s ease-out}
input[type=password]:hover,select:hover,textarea:hover{border-color:var(--ink)}
input:focus,select:focus,textarea:focus{outline:none;border-color:var(--ink);box-shadow:var(--ring)}
.select{position:relative}.select select{appearance:none;-webkit-appearance:none;padding-right:40px;cursor:pointer}
.select::after{content:"";position:absolute;right:18px;top:50%;width:7px;height:7px;margin-top:-6px;border-right:1.5px solid var(--ink);border-bottom:1.5px solid var(--ink);transform:rotate(45deg);pointer-events:none}
textarea{height:8.5rem;word-break:break-all;font:400 13px/20px var(--mono);letter-spacing:0;resize:vertical;background:var(--sunken)}
.actions{display:flex;gap:12px;margin-top:32px}
button{flex:1;display:inline-flex;align-items:center;justify-content:center;font:500 16px/20px var(--sans);letter-spacing:.01em;padding:9px 24px;border-radius:4px;border:1px solid var(--ink);background:transparent;color:var(--ink);cursor:pointer;white-space:nowrap;transition:background-color .2s ease-out,border-color .2s ease-out}
button:hover{background:var(--sunken)}
button.primary{background:var(--ink);color:var(--surface)}button.primary:hover{background:var(--ink-hover);border-color:var(--ink-hover)}
button:focus-visible{outline:none;box-shadow:var(--ring)}
.copy{display:flex;gap:8px;align-items:stretch}.copy code{flex:1;display:flex;align-items:center;min-width:0;padding:9px 16px;font-size:14px;border:1px solid var(--line)}
.copy button{flex:0 0 auto;padding:9px 20px}
ol.steps{list-style:none;counter-reset:s;padding:0;margin:0}
ol.steps li{counter-increment:s;position:relative;padding:12px 0 12px 40px;border-bottom:1px solid var(--line)}
ol.steps li:last-child{border-bottom:0}
ol.steps li::before{content:counter(s,decimal-leading-zero);position:absolute;left:0;top:12px;color:var(--muted);font-size:12px;line-height:24px;font-variant-numeric:tabular-nums}
.facts{display:grid;grid-template-columns:repeat(3,1fr);border-top:1px solid var(--line);border-bottom:1px solid var(--line)}
.fact{padding:16px 16px 16px 0}.fact+.fact{padding-left:16px;border-left:1px solid var(--line)}
.fact b{display:block;font-size:20px;line-height:28px;font-weight:500;letter-spacing:.005em}.fact span{display:block;margin-top:4px;color:var(--muted);font-size:14px;line-height:20px}
.status{display:inline-flex;align-items:center;gap:8px;margin-bottom:16px;font-size:12px;line-height:16px;color:var(--muted)}
.status::before{content:"";width:8px;height:8px;background:var(--ink)}
.status.bad,.status.warn{color:var(--markup)}.status.bad::before,.status.warn::before{background:var(--markup)}
ul.checks{list-style:none;padding:0;margin:0 0 24px;border-top:1px solid var(--line)}
ul.checks li{display:grid;grid-template-columns:24px 176px 1fr;gap:8px;align-items:baseline;padding:12px 0;border-bottom:1px solid var(--line);font-size:14px;line-height:20px}
ul.checks li b{font-weight:500}
ul.checks li::before{content:"\\2713";color:var(--ink)}
ul.checks li.todo::before{content:"\\25CB";color:var(--markup)}ul.checks li span{color:var(--muted);overflow-wrap:anywhere}
footer{margin-top:48px;padding-top:16px;border-top:1px solid var(--line);color:var(--muted);font-size:12px;line-height:16px}
footer a{color:var(--muted)}footer a:hover{color:var(--ink)}
@media (prefers-reduced-motion:no-preference){main{animation:arrive .48s var(--ease) backwards}}
@keyframes arrive{from{opacity:0;transform:translateY(8px)}}
@media (prefers-reduced-motion:reduce){input,select,textarea,button{transition:none}}
@media (max-width:520px){.wrap{padding:0 16px 40px}main{padding-top:32px}h1{font-size:26px;line-height:32px}.lede{font-size:18px;line-height:26px}
ul.checks li{grid-template-columns:24px 1fr}ul.checks li span{grid-column:2}
.facts{grid-template-columns:1fr}.fact,.fact+.fact{padding:12px 0;border-left:0}.fact+.fact{border-top:1px solid var(--line)}
dl{grid-template-columns:1fr;gap:4px}dd+dt{margin-top:8px}.actions{flex-direction:column-reverse}
.copy{flex-direction:column}.copy code{word-break:break-all}}
`;

export type PageOptions = {
  status?: number;
  /** Origins a form on the page may post to, besides this server. */
  formAction?: readonly string[];
  setCookie?: string | string[];
  /** Load the copy-to-clipboard script for [data-copy] buttons. */
  copy?: boolean;
  /** The host shown in the header. */
  host?: string;
  footer?: string;
  /** Let search engines and link previews read the page; every other page is noindex. */
  indexable?: boolean;
};

/** Every HTML page of the server: one look, a strict CSP, no caching. */
export function renderPage(title: string, body: string, options: PageOptions = {}): Response {
  const csp = [
    "default-src 'none'",
    "style-src 'unsafe-inline'",
    "font-src 'self'",
    "img-src 'self'",
    options.copy ? `script-src 'sha256-${COPY_SCRIPT_HASH}'` : null,
    `form-action ${["'self'", ...(options.formAction ?? [])].join(" ")}`,
    "frame-ancestors 'none'",
    "base-uri 'none'",
  ].filter(Boolean).join("; ");
  const headers = new Headers({
    "Content-Type": "text/html; charset=utf-8",
    "Cache-Control": "no-store",
    Pragma: "no-cache",
    "Content-Security-Policy": csp,
    "X-Frame-Options": "DENY",
    "X-Content-Type-Options": "nosniff",
    "Referrer-Policy": "no-referrer",
  });
  for (const c of typeof options.setCookie === "string" ? [options.setCookie] : (options.setCookie ?? [])) headers.append("Set-Cookie", c);
  const host = options.host ? `<span class="host">${escapeHtml(options.host)}</span>` : "";
  const html =
    `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">` +
    `<meta name="robots" content="${options.indexable ? "index" : "noindex"}"><title>${escapeHtml(title)}</title><link rel="icon" href="/icon.svg" type="image/svg+xml"><link rel="preload" href="${FONT_URL}" as="font" type="font/woff2" crossorigin><style>${STYLE}</style></head>` +
    `<body><div class="wrap"><div class="brand">${MARK}<span>Genesys Cloud MCP</span>${host}</div><main>${body}</main>` +
    (options.footer ? `<footer>${options.footer}</footer>` : "") +
    `</div>${options.copy ? `<script>${COPY_SCRIPT}</script>` : ""}</body></html>`;
  return new Response(html, { status: options.status ?? 200, headers });
}
