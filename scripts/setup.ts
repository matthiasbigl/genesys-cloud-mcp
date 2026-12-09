/**
 * npm run setup: an interactive setup that links this checkout to a Vercel project, asks for
 * each setting, stores it in Vercel and deploys. Run it again to change a setting or add an org.
 */
import { spawn } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { createInterface } from "node:readline/promises";
import { fileURLToPath } from "node:url";
import { REGIONS, type Region } from "../lib/regions.ts";

export type Answers = {
  address: string;
  defaultAddress: string;
  region: Region;
  clientId: string;
  clientSecret: string;
  emails: string[];
  orgIds: string[];
  writes: boolean;
};

export type EnvVar = { name: string; value: string; sensitive: boolean };

/** The environment variables the answers need. Defaults are left out, so the server's own defaults apply. */
export function planEnv(a: Answers): EnvVar[] {
  const vars: EnvVar[] = [
    { name: "GENESYS_CLIENT_ID", value: a.clientId, sensitive: false },
    { name: "GENESYS_CLIENT_SECRET", value: a.clientSecret, sensitive: true },
    { name: "ALLOWED_EMAILS", value: a.emails.join(","), sensitive: false },
  ];
  if (a.orgIds.length) vars.push({ name: "ALLOWED_ORG_IDS", value: a.orgIds.join(","), sensitive: false });
  if (a.address !== a.defaultAddress) vars.push({ name: "PUBLIC_URL", value: a.address, sensitive: false });
  if (a.region.id !== "mypurecloud.de") vars.push({ name: "DEFAULT_REGION", value: a.region.id, sensitive: false });
  if (!a.writes) vars.push({ name: "ENABLE_WRITES", value: "false", sensitive: false });
  return vars;
}

export function splitList(raw: string): string[] {
  return raw.split(/[,\s]+/).map((v) => v.trim()).filter(Boolean);
}

export function normalizeAddress(raw: string): string | null {
  try {
    const url = new URL(raw.includes("://") ? raw : `https://${raw}`);
    return url.protocol === "https:" ? url.origin : null;
  } catch {
    return null;
  }
}

// ---- terminal ----------------------------------------------------------------

const tty = process.stdout.isTTY;
const c = (code: string) => (s: string) => (tty ? `\x1b[${code}m${s}\x1b[0m` : s);
const bold = c("1");
const dim = c("2");
const green = c("32");
const cyan = c("36");
const red = c("31");

function step(n: number, title: string): void {
  console.log(`\n${cyan(`${n}/6`)} ${bold(title)}`);
}

// One reader for the whole run, queueing lines: piped input arrives before the questions do.
type Reader = ReturnType<typeof createInterface> & { _writeToOutput?: (s: string) => void };
let reader: Reader | null = null;
let muted = false;
const lines: string[] = [];
const waiting: ((line: string | null) => void)[] = [];

function nextLine(): Promise<string | null> {
  if (!reader) {
    reader = createInterface({ input: process.stdin, output: process.stdout }) as Reader;
    const write = reader._writeToOutput?.bind(reader);
    if (write) reader._writeToOutput = (s: string) => (muted ? undefined : write(s));
    reader.on("line", (line) => (waiting.length ? waiting.shift()!(line) : lines.push(line)));
    reader.on("close", () => waiting.splice(0).forEach((w) => w(null)));
  }
  if (lines.length) return Promise.resolve(lines.shift()!);
  return new Promise((resolve) => waiting.push(resolve));
}

async function ask(question: string, fallback = ""): Promise<string> {
  process.stdout.write(`  ${question}${fallback ? dim(` (${fallback})`) : ""}: `);
  const line = await nextLine();
  if (line === null) throw new Error("Input ended before setup finished.");
  return line.trim() || fallback;
}

/** Reads a line without echoing it. */
async function askHidden(question: string): Promise<string> {
  process.stdout.write(`  ${question}: `);
  muted = true;
  try {
    const line = await nextLine();
    if (line === null) throw new Error("Input ended before setup finished.");
    return line.trim();
  } finally {
    muted = false;
    process.stdout.write(`${dim("••••••")}\n`);
  }
}

async function confirm(question: string, yes = true): Promise<boolean> {
  const answer = (await ask(`${question} ${dim(yes ? "[Y/n]" : "[y/N]")}`)).toLowerCase();
  return answer === "" ? yes : answer.startsWith("y");
}

// ---- vercel ------------------------------------------------------------------

function vercel(args: string[], opts: { input?: string; quiet?: boolean; interactive?: boolean } = {}): Promise<{ code: number; out: string }> {
  return new Promise((resolve) => {
    const child = spawn("npx", ["--yes", "vercel", ...args], {
      stdio: [opts.input !== undefined ? "pipe" : opts.interactive ? "inherit" : "ignore", opts.quiet ? "pipe" : "inherit", opts.quiet ? "pipe" : "inherit"],
    });
    let out = "";
    child.stdout?.on("data", (d) => (out += d));
    child.stderr?.on("data", (d) => (out += d));
    if (opts.input !== undefined) child.stdin!.end(opts.input);
    child.on("close", (code) => resolve({ code: code ?? 1, out }));
  });
}

