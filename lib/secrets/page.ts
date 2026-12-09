import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { config, type Config } from "@/lib/config";
import { readTicket, ENTER_PATH, type SecretTicket } from "./elicit";
import { sealSecretRef, SecretError, SECRET_MAX_BYTES } from "./ref";

const MAX_FORM_BYTES = 64 * 1024;

const COPY_SCRIPT =
  'document.getElementById("copy").addEventListener("click",function(){var r=document.getElementById("ref");r.focus();r.select();' +
  'var b=this;function ok(){b.textContent="Copied"}' +
  'if(navigator.clipboard){navigator.clipboard.writeText(r.value).then(ok,function(){document.execCommand("copy")&&ok()})}else if(document.execCommand("copy")){ok()}});';
const COPY_SCRIPT_HASH = createHash("sha256").update(COPY_SCRIPT).digest("base64");

const STYLE = `body{font-family:system-ui,sans-serif;background:#f6f8fa;color:#10223a;margin:0;padding:2rem 1rem}
main{max-width:36rem;margin:0 auto;background:#fff;border:1px solid #d0d7de;border-radius:8px;padding:1.5rem 2rem}
h1{font-size:1.3rem;margin-top:0}dt{font-weight:600;margin-top:.6rem}dd{margin:0;overflow-wrap:anywhere}
input[type=password]{width:100%;box-sizing:border-box;padding:.5rem;font-size:1rem;margin:.4rem 0 1rem}
textarea{width:100%;box-sizing:border-box;height:8rem;font-family:ui-monospace,monospace;font-size:.75rem;margin:.4rem 0}
button{padding:.5rem 1.2rem;font-size:1rem;cursor:pointer}.warn{background:#fff8c5;padding:.6rem;border-radius:6px}
.err{background:#ffebe9;padding:.6rem;border-radius:6px}.muted{color:#57606a;font-size:.9rem}`;

function esc(s: string): string {
  return s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
}

