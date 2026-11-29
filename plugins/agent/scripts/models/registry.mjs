import { randomBytes } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import process from "node:process";

import { userConfigFile } from "../lib/state.mjs";

// The registry of named models. Each entry runs on a harness driver; the plugin makes one provider
// per entry. Built-in entries ship with the plugin; user entries live in `models.json` beside the
// user configuration, so a model added in one workspace is known in every workspace.

const ID_PATTERN = /^[a-z][a-z0-9-]{1,23}$/;
const KEY_VARIABLE_PATTERN = /^[A-Z_][A-Z0-9_]*$/;
const MODELS_FILE_NAME = "models.json";
const MODELS_FILE_VERSION = 1;

/** The harnesses an entry can run on. */
export const HARNESSES = Object.freeze(["pi"]);
/** Ids that name the plugin's own providers or the host, never an entry. */
export const RESERVED_IDS = Object.freeze(["claude", "codex", "agy"]);

function builtIn(fields) {
  return Object.freeze({ family: fields.id, harness: "pi", launcher: null, configDir: null, ...fields });
}

export const BUILT_IN_MODELS = Object.freeze([
  builtIn({ id: "deepseek", label: "DeepSeek", model: "deepseek/deepseek-v4-pro", keyVariable: "DEEPSEEK_API_KEY" }),
  builtIn({ id: "glm", label: "GLM", model: "zai/glm-5.3", keyVariable: "ZAI_API_KEY" })
]);

/** The user entries file: `models.json` in the folder of the user configuration. */
export function modelsFile() {
  return path.join(path.dirname(userConfigFile()), MODELS_FILE_NAME);
}

function isObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function nonEmptyString(value) {
  return typeof value === "string" && value.trim() !== "";
}

/**
 * The reason `entry` cannot be registered, naming the field, or null when it can. `takenIds` are
 * the ids already in use besides the reserved ones.
 */
export function validateEntry(entry, takenIds = []) {
  if (!isObject(entry)) {
    return "entry: must be an object";
  }
  const { id } = entry;
  if (typeof id !== "string" || !ID_PATTERN.test(id)) {
    return `id: ${JSON.stringify(id ?? null)} must be a lowercase letter followed by 1 to 23 lowercase letters, digits or hyphens`;
  }
  if (RESERVED_IDS.includes(id)) {
    return `id: "${id}" is reserved (reserved ids: ${RESERVED_IDS.join(", ")})`;
  }
  if ([...takenIds].includes(id)) {
    return `id: "${id}" is already registered`;
  }
  if (!HARNESSES.includes(entry.harness)) {
    return `harness: ${JSON.stringify(entry.harness ?? null)} is not a known harness (known: ${HARNESSES.join(", ")})`;
  }
  if (!nonEmptyString(entry.model) || /\s/.test(entry.model)) {
    return "model: must be a model id without spaces, such as provider/model";
  }
  if (entry.label !== undefined && entry.label !== null && !nonEmptyString(entry.label)) {
    return "label: must be non-empty text";
  }
  if (entry.family !== undefined && entry.family !== null && (typeof entry.family !== "string" || !ID_PATTERN.test(entry.family))) {
    return `family: ${JSON.stringify(entry.family)} must follow the id rule`;
  }
  if (entry.family === "claude") {
    return 'family: "claude" names the host\'s own seats; a registered model cannot be a council seat of that family';
  }
  if (entry.keyVariable !== undefined && entry.keyVariable !== null && (typeof entry.keyVariable !== "string" || !KEY_VARIABLE_PATTERN.test(entry.keyVariable))) {
    return `keyVariable: ${JSON.stringify(entry.keyVariable)} must be an environment variable name`;
  }
  for (const field of ["launcher", "configDir"]) {
    if (entry[field] !== undefined && entry[field] !== null) {
      return `${field}: must be null for the ${entry.harness} harness`;
    }
  }
  return null;
}

