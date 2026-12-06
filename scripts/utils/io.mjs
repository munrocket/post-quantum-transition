import { mkdir, readFile, writeFile, access } from "node:fs/promises";
import path from "node:path";

export async function readJson(filePath, fallback) {
  try {
    const text = await readFile(filePath, "utf8");
    return JSON.parse(text);
  } catch {
    return fallback;
  }
}

/** Pretty-printed by default (readable diffs). Pass `{ pretty: false }` to minify. */
export async function writeJson(filePath, value, { pretty = true } = {}) {
  await mkdir(path.dirname(filePath), { recursive: true });
  const body = pretty ? `${JSON.stringify(value, null, 2)}\n` : `${JSON.stringify(value)}\n`;
  await writeFile(filePath, body, "utf8");
}

export async function fileExists(filePath) {
  try {
    await access(filePath);
    return true;
  } catch {
    return false;
  }
}
