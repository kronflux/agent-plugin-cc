import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import process from "node:process";

import { getPluginDataDir } from "./host.mjs";

// Where the user config file is. This module imports nothing that leads to the provider list, so
// a provider's own modules can read a user setting without an import cycle.

// The temp directory is shared by all users on POSIX systems, so the fallback root is per user.
export const FALLBACK_STATE_ROOT_DIR = path.join(
  os.tmpdir(),
  typeof process.getuid === "function" ? `agent-plugin-${process.getuid()}` : "agent-plugin"
);
const USER_CONFIG_FILE_NAME = "user-config.json";

// Claude Code keeps a plugin's data in <profile>/plugins/data/<plugin> and deletes that folder
// when the plugin is uninstalled. User settings must outlive a reinstall, so for such a data
// folder they live in <profile>/agent-plugin instead; `profileSettingsDir` is that folder, or null
// for a data folder of any other shape.
function profileSettingsDir(pluginDataDir) {
  const dataRoot = path.dirname(pluginDataDir);
  const pluginsDir = path.dirname(dataRoot);
  if (path.basename(dataRoot) !== "data" || path.basename(pluginsDir) !== "plugins") {
    return null;
  }
  return path.join(path.dirname(pluginsDir), "agent-plugin");
}

// The user config file inside the plugin data folder (or the fallback state root), where earlier
// versions kept it.
function dataUserConfigFile() {
  return path.join(getPluginDataDir() || FALLBACK_STATE_ROOT_DIR, USER_CONFIG_FILE_NAME);
}

/**
 * The user config file: <profile>/agent-plugin/user-config.json for a plugin data folder inside
 * a Claude Code profile, else in the plugin data folder, else in the fallback state root.
 */
export function userConfigFile() {
  const pluginDataDir = getPluginDataDir();
  const settingsDir = pluginDataDir ? profileSettingsDir(path.resolve(pluginDataDir)) : null;
  return settingsDir ? path.join(settingsDir, USER_CONFIG_FILE_NAME) : dataUserConfigFile();
}

/**
 * The file to read the user config from: its place in the profile, or, while that does not exist,
 * the file an earlier version wrote into the plugin data folder.
 */
export function readableUserConfigFile(file) {
  const earlier = dataUserConfigFile();
  return earlier !== file && !fs.existsSync(file) && fs.existsSync(earlier) ? earlier : file;
}

/**
 * One key of the user config: undefined when the file is missing, and undefined with one warning
 * per file and process when it does not parse or has another version.
 */
const warnedFiles = new Set();

export function readUserConfigKey(key) {
  const profileFile = userConfigFile();
  // An update that runs meanwhile moves the earlier file into the profile, so a failed read of
  // the earlier file is followed by one of the profile file.
  for (const file of [...new Set([readableUserConfigFile(profileFile), profileFile])]) {
    let text;
    try {
      text = fs.readFileSync(file, "utf8");
    } catch {
      // Missing or unreadable: the next file, if any, is tried.
      continue;
    }
    let stored = null;
    try {
      stored = JSON.parse(text);
    } catch {
      stored = null;
    }
    if (stored && typeof stored === "object" && !Array.isArray(stored) && stored.version === 1) {
      return stored[key];
    }
    // A file that exists but cannot be used is named once, because its settings are then not applied.
    if (!warnedFiles.has(file)) {
      warnedFiles.add(file);
      process.stderr.write(`warning: could not use ${file}; the user setting ${key} is not applied\n`);
    }
    return undefined;
  }
  return undefined;
}
