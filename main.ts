/**
 * Entrypoint: wire the sprint sniper into the harness shim and run it.
 * Node 22 runs this TypeScript as-is; nothing to build or install.
 */

import { runBot } from "./vendor/makefun-bot.ts";
import { createSprintBot } from "./strategy.ts";

await runBot(createSprintBot());
