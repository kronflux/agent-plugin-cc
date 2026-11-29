import fs from "node:fs";
import path from "node:path";
import process from "node:process";

import { outputCommandResult, parseCommandInput, resolveCommandCwd, resolveCommandWorkspace } from "../../../lib/companion-cli.mjs";
import { delegationLines, describeDelegation, planDelegationSetting } from "../../../lib/model-selection.mjs";
import { binaryAvailable } from "../../../lib/process.mjs";
import { parseSetupArguments, settingSources } from "../../../lib/settings.mjs";
import { getConfig, setConfig, updateUserConfig } from "../../../lib/state.mjs";
import { findWindowsExecutable, readWindowsEnv } from "../../../lib/system-tools.mjs";
import { findPi, piInstallMessage, piModelReady, piVersionWarning } from "../runtime.mjs";
import { readPiSettings } from "./task.mjs";

export const usage = "setup [--scope project|user] [--model <id|default>] [--effort <level>] [--pi-path <path|default>] [--agent-dir <path|default>] [--json]";

/** The sentence every Pi setup report carries. */
export const FULL_ACCESS_NOTE = "--write on this model means full access; Pi has no sandbox.";

const SANDBOX_REFUSAL =
  "Pi has two modes, read-only and full access: setup has no --write-sandbox, and a task with --write runs with full access.";
const USER_SETUP_ATTEMPTS = 3;

function isFile(target) {
  try {
    return fs.statSync(target).isFile();
  } catch {
    return false;
  }
}

/**
 * Where Git Bash is, which Pi's bash tool needs on Windows: the usual Git for Windows folders,
 * the `bin` folder beside the git on PATH, then a `bash.exe` on PATH outside the Windows folder
 * (whose bash.exe starts WSL). Returns `{ needed, found, path }`; off Windows nothing is needed.
 */
export function findGitBash(env = process.env, { fileExists = isFile } = {}) {
  if (process.platform !== "win32") {
    return { needed: false, found: true, path: null };
  }
  const candidates = [];
  for (const variable of ["PROGRAMFILES", "PROGRAMW6432", "PROGRAMFILES(X86)"]) {
    const root = readWindowsEnv(env, variable);
    if (root) {
      candidates.push(path.win32.join(root, "Git", "bin", "bash.exe"));
    }
  }
  const localAppData = readWindowsEnv(env, "LOCALAPPDATA");
  if (localAppData) {
    candidates.push(path.win32.join(localAppData, "Programs", "Git", "bin", "bash.exe"));
  }
  const git = findWindowsExecutable("git", env, { acceptBatch: false, fileExists });
  if (git) {
    // git.exe sits in `<Git>\cmd` or `<Git>\mingw64\bin`.
    const folder = path.win32.dirname(git);
    candidates.push(path.win32.join(folder, "..", "bin", "bash.exe"), path.win32.join(folder, "..", "..", "bin", "bash.exe"));
  }
  for (const candidate of candidates) {
    if (fileExists(candidate)) {
      return { needed: true, found: true, path: path.win32.normalize(candidate) };
    }
  }
  const windowsFolder = String(readWindowsEnv(env, "SYSTEMROOT") ?? readWindowsEnv(env, "WINDIR") ?? "").toLowerCase();
  const onPath = findWindowsExecutable("bash.exe", env, { acceptBatch: false, fileExists });
  if (onPath && !(windowsFolder && onPath.toLowerCase().startsWith(windowsFolder))) {
    return { needed: true, found: true, path: onPath };
  }
  return { needed: true, found: false, path: null };
}

// The model and effort part of a settings entry, for comparing two entries.
function delegationPart(entry) {
  return entry ? { model: entry.model ?? null, effort: entry.effort ?? null } : null;
}

// A `--pi-path` or `--agent-dir` value: "default" clears it, anything else is stored as an
// absolute path resolved against the command's working folder `cwd`.
function pathOption(value, cwd) {
  if (value === undefined) {
    return undefined;
  }
  const text = String(value).trim();
  return text === "" || text.toLowerCase() === "default" ? null : path.resolve(cwd, text);
}

/**
 * The model's new settings entry: `planned` (from planDelegationSetting) decides model and effort,
 * else the current entry keeps them; `piPath` and `agentDir` are the given values, else the current
 * ones. An entry without either path is what the delegation setting alone would store.
 */
export function mergePiEntry(current, planned, paths) {
  const piPath = paths.piPath !== undefined ? paths.piPath : current?.piPath ?? null;
  const agentDir = paths.agentDir !== undefined ? paths.agentDir : current?.agentDir ?? null;
  const delegation = planned ? planned.value : delegationPart(current);
  if (!piPath && !agentDir) {
    return delegation;
  }
  return { model: delegation?.model ?? null, effort: delegation?.effort ?? null, ...(piPath ? { piPath } : {}), ...(agentDir ? { agentDir } : {}) };
}

// Writes the user-scope entry in one locked update. A plan that keeps the stored model is written
// only while the locked config still holds the model and effort it was planned from; otherwise it
// is planned again, at most three times.
async function storeUserEntry(provider, workspaceRoot, cwd, options, paths) {
  for (let attempt = 1; ; attempt += 1) {
    const planned = await planDelegationSetting(provider, workspaceRoot, cwd, options, { scope: "user" });
    let changed = false;
    updateUserConfig((config) => {
      const current = config.models?.[provider.id] ?? null;
      if (planned?.dependsOnCurrent && JSON.stringify(delegationPart(current)) !== JSON.stringify(delegationPart(planned.base))) {
        changed = true;
        return config;
      }
      return { ...config, models: { ...config.models, [provider.id]: mergePiEntry(current, planned, paths) } };
    });
    if (!changed) {
      return planned;
    }
    if (attempt >= USER_SETUP_ATTEMPTS) {
      throw new Error("The user setting of this model kept changing during setup; nothing was written. Run setup again.");
    }
  }
}

