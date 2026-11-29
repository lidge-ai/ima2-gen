import { parseArgs, type FlagDef, type ParsedArgs } from "../lib/args.js";
import { resolveServer, request } from "../lib/client.js";
import { err, json, out } from "../lib/output.js";
import { catalog, estimate, jobs, cancel, tools, workflows, workflowSchema, ensureRequestIdUnused } from "../lib/mediaApi.js";
import { cliErrorJson, formatMediaError, toMediaApiError } from "../lib/mediaErrors.js";
import { printModels } from "../lib/media/catalogCmd.js";
import { runBody, pairs, type Dict } from "../lib/media/common.js";
import { submit } from "../lib/media/runCmd.js";
import { keyCommand } from "../lib/media/keysCmd.js";
import { jobCommand } from "../lib/media/jobCmd.js";
import { workflowInput } from "../lib/media/workflowCmd.js";
import { studioCommand } from "../lib/media/studioCmd.js";
import { mcpCommand, printMcp } from "../lib/media/mcpCmd.js";
import { actionCommand, actionsCommand, printActions } from "../lib/media/actionCmd.js";
import { parsePolicyOpt, policyCommand, printPolicy } from "../lib/media/policyCmd.js";
import { printProvider, providerCommand } from "../lib/media/providerCmd.js";

const HELP = `ima2 media models [--kind image|video|audio] [--vendor V] [--task T] [--model ID] [--adapter ID] [--keyed] [--max-usd N] [--policy direct-first|cheapest|subscription-first] [--json]
ima2 media estimate --model ID --task TASK [run options] [--policy direct-first|cheapest|subscription-first] [--price-variant V] [--json]
ima2 media run --model ID --task TASK [--prompt TEXT] [--adapter ID] [--policy direct-first|cheapest|subscription-first] [--duration N] [--resolution R] [--quality Q] [--aspect A] [--seed N] [--audio|--no-audio] [--negative TEXT] [--count N] [--input role=path|https-url|filename]... [--mask-convention vendor|repaint-white] [--vendor-option key=value]... [--vendor-json JSON] [--request-id ID] [--no-wait] [--quiet] [--out DIR] [--json]
ima2 media policy [get | set <direct-first|cheapest|subscription-first>] [--json]
ima2 media provider [presets | list | add <id> [--preset NAME] [--label NAME] [--base-url URL] [--wire W] [--route R] [--api-key KEY|$ENV] [--auth-header H] [--key-optional] [--allow-private-network] [--header K=V]... [--model spec]... | test <id> | remove <id> [--yes]] [--json]
ima2 media status ID | wait ID [--timeout SEC] | result ID [--out DIR] | jobs [--all] | cancel ID
ima2 media keys | keys set VOCABULARY (--key-stdin | --stdin-json) [--extra name=value]... | keys validate VOCABULARY [--key-stdin | --stdin-json] [--extra name=value]... | keys delete VOCABULARY [--yes]
ima2 media mcp [status [PROVIDER]] | mcp connect PROVIDER [--no-open] [--wait] [--timeout SEC] | mcp refresh PROVIDER | mcp disconnect PROVIDER [--yes] | mcp models PROVIDER | mcp add <id> --transport http|stdio [--label NAME] [--endpoint URL] [--auth oauth|bearer|none] [--token KEY|$ENV] [--command CMD] [--arg ARG]... [--env K=V]... [--allow-private-network] [--image-tool NAME] [--video-tool NAME] [--audio-tool NAME] [--poll-tool NAME] [--job-id-field PATH] [--status-field PATH] [--output-field PATH] [--model spec]... | mcp remove <id> [--yes]
ima2 media actions [--provider runway|higgsfield] [--json]
ima2 media action ID [--input role=path|https-url|filename]... [--param key=value]... [--params-json JSON] [--request-id ID] [--no-wait] [--quiet] [--out DIR] [--json]
ima2 media workflows | workflow ID --schema | workflow ID [--input name=value]... [--slot-model slot=model]... [--slot-route slot=route]... [--estimate] [--request-id ID] [--no-wait] [--quiet] [--out DIR]
ima2 media studios | studio open NAME [--no-open] | studio default NAME
ima2 media tools
All commands accept --server URL and --json. Secrets are read from stdin only and never printed; --extra takes non-secret fields only.
Billed: run, billed action, and workflow without --estimate. --max-usd on models filters by the cheapest published price; it is not a spending limit.`;
const boolean = { type: "boolean" }, string = { type: "string" }, repeat = { type: "string", repeatable: true };
const FLAGS: Record<string, FlagDef> = { server: string, json: boolean, help: { ...boolean, short: "h" }, kind: string,
  model: string, task: string, prompt: string, adapter: string, policy: string, duration: string, resolution: string, quality: string, aspect: string,
  seed: string, audio: boolean, "no-audio": boolean, negative: string, count: string, input: repeat,
  "vendor-option": repeat, "no-wait": boolean, out: string, all: boolean, estimate: boolean, "key-stdin": boolean, extra: repeat,
  vendor: string, keyed: boolean, "max-usd": string, "price-variant": string, "vendor-json": string, "request-id": string, "mask-convention": string,
  quiet: boolean, timeout: string, "stdin-json": boolean, yes: boolean, schema: boolean, "slot-model": repeat, "slot-route": repeat,
  "no-open": boolean, wait: boolean, provider: string, param: repeat, "params-json": string,
  preset: string, label: string, "base-url": string, wire: string, route: string, "api-key": string, "auth-header": string,
  "key-optional": boolean, "allow-private-network": boolean, header: repeat,
  transport: string, endpoint: string, auth: string, token: string, command: string, arg: repeat, env: repeat,
  "image-tool": string, "video-tool": string, "audio-tool": string, "poll-tool": string,
  "job-id-field": string, "status-field": string, "output-field": string };
