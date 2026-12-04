#!/usr/bin/env node
// Scripted stand-in for an agent CLI, used only by tests.
// FAKE_AGENT_SCRIPT is a JSON array of steps executed in order:
//   {print: s}  {raw: s}  {rawRepeat: [char, count]}  {stderr: s}  {sleep: ms}  {exit: n}
//   {spawnChildThatIgnoresSigterm: pidFile}  {spawnDetachedPipeHolder: ms}  {dumpEnvTo: path}  {echoArgvTo: path}  {readStdinTo: path}
import { spawn } from 'node:child_process';
import fs from 'node:fs';

const steps = JSON.parse(process.env.FAKE_AGENT_SCRIPT ?? '[]');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const write = (stream, s) => new Promise((r) => stream.write(s, r));

async function readStdin() {
  const chunks = [];
  for await (const c of process.stdin) chunks.push(c);
  return Buffer.concat(chunks).toString('utf8');
}

for (const step of steps) {
  if ('print' in step) await write(process.stdout, `${step.print}\n`);
  else if ('raw' in step) await write(process.stdout, step.raw);
  else if ('rawRepeat' in step) await write(process.stdout, String(step.rawRepeat[0]).repeat(step.rawRepeat[1]));
  else if ('stderr' in step) await write(process.stderr, `${step.stderr}\n`);
  else if ('sleep' in step) await sleep(step.sleep);
  else if ('exit' in step) process.exit(step.exit);
  else if ('spawnChildThatIgnoresSigterm' in step) {
    const child = spawn(process.execPath, ['-e', "process.on('SIGTERM',()=>{});setInterval(()=>{},1000)"], { stdio: 'inherit' });
    fs.writeFileSync(step.spawnChildThatIgnoresSigterm, String(child.pid));
    await sleep(150); // let the grandchild install its handler
  } else if ('spawnDetachedPipeHolder' in step) {
    // A descendant in its own process group that keeps our stdout/stderr open after we exit.
    spawn(process.execPath, ['-e', `setTimeout(()=>{}, ${Number(step.spawnDetachedPipeHolder)})`], { stdio: 'inherit', detached: true }).unref();
  } else if ('dumpEnvTo' in step) fs.writeFileSync(step.dumpEnvTo, JSON.stringify(process.env));
  else if ('echoArgvTo' in step) fs.writeFileSync(step.echoArgvTo, JSON.stringify(process.argv.slice(2)));
  else if ('readStdinTo' in step) fs.writeFileSync(step.readStdinTo, await readStdin());
}