/**
 * The setup command of model `provider`: stores `--model`, `--effort`, `--pi-path` and
 * `--agent-dir` in the model's settings entry of the scope, then reports whether Pi is found, its
 * version, whether it lists the model, whether Git Bash is found, and the delegation model.
 */
export async function handleSetup(argv, provider) {
  if (argv.some((arg) => arg === "--write-sandbox" || String(arg).startsWith("--write-sandbox="))) {
    throw new Error(SANDBOX_REFUSAL);
  }
  const options = parseSetupArguments(argv, {
    parse: parseCommandInput,
    usage,
    valueOptions: ["cwd", "model", "effort", "pi-path", "agent-dir"],
    booleanOptions: ["json"]
  });
  const cwd = resolveCommandCwd(options);
  const workspaceRoot = resolveCommandWorkspace(options);
  const actionsTaken = [];
  const userScope = options.scope === "user";
  const where = userScope ? "in every workspace without its own setting" : `in ${workspaceRoot}`;
  const paths = { piPath: pathOption(options["pi-path"], cwd), agentDir: pathOption(options["agent-dir"], cwd) };
  const givesPaths = paths.piPath !== undefined || paths.agentDir !== undefined;

  let planned = null;
  if (userScope) {
    planned = await storeUserEntry(provider, workspaceRoot, cwd, options, paths);
  } else {
    planned = await planDelegationSetting(provider, workspaceRoot, cwd, options);
    if (planned || givesPaths) {
      const models = getConfig(workspaceRoot).models ?? {};
      setConfig(workspaceRoot, "models", { ...models, [provider.id]: mergePiEntry(models[provider.id] ?? null, planned, paths) });
    }
  }
  for (const warning of planned?.warnings ?? []) {
    process.stderr.write(`${warning}\n`);
  }
  if (planned) {
    actionsTaken.push(planned.action);
  }
  for (const [key, label] of [["piPath", "Pi script"], ["agentDir", "Pi agent folder"]]) {
    if (paths[key] !== undefined) {
      actionsTaken.push(paths[key] ? `The ${label} of ${provider.label} is now ${paths[key]} ${where}.` : `The ${label} of ${provider.label} is now found by default ${where}.`);
    }
  }

  const settings = readPiSettings(provider, workspaceRoot);
  const node = binaryAvailable("node", ["--version"], { cwd });
  const pi = findPi({ env: process.env, setting: settings.piPath });
  const delegation = await describeDelegation(provider, workspaceRoot, cwd);
  const model = delegation.model ?? provider.entry.model;
  const readiness = pi
    ? piModelReady(pi, { ...provider.entry, model }, { env: process.env, agentDir: settings.agentDir, cwd })
    : { ok: false, detail: "skipped: Pi was not found" };
  const gitBash = findGitBash(process.env);
  const versionWarning = pi ? piVersionWarning(pi.version) : null;

  const nextSteps = [];
  if (!pi) {
    nextSteps.push(settings.piPath ? `The Pi path setting ${settings.piPath} does not lead to Pi. ${piInstallMessage(provider.id, { setupCommand: provider.setupCommand })}` : piInstallMessage(provider.id, { setupCommand: provider.setupCommand }));
  } else if (!readiness.ok) {
    nextSteps.push(readiness.detail);
  }
  if (gitBash.needed && !gitBash.found) {
    nextSteps.push("Install Git for Windows, whose Git Bash Pi's bash tool needs in --write jobs.");
  }
  const report = {
    ready: Boolean(pi) && readiness.ok,
    model: { id: provider.id, label: provider.label, model: provider.entry.model, keyVariable: provider.entry.keyVariable ?? null },
    node,
    pi: { found: Boolean(pi), script: pi?.script ?? null, version: pi?.version ?? null, versionWarning },
    readiness: { ok: readiness.ok, detail: readiness.detail },
    gitBash,
    settings,
    sources: settingSources(delegation, null),
    delegation,
    notes: [FULL_ACCESS_NOTE],
    contracts: provider.contractSummary(pi?.version ?? null),
    actionsTaken,
    nextSteps
  };
  const lines = [
    `# ${provider.label} Setup`,
    "",
    `Status: ${report.ready ? "ready" : "needs attention"}`,
    "",
    "Checks:",
    `- node: ${node.detail}`,
    `- pi: ${pi ? `${pi.script} (version ${pi.version ?? "unknown"})` : "not found"}`,
    ...(versionWarning ? [`- pi version: ${versionWarning}`] : []),
    `- model: ${readiness.detail}`,
    `- git bash: ${!gitBash.needed ? "not needed on this platform" : gitBash.found ? gitBash.path : "not found"}`,
    `- agent folder: ${settings.agentDir ?? "Pi's default"}`,
    ...delegationLines(delegation, { chosenBy: provider.label }),
    "",
    FULL_ACCESS_NOTE,
    "",
    "Cleanup:",
    ...report.contracts.map((line) => `- ${line}`)
  ];
  if (actionsTaken.length > 0) {
    lines.push("", "Actions taken:", ...actionsTaken.map((action) => `- ${action}`));
  }
  if (nextSteps.length > 0) {
    lines.push("", "Next steps:", ...nextSteps.map((step) => `- ${step}`));
  }
  outputCommandResult(report, `${lines.join("\n")}\n`, options.json);
}

export const run = handleSetup;
