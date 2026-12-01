#!/usr/bin/env node
import { spawnSync } from 'node:child_process';

import { isolatedToolCommand, shellCallLimit, shellEnd, toolLauncherEnvironment, toolShell } from './opencode-tool-sandbox.mjs';

let isolated;
try {
  isolated = isolatedToolCommand(toolShell(), process.argv.slice(2), process.cwd(), true, process.env);
} catch (error) {
  console.error(`tool sandbox refused to start: ${error.message}`);
  process.exit(125);
}
const limit = shellCallLimit(process.env);
const ended = shellEnd(spawnSync(isolated.command, isolated.args, {
  env: toolLauncherEnvironment(process.env),
  stdio: 'inherit',
  ...limit,
}), limit);
if (ended.said) console.error(ended.said);
process.exit(ended.code);
