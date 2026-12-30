#!/usr/bin/env node
// Self-hosted Cadence CI entrypoint: the engine lives in this directory
// because this repository ships it.
import { runCli } from "./engine.mjs";

runCli(process.argv.slice(2))
  .then((code) => process.exit(code))
  .catch((error) => {
    console.error(`cadence-ci: ${error.stack ?? error.message}`);
    process.exit(1);
  });
