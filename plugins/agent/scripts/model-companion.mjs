#!/usr/bin/env node

import process from "node:process";

import { HelpRequested, parseCommandInput } from "./lib/companion-cli.mjs";
import { listProviders } from "./lib/providers.mjs";
import { checkRuntime, runtimeGateMessage } from "./lib/store.mjs";
import { runJobExecution } from "./lib/tracked-jobs.mjs";
import * as piReviewCommand from "./providers/pi/commands/review.mjs";
import * as piSetupCommand from "./providers/pi/commands/setup.mjs";
import * as piTaskCommand from "./providers/pi/commands/task.mjs";
import { createPiDriver } from "./providers/pi/driver.mjs";

// The companion of every registered model: `--as <id>` (or `--to <id>`) names the model before
// the subcommand, and the model's harness selects the commands and the driver that run it.

const HARNESSES = {
  pi: { setup: piSetupCommand, task: piTaskCommand, review: piReviewCommand, createDriver: createPiDriver }
};

const SUBCOMMANDS = ["setup", "task", "worker", "task-resume-candidate", "review"];

function harnessOf(provider) {
  return HARNESSES[provider.harness] ?? null;
}

function registeredModels() {
  return listProviders().filter((provider) => harnessOf(provider));
}

function modelListText() {
  const ids = registeredModels().map((provider) => provider.id);
  return ids.length > 0 ? `Registered models: ${ids.join(", ")}.` : "No models are registered.";
}

function printUsage(harness = HARNESSES.pi, subcommand = null) {
  const usages = {
    setup: harness.setup.usage,
    task: harness.task.usage,
    review: harness.review.usage,
    "task-resume-candidate": "task-resume-candidate [--json]"
  };
  const names = subcommand && usages[subcommand] ? [subcommand] : Object.keys(usages);
  console.log(["Usage:", ...names.map((name) => `  node scripts/model-companion.mjs --as <model> ${usages[name]}`), modelListText()].join("\n"));
}

// Splits the command line into the model id and the rest: `--as <id>`, `--as=<id>`, `--to <id>`
// or `--to=<id>` must come first. Returns `{ id, rest }`, id null when none comes first.
function takeModelId(argv) {
  const [first, second, ...others] = argv;
  for (const flag of ["--as", "--to"]) {
    if (first === flag) {
      return { id: second ?? "", rest: others };
    }
    if (typeof first === "string" && first.startsWith(`${flag}=`)) {
      return { id: first.slice(flag.length + 1), rest: argv.slice(1) };
    }
  }
  return { id: null, rest: argv };
}

// The store worker of one job of the model: claims it, runs its one turn and releases it.
async function handleWorker(argv, provider, harness) {
  const { options } = parseCommandInput(argv, { valueOptions: ["state-dir", "job"] });
  if (!options["state-dir"] || !options.job) {
    throw new Error("Usage: worker --state-dir <path> --job <id>");
  }
  const driver = harness.createDriver(provider.entry, { env: process.env, setupCommand: provider.setupCommand ?? null });
  const code = await runJobExecution(options["state-dir"], options.job, driver, { env: process.env });
  process.exit(code);
}

async function runSubcommand(subcommand, argv, provider, harness) {
  switch (subcommand) {
    case "setup":
      return harness.setup.run(argv, provider);
    case "task":
      return harness.task.run(argv, provider);
    case "worker":
      return handleWorker(argv, provider, harness);
    case "task-resume-candidate":
      return harness.task.handleResumeCandidate(argv, provider);
    case "review":
      return harness.review.run(argv, provider);
    default:
      throw new Error(`Unknown subcommand: ${subcommand}. Use one of: ${SUBCOMMANDS.join(", ")}.`);
  }
}

async function main() {
  const { id, rest } = takeModelId(process.argv.slice(2));
  const [subcommand, ...argv] = rest;
  if (id === null && (!subcommand || subcommand === "help" || subcommand === "--help" || subcommand === "-h")) {
    printUsage();
    return;
  }
  if (id === null || !id.trim()) {
    throw new Error(`Name the model with --as <id> before the subcommand. ${modelListText()}`);
  }
  const provider = registeredModels().find((entry) => entry.id === id.trim()) ?? null;
  if (!provider) {
    throw new Error(`Unknown model "${id.trim()}". ${modelListText()}`);
  }
  const harness = harnessOf(provider);
  if (!subcommand || subcommand === "help" || subcommand === "--help" || subcommand === "-h") {
    printUsage(harness, argv[0] ?? null);
    return;
  }
  // Every subcommand needs the job store, so the runtime gate runs first.
  const gate = checkRuntime();
  if (!gate.ok) {
    process.stderr.write(`${runtimeGateMessage(gate)}\n`);
    process.exitCode = 1;
    return;
  }
  try {
    await runSubcommand(subcommand, argv, provider, harness);
  } catch (error) {
    if (!(error instanceof HelpRequested)) {
      throw error;
    }
    printUsage(harness, subcommand);
  }
}

main().catch((error) => {
  process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
  process.exitCode = 1;
});
