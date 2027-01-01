#!/usr/bin/env node
import { main } from "../src/main.ts";

// Dev bin: runs TS directly; second arg is `isInteractive`, not dev mode. The
// command's failure code must reach the environment, since `main` no longer
// swallows it.
process.exitCode = await main(process.argv.slice(2), true);
