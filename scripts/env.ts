import { promises as fs } from "node:fs";

function setEnvIfMissing(key: string, value: string) {
  if (process.env[key] !== undefined) {
    return;
  }
  process.env[key] = value;
}

export async function loadEnvFile(filePath: string): Promise<void> {
  const content = await fs.readFile(filePath, "utf8").catch(() => "");
  if (!content.trim()) {
    return;
  }

  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) {
      continue;
    }
    const eq = line.indexOf("=");
    if (eq <= 0) {
      continue;
    }
    const key = line.slice(0, eq).trim();
    let value = line.slice(eq + 1).trim();
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
      value = value.slice(1, -1);
    }
    if (!key) {
      continue;
    }
    setEnvIfMissing(key, value);
  }
}

