#!/usr/bin/env node
import { randomUUID } from "node:crypto";
import { readFile, rename, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";

async function main(args) {
  if (args.length !== 2) {
    throw new Error("Usage: whack-game-version <sdk.config.json> <release-directory>");
  }
  const [configFile, releaseDirectory] = args.map((arg) => resolve(arg));
  const rawConfig = await readFile(configFile, "utf8");
  const config = JSON.parse(rawConfig.replace(/^\uFEFF/, ""));
  if (!config || typeof config !== "object" || Array.isArray(config)) {
    throw new Error(`The SDK configuration must be a JSON object: ${configFile}`);
  }
  const { version = "1.00" } = config;
  if (typeof version !== "string" || !version.trim()) {
    throw new Error(`${configFile} must contain a non-empty "version" string`);
  }

  const destination = join(releaseDirectory, "version.json");
  const pending = `${destination}.${randomUUID()}.tmp`;
  try {
    await writeFile(pending, JSON.stringify({ version: version.trim() }, null, 2) + "\n", { flag: "wx" });
    await rename(pending, destination);
  } finally {
    await rm(pending, { force: true });
  }
  console.log(`Wrote ${destination}`);
}

try {
  await main(process.argv.slice(2));
} catch (error) {
  console.error(`whack-game-version: ${error.message}`);
  process.exitCode = 1;
}
