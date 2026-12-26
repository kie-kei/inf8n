#!/usr/bin/env node
import { remote } from "./client.ts";

process.umask(0o077);

const usage = `Set INF8N_URL and INF8N_TOKEN. Commands return JSON.

  inf8n start [--task TEXT]
  inf8n run SESSION_ID CODE  (use - for stdin)
  inf8n push WORKSPACE LOCAL PATH [--if-version N] [--mime TYPE]
  inf8n pull WORKSPACE PATH LOCAL`;

const [command, ...args] = process.argv.slice(2);
if (!command || command === "--help" || command === "-h") {
  console.log(usage);
} else if (command === "start" || command === "run" || command === "push" || command === "pull") {
  try {
    console.log(JSON.stringify(await remote(command, args)));
  } catch (error) {
    console.error(error instanceof Error ? error.message : "Command failed");
    process.exitCode = 1;
  }
} else {
  console.error(usage);
  process.exitCode = 1;
}