function linkedProject(): string | null {
  const file = ".vercel/project.json";
  if (!existsSync(file)) return null;
  try {
    const json = JSON.parse(readFileSync(file, "utf8")) as { projectName?: string };
    return json.projectName ?? null;
  } catch {
    return null;
  }
}

async function setEnv(v: EnvVar): Promise<boolean> {
  const args = ["env", "add", v.name, "--environment", "production", "--force", "--yes", v.sensitive ? "--sensitive" : "--no-sensitive"];
  const { code, out } = await vercel(args, { input: v.value, quiet: true });
  console.log(`  ${code === 0 ? green("✓") : red("✗")} ${v.name}${code === 0 ? "" : dim(`  ${out.trim().split("\n").pop()}`)}`);
  return code === 0;
}

async function deploy(): Promise<boolean> {
  console.log(dim("  Deploying to production…"));
  return (await vercel(["deploy", "--prod", "--yes"])).code === 0;
}

// ---- flow --------------------------------------------------------------------

async function main(): Promise<void> {
  console.log(`\n${bold("Genesys Cloud MCP")} ${dim("setup")}\n${dim("Links this folder to Vercel, stores the settings there and deploys. Nothing is written to the repository.")}`);

  step(1, "Vercel account");
  if ((await vercel(["whoami"], { quiet: true })).code !== 0) {
    console.log("  Signing in to Vercel…");
    if ((await vercel(["login"], { interactive: true })).code !== 0) throw new Error("Vercel sign-in did not finish.");
  }
  console.log(`  ${green("✓")} signed in`);

  step(2, "Vercel project");
  if (!linkedProject()) {
    console.log(dim("  Pick an existing project or create one; its name becomes your address <name>.vercel.app."));
    if ((await vercel(["link"], { interactive: true })).code !== 0) throw new Error("Linking the project did not finish.");
  }
  const project = linkedProject() ?? "genesys-cloud-mcp";
  console.log(`  ${green("✓")} project ${bold(project)}`);
  const defaultAddress = `https://${project}.vercel.app`;
  let address: string | null = null;
  while (!address) {
    address = normalizeAddress(await ask("Server address", defaultAddress));
    if (!address) console.log(red("  Use an https address, e.g. https://mcp.example.com"));
  }

  step(3, "Genesys Cloud region");
  REGIONS.forEach((r, i) => console.log(`  ${dim(String(i + 1).padStart(2))}  ${r.label} ${dim(r.id)}`));
  let region: Region | undefined;
  while (!region) {
    region = REGIONS[Number(await ask("Region number", "1")) - 1];
    if (!region) console.log(red(`  Pick a number from 1 to ${REGIONS.length}.`));
  }

  step(4, "Genesys OAuth client");
  console.log(`  In any org you administer in ${bold(region.label)}: ${bold("Admin → Integrations → OAuth → Add Client")}`);
  console.log(`  Grant type ${bold("Code Authorization")}, redirect URI:`);
  console.log(`\n      ${cyan(`${address}/oauth/callback`)}\n`);
  console.log(dim("  Give it the scopes the agent may use; it never gets more than your own permissions."));
  let clientId = "";
  while (!clientId) clientId = await ask("Client ID");
  let clientSecret = "";
  while (!clientSecret) clientSecret = await askHidden("Client Secret (hidden)");

  step(5, "Who may use it");
  let emails: string[] = [];
  while (!emails.length) emails = splitList(await ask("Your Genesys login email(s), comma separated"));
  console.log(dim("  Org ids: leave empty if you don't know them. The first sign-in shows the id, and this setup asks for it at the end."));
  const orgIds = splitList(await ask("Org ids, comma separated, or * for any", ""));
  const writes = await confirm("Let the agent change data (it asks before each change)?");

  step(6, "Save and deploy");
  const answers: Answers = { address, defaultAddress, region, clientId, clientSecret, emails, orgIds, writes };
  for (const v of planEnv(answers)) if (!(await setEnv(v))) throw new Error(`Could not store ${v.name} in Vercel.`);
  if (!(await deploy())) throw new Error("The deployment failed; see the output above.");

  console.log(`\n${green("✓")} ${bold("Deployed.")} Add this connector in Claude ${dim("(Settings → Connectors → Add custom connector)")}:\n\n      ${cyan(`${address}/mcp`)}\n`);
  console.log(`  Status page: ${address}`);

  if (!orgIds.length) {
    console.log(`\n  ${bold("Last step:")} connect from Claude and sign in. The page will say ${bold("Not allowed")} and show your org id.`);
    const ids = splitList(await ask("Paste the org id(s) here, or press Enter to do it later", ""));
    if (ids.length) {
      if (!(await setEnv({ name: "ALLOWED_ORG_IDS", value: ids.join(","), sensitive: false }))) throw new Error("Could not store ALLOWED_ORG_IDS.");
      if (!(await deploy())) throw new Error("The deployment failed; see the output above.");
      console.log(`\n${green("✓")} ${bold("Done.")} Connect again from Claude.`);
    } else {
      console.log(dim("  Run npm run setup again when you have it."));
    }
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  main()
    .then(() => reader?.close())
    .catch((e: unknown) => {
      console.error(`\n${red("✗")} ${e instanceof Error ? e.message : String(e)}`);
      process.exit(1);
    });
}