const RUN_FLAGS = "model task prompt adapter policy duration resolution quality aspect seed audio no-audio negative count input vendor-option mask-convention".split(" ");
const LEGACY = "kind model task prompt adapter duration resolution quality aspect seed audio no-audio negative count input vendor-option no-wait out all estimate key-stdin extra".split(" ");
const PROVIDER_ADD_FLAGS = ["preset", "label", "base-url", "wire", "route", "api-key", "auth-header", "key-optional", "allow-private-network", "header", "model"];
const MCP_ADD_FLAGS = ["transport", "label", "endpoint", "auth", "token", "command", "arg", "env", "allow-private-network", "image-tool", "video-tool", "audio-tool", "poll-tool", "job-id-field", "status-field", "output-field", "model"];
const ALLOWED: Record<string, string[]> = {
  models: [...LEGACY, "vendor", "keyed", "max-usd", "policy"], run: [...LEGACY, "policy", "vendor-json", "request-id", "quiet", "mask-convention"],
  jobs: LEGACY, cancel: LEGACY, keys: [...LEGACY, "stdin-json", "yes"], workflows: LEGACY,
  workflow: [...LEGACY, "schema", "slot-model", "slot-route", "request-id", "quiet"],
  estimate: [...RUN_FLAGS, "price-variant", "vendor-json"], status: [], wait: ["timeout"], result: ["out"],
  studios: [], studio: ["no-open"], tools: [],
  policy: [],
  provider: [...PROVIDER_ADD_FLAGS, "yes"],
  mcp: ["no-open", "wait", "timeout", "yes", ...MCP_ADD_FLAGS],
  actions: ["provider"],
  action: ["input", "param", "params-json", "request-id", "no-wait", "quiet", "out"],
};
function validate(argv: string[], args: ParsedArgs): void {
  if (args._unknown.length) throw new Error(`Unknown option: ${args._unknown.join(", ")}`);
  if (argv.some((arg) => arg.startsWith("--yes="))) throw new Error("--yes does not take a value");
  const sub = args.positional[0] ?? "", action = args.positional[1];
  if (sub === "keys" && args.yes && action !== "delete") throw new Error("--yes requires keys delete");
  if (sub === "provider" && args.yes && action !== "remove") throw new Error("--yes requires provider remove");
  if (sub === "provider" && action !== "add" && args._present.some((flag) => PROVIDER_ADD_FLAGS.includes(flag))) {
    throw new Error("Provider configuration flags require provider add");
  }
  if (sub === "mcp" && args.yes && action !== "disconnect" && action !== "remove") {
    throw new Error("--yes requires mcp disconnect or mcp remove");
  }
  if (sub === "mcp" && action !== "add" && args._present.some((flag) => MCP_ADD_FLAGS.includes(flag))) {
    throw new Error("MCP provider configuration flags require mcp add");
  }
  if (sub === "mcp" && (args.wait || args["no-open"] || args.timeout !== undefined) && action !== "connect") {
    throw new Error("--wait, --no-open, and --timeout require mcp connect");
  }
  for (const flag of args._present) if (!["server", "json", "help", ...(ALLOWED[sub] ?? [])].includes(flag)) throw new Error(`Invalid --${flag} for ${sub}`);
}
async function workflow(base: string, id: string, args: ParsedArgs): Promise<unknown> {
  if (args.schema) return workflowSchema(base, id);
  if (!args.estimate && args["request-id"]) await ensureRequestIdUnused(base, String(args["request-id"]));
  const values = await workflowInput(base, id, args.input);
  const models = pairs(args["slot-model"]), routes = pairs(args["slot-route"]);
  const selection = { ...(Object.keys(models).length && { models }), ...(Object.keys(routes).length && { routes }) };
  const body = Object.keys(selection).length ? { values, selection } : { values };
  if (args.estimate) return request(base, `/api/workflows/${encodeURIComponent(id)}/estimate`, { method: "POST", body });
  return submit(base, `/api/workflows/${encodeURIComponent(id)}`, body, args);
}
async function execute(base: string, args: ParsedArgs): Promise<unknown> {
  const [sub, id] = args.positional;
  if (sub === "models") {
    if (args.kind && !["image", "video", "audio"].includes(String(args.kind))) throw new Error("Invalid --kind");
    const maxUsd = args["max-usd"] === undefined ? undefined : Number(args["max-usd"]);
    if (maxUsd !== undefined && !Number.isFinite(maxUsd)) throw new Error("Invalid --max-usd");
    const policy = parsePolicyOpt(args.policy);
    return catalog(base, { ...(args.kind && { kind: String(args.kind) }), ...(args.vendor && { vendor: String(args.vendor) }),
      ...(args.task && { task: String(args.task) }), ...(args.model && { model: String(args.model) }),
      ...(args.adapter && { adapter: String(args.adapter) }), ...(args.keyed && { keyed: true }),
      ...(maxUsd !== undefined && { maxUsd }), ...(policy && { policy }) });
  }
  if (sub === "estimate") {
    const policy = parsePolicyOpt(args.policy);
    return estimate(base, { ...await runBody(base, args), ...(args["price-variant"] && { priceVariant: args["price-variant"] }), ...(policy && { policy }) });
  }
  if (sub === "run") {
    if (args["request-id"]) await ensureRequestIdUnused(base, String(args["request-id"]));
    return submit(base, "/api/media", await runBody(base, args), args);
  }
  if (sub === "policy") return policyCommand(base, args);
  if (sub === "provider") return providerCommand(base, args);
  if (sub === "jobs") return jobs(base, Boolean(args.all));
  if (sub === "cancel" && id) return cancel(base, id);
  if (["status", "wait", "result"].includes(sub ?? "") && id) return jobCommand(base, sub!, id, args);
  if (sub === "keys") return keyCommand(base, args);
  if (sub === "mcp") return mcpCommand(base, args);
  if (sub === "actions") return actionsCommand(base, args);
  if (sub === "action") return actionCommand(base, args);
  if (sub === "workflows") return workflows(base);
  if (sub === "workflow" && id) return workflow(base, id, args);
  if (sub === "studios") return studioCommand(base, args);
  if (sub === "studio") return studioCommand(base, args);
  if (sub === "tools") return tools(base);
  throw new Error("Unknown media command; run ima2 media --help");
}
async function printSchema(base: string, id: string, data: Dict): Promise<void> {
  const list = await request<{ workflows: Dict[] }>(base, "/api/workflows");
  const fields = (list.workflows.find((w) => w.id === id)?.fields ?? []) as Dict[];
  const schema = (data.schema ?? data) as Dict;
  const properties = (schema.properties ?? {}) as Dict;
  const required = Array.isArray(schema.required) ? schema.required : [];
  out("name  type  required  constraints  help");
  for (const [name, value] of Object.entries(properties)) {
    const prop = value as Dict, field = fields.find((f) => f.name === name);
    const { type, ...constraints } = prop;
    out(`${name}  ${String(type ?? "")}  ${required.includes(name) ? "yes" : "no"}  ${JSON.stringify(constraints)}  ${String(field?.help ?? "")}`);
  }
}
export default async function mediaCmd(argv: string[]): Promise<void> {
  const beforeDash = argv.slice(0, argv.indexOf("--") < 0 ? argv.length : argv.indexOf("--"));
  if (!argv.length || beforeDash.some((arg) => arg === "--help" || arg === "-h")) { out(HELP); return; }
  let args = parseArgs(argv, { flags: FLAGS });
  if (args.positional[0] === "provider" || args.positional[0] === "mcp") {
    args = parseArgs(argv, { flags: { ...FLAGS, model: repeat } });
  }
  try {
    validate(argv, args);
    const server = await resolveServer({ serverFlag: args.server });
    const result = await execute(server.base, args) as Dict;
    if (args.json) json(result);
    else if (args.positional[0] === "models") printModels(result);
    else if (args.positional[0] === "policy") printPolicy(result);
    else if (args.positional[0] === "provider") printProvider(result, args.positional[1]);
    else if (args.positional[0] === "mcp") printMcp(result);
    else if (args.positional[0] === "actions") printActions(result);
    else if (args.positional[0] === "workflow" && args.schema) await printSchema(server.base, args.positional[1]!, result);
    else if (args.positional[0] === "studio" && args.positional[1] === "open") out(String(result.url));
    else if (args.positional[0] === "studios") {
      out(`defaultUi: ${String(result.defaultUi ?? "")}`);
      out("name  built  url");
      for (const studio of result.studios as Dict[]) out(`${String(studio.name)}  ${studio.built ? "yes" : "no"}  ${String(studio.url)}`);
    }
    else if (Array.isArray(result.paths)) for (const path of result.paths as string[]) out(path);
    else out(JSON.stringify(result, null, 2));
  } catch (error) {
    const e = toMediaApiError(error);
    if (args.json) json(cliErrorJson(e)); else err(formatMediaError(e));
    process.exitCode = 1;
  }
}
