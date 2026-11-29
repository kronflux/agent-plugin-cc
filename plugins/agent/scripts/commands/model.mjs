import { HelpRequested, normalizeArgv, outputCommandResult, parseCommandInput } from "../lib/companion-cli.mjs";
import { resetProviders } from "../lib/providers.mjs";
import { addUserModel, BUILT_IN_MODELS, readUserModels, removeUserModel } from "../models/registry.mjs";

// `model`: the registered models listed, and the user's own entries added and removed. Built-in
// entries ship with the plugin; user entries live in the entries file beside the user settings.

export const usage =
  "model list [--json] | model add <id> --harness <harness> --model <provider/model> [--label <text>] [--family <id>] [--key-variable <NAME>] [--json] | model remove <id> [--json]";

const ADD_OPTIONS = Object.freeze({ harness: "harness", model: "model", label: "label", family: "family", "key-variable": "keyVariable" });

function escapeCell(value) {
  return String(value ?? "")
    .replace(/\|/g, "\\|")
    .replace(/\r?\n/g, " ")
    .trim();
}

function parse(argv, valueOptions = []) {
  const { options, positionals } = parseCommandInput(argv, { valueOptions, booleanOptions: ["json"], split: false });
  const unknown = positionals.find((token) => token.startsWith("--"));
  if (unknown) {
    throw new Error(`Unknown option for model: ${unknown}`);
  }
  return { options, positionals };
}

function listedEntry(entry, source) {
  return { id: entry.id, label: entry.label, family: entry.family, harness: entry.harness, model: entry.model, keyVariable: entry.keyVariable ?? null, source };
}

/** The registered models, built-in then user, with the entries file and its read error. */
export function modelListReport() {
  const user = readUserModels();
  return {
    models: [...BUILT_IN_MODELS.map((entry) => listedEntry(entry, "built-in")), ...user.entries.map((entry) => listedEntry(entry, "user"))],
    file: user.file,
    error: user.error
  };
}

/** The text form of `model list`: a table of the entries, then the entries file and any error. */
export function renderModelList(report) {
  const lines = [
    "# Models",
    "",
    "| id | label | family | harness | model | source |",
    "|---|---|---|---|---|---|",
    ...report.models.map((entry) => `| ${[entry.id, entry.label, entry.family, entry.harness, entry.model, entry.source].map(escapeCell).join(" | ")} |`),
    "",
    `User entries file: ${report.file}`
  ];
  if (report.error) {
    lines.push(`The user entries file could not be read in full: ${report.error}`);
  }
  return `${lines.join("\n")}\n`;
}

function runList(argv) {
  const { options, positionals } = parse(argv);
  if (positionals.length > 0) {
    throw new Error(`Unexpected argument for model list: ${positionals[0]}`);
  }
  const report = modelListReport();
  outputCommandResult(report, renderModelList(report), options.json);
}

function runAdd(argv) {
  const { options, positionals } = parse(argv, Object.keys(ADD_OPTIONS));
  if (positionals.length !== 1) {
    throw new Error("Provide one model id: model add <id> --harness <harness> --model <provider/model>.");
  }
  const fields = { id: positionals[0] };
  for (const [option, field] of Object.entries(ADD_OPTIONS)) {
    if (options[option] !== undefined) {
      fields[field] = options[option];
    }
  }
  const entry = addUserModel(fields);
  resetProviders();
  const added = listedEntry(entry, "user");
  outputCommandResult(
    { status: "added", model: added },
    `Added model "${added.id}": label ${added.label}, family ${added.family}, harness ${added.harness}, model ${added.model}.\n`,
    options.json
  );
}

function runRemove(argv) {
  const { options, positionals } = parse(argv);
  if (positionals.length !== 1) {
    throw new Error("Provide one model id: model remove <id>.");
  }
  const [id] = positionals;
  if (!removeUserModel(id)) {
    throw new Error(`No user model "${id}" is registered.`);
  }
  resetProviders();
  outputCommandResult({ status: "removed", id }, `Removed model "${id}".\n`, options.json);
}

const ACTIONS = { list: runList, add: runAdd, remove: runRemove };

export async function run(argv) {
  // A slash command passes its arguments as one string.
  const [action, ...rest] = normalizeArgv(argv);
  if (!action || action === "--help" || action === "-h") {
    throw new HelpRequested();
  }
  if (!Object.hasOwn(ACTIONS, action)) {
    throw new Error(`Unknown model action: ${action}. Use list, add or remove.`);
  }
  ACTIONS[action](rest);
}