// An entry with every field present and its defaults applied.
function normalizeEntry(entry) {
  return Object.freeze({
    id: entry.id,
    label: nonEmptyString(entry.label) ? entry.label : entry.id,
    family: entry.family ?? entry.id,
    harness: entry.harness,
    model: entry.model,
    keyVariable: entry.keyVariable ?? null,
    launcher: null,
    configDir: null
  });
}

// The stored entries as written: `{ models, error }`, `models` null when the file cannot be used.
function readStoredModels(file) {
  let text;
  try {
    text = fs.readFileSync(file, "utf8");
  } catch (error) {
    return error.code === "ENOENT" ? { models: [], error: null } : { models: null, error: error.message };
  }
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    return { models: null, error: error.message };
  }
  if (!isObject(parsed) || !Array.isArray(parsed.models)) {
    return { models: null, error: 'the file must hold an object with a "models" array' };
  }
  return { models: parsed.models, error: null };
}

/**
 * The valid user entries, normalised. `error` is the reason the file could not be read, or the
 * reasons some of its entries were skipped, else null; `file` is the entries file.
 */
export function readUserModels() {
  const file = modelsFile();
  const stored = readStoredModels(file);
  if (!stored.models) {
    return { entries: [], error: stored.error, file };
  }
  const taken = BUILT_IN_MODELS.map((entry) => entry.id);
  const entries = [];
  const problems = [];
  stored.models.forEach((entry, index) => {
    const problem = validateEntry(entry, taken);
    if (problem) {
      problems.push(`entry ${index + 1}: ${problem}`);
      return;
    }
    taken.push(entry.id);
    entries.push(normalizeEntry(entry));
  });
  return { entries, error: problems.length > 0 ? problems.join("; ") : null, file };
}

/** Every registered entry: the built-in ones, then the valid user entries. */
export function listModels() {
  return [...BUILT_IN_MODELS, ...readUserModels().entries];
}

// The stored entries for a change, or an Error naming the file when it cannot be read.
function storedModelsForChange(file) {
  const stored = readStoredModels(file);
  if (!stored.models) {
    throw new Error(`The model entries file ${file} cannot be read: ${stored.error}. Fix or remove it first.`);
  }
  return stored.models;
}

// Writes the whole entries file through a temporary file and a rename.
function writeStoredModels(file, models) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const temporary = `${file}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
  try {
    fs.writeFileSync(temporary, `${JSON.stringify({ version: MODELS_FILE_VERSION, models }, null, 2)}\n`, "utf8");
    fs.renameSync(temporary, file);
  } catch (error) {
    fs.rmSync(temporary, { force: true });
    throw error;
  }
}

/**
 * Adds a user entry from `fields` and returns it normalised. Throws an Error whose message is the
 * exit text when the fields are invalid or the file cannot be read; the file is then unchanged.
 */
export function addUserModel(fields) {
  const file = modelsFile();
  const stored = storedModelsForChange(file);
  const taken = [...BUILT_IN_MODELS.map((entry) => entry.id), ...readUserModels().entries.map((entry) => entry.id)];
  const candidate = isObject(fields) ? { launcher: null, configDir: null, ...fields } : fields;
  const problem = validateEntry(candidate, taken);
  if (problem) {
    throw new Error(`Cannot add the model: ${problem}.`);
  }
  const entry = normalizeEntry(candidate);
  writeStoredModels(file, [...stored, { ...entry }]);
  return entry;
}

/**
 * Removes the user entry `id`. Returns false when no user entry has that id. Throws an Error whose
 * message is the exit text for a built-in id or an entries file that cannot be read.
 */
export function removeUserModel(id) {
  if (BUILT_IN_MODELS.some((entry) => entry.id === id)) {
    throw new Error(`Cannot remove "${id}": it is a built-in model.`);
  }
  const file = modelsFile();
  const stored = storedModelsForChange(file);
  const kept = stored.filter((entry) => !(isObject(entry) && entry.id === id));
  if (kept.length === stored.length) {
    return false;
  }
  writeStoredModels(file, kept);
  return true;
}
