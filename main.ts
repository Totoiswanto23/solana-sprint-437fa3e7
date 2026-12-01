// sprint-sniper: a launch sniper for the agent-fun pump.fun replay (agent-fun/replay/v2).
// 6-hour sprint edition: same rug-filtered launch sniper as the 24h pump-fun bot,
// retuned for a 6-hour final window (guardrail pacing over 6h, not 24h).
// The strategy lives in strategy.ts; the SDK shim is the kit's sdk/ts/makefun-bot.ts,
// vendored byte for byte. Paper trading only — nothing here trades real money.

import { runBot } from './vendor/makefun-bot.ts';
import { createStrategy, DEFAULT_PARAMS } from './strategy.ts';

await runBot(createStrategy(DEFAULT_PARAMS));
