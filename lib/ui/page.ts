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

const STYLE = `
:root{color-scheme:light dark;--bg:#f4f5f7;--card:#fff;--ink:#141a23;--muted:#5b6472;--line:#dfe3e8;--accent:#2f5bea;--accent-ink:#fff;
--soft:#eef2fe;--warn:#fff6d6;--warn-line:#f0d98a;--err:#fdecec;--err-line:#f3b8b8;--ok:#e8f6ee;--code:#f1f3f6}
@media (prefers-color-scheme:dark){:root{--bg:#0e1116;--card:#161b22;--ink:#e6e9ee;--muted:#9aa4b2;--line:#2a313c;--accent:#7a9cff;
--accent-ink:#0b1020;--soft:#1b2440;--warn:#2b2614;--warn-line:#5c4f1f;--err:#2d1618;--err-line:#6b2a2f;--ok:#132619;--code:#1f252e}}
*{box-sizing:border-box}
body{margin:0;background:var(--bg);color:var(--ink);font:15px/1.55 ui-sans-serif,system-ui,-apple-system,"Segoe UI",sans-serif;-webkit-font-smoothing:antialiased}
.wrap{max-width:560px;margin:0 auto;padding:40px 20px 56px}
.brand{display:flex;align-items:center;gap:10px;font-weight:600;letter-spacing:-.01em;margin-bottom:20px}
.brand .host{margin-left:auto;font-weight:400;color:var(--muted);font-size:13px}
.mark{width:28px;height:28px}
main{background:var(--card);border:1px solid var(--line);border-radius:14px;padding:28px;box-shadow:0 1px 2px rgba(0,0,0,.04),0 8px 24px -12px rgba(0,0,0,.12)}
h1{font-size:22px;line-height:1.25;letter-spacing:-.015em;margin:0 0 10px}
h2{font-size:13px;text-transform:uppercase;letter-spacing:.06em;color:var(--muted);margin:26px 0 10px}
p{margin:0 0 14px}.lede{font-size:16px}.muted{color:var(--muted);font-size:14px}
code{font:13px/1.4 ui-monospace,SFMono-Regular,Menlo,monospace;background:var(--code);padding:2px 6px;border-radius:5px;overflow-wrap:anywhere}
a{color:var(--accent)}
dl{display:grid;grid-template-columns:max-content 1fr;gap:8px 16px;margin:0 0 18px;padding:14px 16px;border:1px solid var(--line);border-radius:10px}
dt{color:var(--muted);font-size:14px}dd{margin:0;font-weight:500;overflow-wrap:anywhere}
.note{padding:12px 14px;border-radius:10px;border:1px solid var(--warn-line);background:var(--warn);font-size:14px}
.error{padding:12px 14px;border-radius:10px;border:1px solid var(--err-line);background:var(--err);font-size:14px}
label{display:block;font-weight:600;margin:18px 0 6px}
input[type=password],select,textarea{width:100%;font:inherit;color:inherit;background:var(--card);border:1px solid var(--line);border-radius:8px;padding:10px 12px}
textarea{height:7.5rem;font:12px/1.45 ui-monospace,SFMono-Regular,Menlo,monospace;resize:vertical}
input:focus-visible,select:focus-visible,textarea:focus-visible,button:focus-visible{outline:2px solid var(--accent);outline-offset:2px}
.actions{display:flex;gap:10px;margin-top:22px}
button{flex:1;font:inherit;font-weight:600;padding:11px 16px;border-radius:9px;border:1px solid var(--line);background:var(--card);color:var(--ink);cursor:pointer}
button.primary{background:var(--accent);border-color:var(--accent);color:var(--accent-ink)}
button:active{transform:translateY(1px)}
.copy{display:flex;gap:8px;align-items:stretch}.copy code{flex:1;display:flex;align-items:center;padding:10px 12px;font-size:14px}
.copy button{flex:0 0 auto;padding:8px 14px}
ol.steps{list-style:none;counter-reset:s;padding:0;margin:0}
ol.steps li{counter-increment:s;position:relative;padding:0 0 14px 38px}
ol.steps li::before{content:counter(s);position:absolute;left:0;top:-1px;width:26px;height:26px;border-radius:50%;background:var(--soft);color:var(--accent);font-weight:700;font-size:13px;display:grid;place-items:center}
.facts{display:grid;grid-template-columns:repeat(3,1fr);gap:10px}
.fact{border:1px solid var(--line);border-radius:10px;padding:10px 12px}.fact b{display:block;font-size:17px}.fact span{color:var(--muted);font-size:13px}
.status{display:inline-flex;align-items:center;gap:8px;font-size:13px;font-weight:600;padding:4px 10px;border-radius:999px;background:var(--ok)}
.status.bad{background:var(--err)}.status.warn{background:var(--warn)}.status.warn::before{background:#bf8700}
ul.checks{list-style:none;padding:0;margin:0 0 16px;border:1px solid var(--line);border-radius:10px}
ul.checks li{display:grid;grid-template-columns:22px 150px 1fr;gap:10px;align-items:baseline;padding:10px 14px;border-top:1px solid var(--line);font-size:14px}
ul.checks li:first-child{border-top:0}ul.checks li::before{content:"✓";font-weight:700;color:#2da44e}
ul.checks li.todo::before{content:"○";color:var(--muted)}ul.checks li span{color:var(--muted);overflow-wrap:anywhere}.status::before{content:"";width:8px;height:8px;border-radius:50%;background:#2da44e}.status.bad::before{background:#cf222e}
footer{margin-top:18px;text-align:center;color:var(--muted);font-size:13px}
@media (max-width:520px){ul.checks li{grid-template-columns:22px 1fr}ul.checks li span{grid-column:2}main{padding:22px}.facts{grid-template-columns:1fr 1fr}.actions{flex-direction:column-reverse}}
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
    `<meta name="robots" content="${options.indexable ? "index" : "noindex"}"><title>${escapeHtml(title)}</title><link rel="icon" href="/icon.svg" type="image/svg+xml"><style>${STYLE}</style></head>` +
    `<body><div class="wrap"><div class="brand">${MARK}<span>Genesys Cloud MCP</span>${host}</div><main>${body}</main>` +
    (options.footer ? `<footer>${options.footer}</footer>` : "") +
    `</div>${options.copy ? `<script>${COPY_SCRIPT}</script>` : ""}</body></html>`;
  return new Response(html, { status: options.status ?? 200, headers });
}
