#!/usr/bin/env node
/** CLI: a local dashboard, one bounded campaign, or JSON campaign validation. */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { createLab } from './server.mjs';
import { validateCampaign } from './contracts.mjs';
import { preflightCampaignRepairs } from './clarifications.mjs';
import { createServiceStack } from './services.mjs';

const args = process.argv.slice(2);
const option = (name, fallback) => {
  const index = args.indexOf(name);
  return index < 0 ? fallback : args[index + 1];
};
const configPath = option('--config', process.env.ROLEPLAY_CONFIG);
const config = configPath
  ? JSON.parse(readFileSync(resolve(configPath), 'utf8'))
  : {};
const command = args[0] ?? 'serve';
try {
  if (command === 'doctor') {
    const stack = createServiceStack(config);
    const result = await stack.check();
    // Reachable is not enough: a configured model can still be refused.
    if (result.services?.coreAi?.ok) {
      result.inference = await stack.verifyInference();
      result.ready = result.ready && result.inference.ok;
    }
    console.log(JSON.stringify(result, null, 2));
    process.exitCode = result.ready ? 0 : 1;
  } else if (command === 'repair-preflight') {
    const campaign = validateCampaign(
      JSON.parse(readFileSync(resolve(args[1]), 'utf8')),
    );
    const target = config.targets?.[campaign.target];
    if (!target) throw new Error('Unknown configured target');
    const result = preflightCampaignRepairs(
      campaign,
      target.repairContracts,
      createServiceStack(config).repairAdapter,
    );
    console.log(JSON.stringify(result, null, 2));
    process.exitCode = result.ready ? 0 : 1;
  } else if (command === 'validate') {
    const campaign = validateCampaign(
      JSON.parse(readFileSync(resolve(args[1]), 'utf8')),
    );
    console.log(
      JSON.stringify({
        valid: true,
        roles: campaign.roles.length,
        scenarios: campaign.scenarios.length,
      }),
    );
  } else {
    const lab = createLab(config, {
      directory: resolve(
        option('--runs', process.env.ROLEPLAY_RUNS_DIR ?? '.roleplay-runs'),
      ),
    });
    if (command === 'run') {
      // The lease is released on every exit of a run, including a launch that
      // throws ("QA scope is reserved", "Unknown configured target"). Left
      // behind, the next run in this directory blames a process that is gone.
      try {
        await runOnce(lab);
      } finally {
        lab.dispose();
      }
    } else {
      if (command !== 'serve')
        throw new Error(
          'Use serve, run <campaign.json>, validate <campaign.json>, repair-preflight <campaign.json>, or doctor',
        );
      const port = Number(option('--port', process.env.PORT ?? 4318));
      const host = option('--host', process.env.ROLEPLAY_HOST ?? '127.0.0.1');
      lab.server.listen(port, host, () =>
        console.log(
          `Conversation Roleplay: http://127.0.0.1:${lab.server.address().port}`,
        ),
      );
      let shuttingDown = false;
      const shutdown = async () => {
        if (shuttingDown) return;
        shuttingDown = true;
        lab.quiesce();
        lab.server.close();
        lab.server.closeAllConnections();
        await Promise.race([
          Promise.allSettled(
            [...lab.runs.values()].map((run) => run.completion),
          ),
          new Promise((resolve) => setTimeout(resolve, 2500)),
        ]);
        // Release immediately before exit, including when an open SSE stream or
        // aborted provider request would otherwise keep the close callback waiting.
        lab.dispose();
        process.exit(0);
      };
      process.on('SIGINT', shutdown);
      process.on('SIGTERM', shutdown);
    }
  }
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}

async function runOnce(lab) {
  const campaign = JSON.parse(readFileSync(resolve(args[1]), 'utf8'));
  if (args.includes('--demo')) campaign.target = 'demo';
  const run = await lab.launch(campaign);
  run.on('update', (snapshot) => {
    const event = snapshot.events.at(-1);
    if (['step.finished', 'run.finished'].includes(event?.type))
      console.log(JSON.stringify(event));
  });
  const result = await run.completion;
  console.log(
    JSON.stringify({
      id: result.id,
      status: result.status,
      demo: result.demo,
      qualified: result.qualified,
      summary: result.summary,
    }),
  );
  process.exitCode = result.status === 'completed' ? 0 : 1;
}
