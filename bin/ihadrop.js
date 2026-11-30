#!/usr/bin/env node
import os from 'node:os';
import { main } from '../src/cli/main.js';
import { guardStreams } from '../src/cli/guard-streams.js';

guardStreams(process.stdout, process.stderr);

process.exitCode = await main(process.argv.slice(2), {
  stdin: process.stdin,
  stdout: process.stdout,
  stderr: process.stderr,
  env: process.env,
  cwd: process.cwd(),
  homeDir: os.homedir(),
  platform: process.platform,
});
