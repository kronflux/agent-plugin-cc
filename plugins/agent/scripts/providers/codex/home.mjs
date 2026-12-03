import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import process from "node:process";

import { readUserConfigKey } from "../../lib/user-config-file.mjs";

// Codex keeps its threads, login and settings in one folder, its home. A thread exists only in the
// home it was created in, so `codex resume <id>` finds it only when Codex runs with that home.
// The user setting `codexHome` names the home every Codex process of this plugin uses; without it
// the plugin's Codex uses CODEX_HOME from the environment, or <home>/.codex.
const HOME_VARIABLE = "CODEX_HOME";

/** The Codex home stored in the user settings, or null when none is stored. */
export function storedCodexHome() {
  const value = readUserConfigKey("codexHome");
  return typeof value === "string" && value.trim() ? value : null;
}

/**
 * The Codex home a Codex process started with `env` uses, and where that choice comes from:
 * "setting" (the user setting), "environment" (CODEX_HOME) or "default" (<home>/.codex).
 * @returns {{ path: string, source: "setting" | "environment" | "default" }}
 */
export function resolveCodexHome(env = process.env) {
  const stored = storedCodexHome();
  if (stored) {
    return { path: path.resolve(stored), source: "setting" };
  }
  const fromEnv = env[HOME_VARIABLE];
  if (typeof fromEnv === "string" && fromEnv.trim()) {
    return { path: path.resolve(fromEnv), source: "environment" };
  }
  return { path: path.join(os.homedir(), ".codex"), source: "default" };
}

/**
 * The environment for a Codex process: `env` itself when no Codex home is stored, else a copy
 * whose CODEX_HOME is the stored home. On Windows a variable of the same name in another case is
 * removed from the copy, because the process would otherwise receive both.
 */
export function codexEnv(env = process.env) {
  const stored = storedCodexHome();
  if (!stored) {
    return env;
  }
  if (!isDirectory(path.resolve(stored))) {
    throw new Error(
      `The Codex home ${path.resolve(stored)}, stored with \`/agent:codex-setup --codex-home\`, is not an existing folder. Make it available again, store another with \`/agent:codex-setup --codex-home <folder>\`, or clear the setting with \`/agent:codex-setup --codex-home default\`.`
    );
  }
  const next = { ...env };
  for (const key of Object.keys(next)) {
    if (key !== HOME_VARIABLE && key.toUpperCase() === HOME_VARIABLE) {
      delete next[key];
    }
  }
  next[HOME_VARIABLE] = path.resolve(stored);
  return next;
}

function isDirectory(folder) {
  try {
    return fs.statSync(folder).isDirectory();
  } catch {
    return false;
  }
}

/** Whether `home` holds what a used Codex home holds: a config.toml or a sessions folder. */
export function looksLikeCodexHome(home) {
  return fs.existsSync(path.join(home, "config.toml")) || isDirectory(path.join(home, "sessions"));
}

/**
 * Checks a `--codex-home` value. "default" answers null, which clears the setting. Any other
 * value must name an existing folder and answers its absolute path. Throws an error that names
 * the value otherwise.
 */
export function checkCodexHome(value, cwd = process.cwd()) {
  const text = String(value ?? "").trim();
  if (!text) {
    throw new Error("--codex-home needs a folder path, or `default` to clear the setting.");
  }
  if (text.toLowerCase() === "default") {
    return null;
  }
  const expanded = text === "~" || /^~[\\/]/.test(text) ? path.join(os.homedir(), text.slice(1)) : text;
  const resolved = path.resolve(cwd, expanded);
  if (!isDirectory(resolved)) {
    throw new Error(`--codex-home ${resolved} is not an existing folder. Give the folder Codex uses as its home (the one that holds its config.toml and sessions).`);
  }
  return resolved;
}

/** One line that says which Codex home is in use and why. */
export function describeCodexHome({ path: home, source }) {
  const reason = source === "setting" ? "user setting" : source === "environment" ? "CODEX_HOME" : "Codex default";
  return `${home} (${reason})`;
}