function page(status: number, title: string, body: string, opts: { script?: boolean; cookie?: string } = {}): Response {
  const csp = [
    "default-src 'none'",
    "style-src 'unsafe-inline'",
    opts.script ? `script-src 'sha256-${COPY_SCRIPT_HASH}'` : null,
    "form-action 'self'",
    "frame-ancestors 'none'",
    "base-uri 'none'",
  ].filter(Boolean).join("; ");
  const headers = new Headers({
    "content-type": "text/html; charset=utf-8",
    "content-security-policy": csp,
    "cache-control": "no-store",
    "referrer-policy": "no-referrer",
    "x-content-type-options": "nosniff",
    "x-frame-options": "DENY",
  });
  if (opts.cookie) headers.append("set-cookie", opts.cookie);
  const html = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="robots" content="noindex"><title>${esc(title)}</title><style>${STYLE}</style></head><body><main><h1>${esc(title)}</h1>${body}</main>${
    opts.script ? `<script>${COPY_SCRIPT}</script>` : ""
  }</body></html>`;
  return new Response(html, { status, headers });
}

function cookieName(t: SecretTicket): string {
  return `__Host-gcsecret-${t.elicitationId.replace(/[^A-Za-z0-9-]/g, "")}`;
}

function cookie(name: string, value: string, maxAge: number): string {
  return `${name}=${value}; Path=/; Secure; HttpOnly; SameSite=Strict; Max-Age=${Math.max(0, Math.floor(maxAge))}`;
}

function readCookie(req: Request, name: string): string | null {
  for (const part of (req.headers.get("cookie") ?? "").split(";")) {
    const i = part.indexOf("=");
    if (i > 0 && part.slice(0, i).trim() === name) return part.slice(i + 1).trim();
  }
  return null;
}

function sameNonce(a: string, b: string): boolean {
  const ha = createHash("sha256").update(a).digest();
  const hb = createHash("sha256").update(b).digest();
  return timingSafeEqual(ha, hb) && a.length > 0;
}

const expired = () =>
  page(400, "Link invalid or expired", `<p>This link is invalid or has expired. Ask the assistant to request the secret again; it will give you a new link.</p>`);

function requestDetails(t: SecretTicket): string {
  return `<dl><dt>Secret</dt><dd><code>${esc(t.name)}</code></dd>
<dt>Genesys Cloud org</dt><dd>${esc(t.orgName)} <span class="muted">(${esc(t.orgId)}, ${esc(t.region)})</span></dd>
<dt>Requested for</dt><dd>${esc(t.email)}</dd>
${t.description ? `<dt>Reason the assistant gave</dt><dd>${esc(t.description)}</dd>` : ""}</dl>`;
}

function form(token: string, nonce: string, t: SecretTicket, error?: string): string {
  return `${requestDetails(t)}
<p class="warn">Continue only if you are ${esc(t.email)} and you asked your assistant for this. The assistant never sees what you type here: the server encrypts it, and only this server can use it, for ${esc(t.email)} in this org.</p>
${error ? `<p class="err">${esc(error)}</p>` : ""}
<form method="post" action="${ENTER_PATH}">
<input type="hidden" name="t" value="${esc(token)}"><input type="hidden" name="csrf" value="${esc(nonce)}">
<label for="value">Value of <code>${esc(t.name)}</code></label>
<input id="value" name="value" type="password" required maxlength="${SECRET_MAX_BYTES}" autocomplete="off" autofocus>
<button type="submit">Seal secret</button></form>`;
}

export async function handleEnterGet(req: Request, cfg: Config = config()): Promise<Response> {
  const token = new URL(req.url).searchParams.get("t") ?? "";
  const t = await readTicket(token, cfg);
  if (!t) return expired();
  const nonce = randomBytes(32).toString("base64url");
  return page(200, "Enter a secret", form(token, nonce, t), {
    cookie: cookie(cookieName(t), nonce, t.exp - Date.now() / 1000),
  });
}

async function readForm(req: Request): Promise<URLSearchParams | null> {
  const type = (req.headers.get("content-type") ?? "").split(";")[0]!.trim().toLowerCase();
  if (type !== "application/x-www-form-urlencoded") return null;
  const declared = Number(req.headers.get("content-length") ?? "0");
  if (declared > MAX_FORM_BYTES || !req.body) return null;
  const reader = req.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > MAX_FORM_BYTES) {
      await reader.cancel().catch(() => undefined);
      return null;
    }
    chunks.push(value);
  }
  return new URLSearchParams(new TextDecoder().decode(Buffer.concat(chunks)));
}

export async function handleEnterPost(req: Request, cfg: Config = config()): Promise<Response> {
  const origin = req.headers.get("origin");
  if (origin !== null && origin !== cfg.publicUrl) return page(403, "Refused", "<p>This form can only be sent from its own page.</p>");
  const fields = await readForm(req);
  if (!fields) return page(400, "Refused", "<p>The form could not be read, or the value is too long.</p>");
  const token = fields.get("t") ?? "";
  const t = await readTicket(token, cfg);
  if (!t) return expired();
  const name = cookieName(t);
  const nonce = fields.get("csrf") ?? "";
  const fromCookie = readCookie(req, name);
  if (!fromCookie || !sameNonce(fromCookie, nonce)) {
    return page(403, "Refused", "<p>This form did not come from the page this browser opened. Open the link from the assistant again.</p>");
  }
  const value = fields.get("value") ?? "";
  if (value.length === 0) return page(400, "Enter a secret", form(token, nonce, t, "The value is empty."));
  if (new TextEncoder().encode(value).length > SECRET_MAX_BYTES) {
    return page(400, "Enter a secret", form(token, nonce, t, `A secret is at most ${SECRET_MAX_BYTES} bytes.`));
  }
  let sealed: { ref: string; expiresAt: string };
  try {
    sealed = await sealSecretRef({ sub: t.sub, orgId: t.orgId }, t.name, value, cfg);
  } catch (e) {
    const msg = e instanceof SecretError ? e.message : "The secret could not be sealed.";
    return page(400, "Enter a secret", form(token, nonce, t, msg));
  }
  return page(
    200,
    "Secret sealed",
    `${requestDetails(t)}
<p>Copy this sealed reference and paste it into the chat with your assistant. It is encrypted: the assistant cannot read the value, and only this server can use it, for ${esc(t.email)} in this org, until ${esc(sealed.expiresAt)}.</p>
<textarea id="ref" readonly spellcheck="false" aria-label="Sealed secret reference">${esc(sealed.ref)}</textarea>
<button type="button" id="copy">Copy</button>
<p class="muted">Once pasted, you can close this tab.</p>`,
    { script: true, cookie: cookie(name, "", 0) },
  );
}
