#!/usr/bin/env node
import { main } from "./cli.js";
import { log } from "./log.js";

try {
  await main();
} catch (e) {
  if (e instanceof Error && e.message === "SIGINT") {
    log.info("Indexer stopped by user (Ctrl+C).");
  } else {
    throw e;
  }
}

process.on("SIGINT", () => {
  log.info("Indexer stopped by user (Ctrl+C).");
  process.exit(130);
});
