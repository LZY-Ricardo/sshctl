#!/usr/bin/env node
import fs from 'node:fs';
import process from 'node:process';
import readline from 'node:readline';
import { startCollector, parseCollectInterval, keepAliveForCollector } from '../src/collector.mjs';
import { startMcpServer } from '../src/mcp.mjs';
import { callTool } from '../src/tools.mjs';

const [cmd, ...rest] = process.argv.slice(2);
const usage = 'usage: sshctl list | exec <alias> <command> | script <alias> <file|-> | batch <alias> <jsonFile|-> [--continue] | upload <alias> <localPath> <remotePath> | download <alias> <remotePath> <localPath> | logs <alias> <systemd|docker|file> <target> [lines] [warn|error|all] [context] [--no-dedupe] | read <alias> <path> [offset] [limit] | write <alias> <path> <contentFile|-> | cron-list <alias> | cron-add <alias> <schedule> <command> | cron-remove <alias> <line> | probe <alias> | cluster <alias,alias,...> <command> | tunnel <alias> <remoteHost> <remotePort> [localPort] | tunnel-close <id> | snapshot <alias> [limit] | snapshot-all | audit [alias] [limit] | session-open <alias> [pty] | collect [intervalSec] | collect --once | mcp';

function parseRead(rest) {
  if (rest.length < 2 || rest.length > 4) throw new Error('read needs <alias> <path> [offset] [limit]');
  const offset = rest[2] === undefined ? undefined : Number(rest[2]);
  const limit = rest[3] === undefined ? undefined : Number(rest[3]);
  if ((offset !== undefined && !Number.isInteger(offset)) || (limit !== undefined && !Number.isInteger(limit))) {
    throw new Error('read offset and limit must be integers');
  }
  return ['ssh_read', { alias: rest[0], path: rest[1], ...(offset === undefined ? {} : { offset }), ...(limit === undefined ? {} : { limit }) }];
}

function readInput(file) {
  try {
    return fs.readFileSync(file === '-' ? 0 : file, 'utf8');
  } catch (err) {
    throw new Error(`cannot read content file: ${err.message}`);
  }
}

function parseBatch(rest) {
  if (rest.length !== 2 && !(rest.length === 3 && rest[2] === '--continue')) {
    throw new Error('batch needs <alias> <jsonFile|-> [--continue]');
  }
  const input = readInput(rest[1]);
  try {
    return ['ssh_batch', { alias: rest[0], commands: JSON.parse(input), stopOnError: rest.length === 2 }];
  } catch (err) {
    if (err instanceof SyntaxError) throw new Error('batch input must be a JSON array of commands');
    throw err;
  }
}

function parseCli(cmd, rest) {
  if (cmd === 'list') return ['ssh_list', {}];
  if (cmd === 'snapshot-all') return ['ssh_snapshot_all', {}];
  if (cmd === 'read') return parseRead(rest);
  if (cmd === 'logs') {
    const disableDedupe = rest.length > 3 && rest.at(-1) === '--no-dedupe';
    if (disableDedupe) rest.pop();
    if (rest.length < 3 || rest.length > 6) throw new Error('logs needs alias, source, target and optional lines, level, context and --no-dedupe');
    const [alias, source, target, lines, level, context] = rest;
    return ['ssh_logs', {
      alias, source, target, level, dedupe: !disableDedupe,
      lines: lines === undefined ? undefined : Number(lines), context: context === undefined ? undefined : Number(context),
    }];
  }
  if (cmd === 'write') {
    if (rest.length !== 3) throw new Error('write needs <alias> <path> <contentFile|->');
    return ['ssh_write', { alias: rest[0], path: rest[1], content: readInput(rest[2]) }];
  }
  if (cmd === 'script') {
    if (rest.length !== 2) throw new Error('script needs <alias> <file|->');
    return ['ssh_script', { alias: rest[0], script: readInput(rest[1]) }];
  }
  if (cmd === 'batch') return parseBatch(rest);
  if (cmd === 'cron-list') {
    if (rest.length !== 1) throw new Error('cron-list needs <alias>');
    return ['ssh_cron_list', { alias: rest[0] }];
  }
  if (cmd === 'cron-add') {
    if (rest.length < 3) throw new Error('cron-add needs <alias> <schedule> <command>');
    return ['ssh_cron_add', { alias: rest[0], schedule: rest[1], command: rest.slice(2).join(' ') }];
  }
  if (cmd === 'cron-remove') {
    if (rest.length < 2) throw new Error('cron-remove needs <alias> <line>');
    return ['ssh_cron_remove', { alias: rest[0], line: rest.slice(1).join(' ') }];
  }
  if (cmd === 'audit') {
    if (rest.length > 2) throw new Error('audit needs [alias] [limit]');
    const limit = rest[1] === undefined ? undefined : Number(rest[1]);
    if (limit !== undefined && !Number.isFinite(limit)) throw new Error('audit limit must be a number');
    return ['ssh_audit', { ...(rest[0] === undefined ? {} : { alias: rest[0] }), ...(limit === undefined ? {} : { limit }) }];
  }
  if (cmd === 'probe') {
    if (rest.length !== 1) throw new Error('probe needs <alias>');
    return ['ssh_probe', { alias: rest[0] }];
  }
  if (cmd === 'snapshot') {
    if (rest.length < 1 || rest.length > 2) throw new Error('snapshot needs <alias> [limit]');
    const limit = rest[1] === undefined ? undefined : Number(rest[1]);
    if (limit !== undefined && !Number.isFinite(limit)) throw new Error('snapshot limit must be a number');
    return ['ssh_snapshot', { alias: rest[0], limit }];
  }
  if (cmd === 'cluster') {
    if (rest.length < 2) throw new Error('cluster needs <alias,alias,...> <command>');
    const aliases = rest[0].split(',').map((a) => a.trim()).filter(Boolean);
    return ['ssh_cluster', { aliases, command: rest.slice(1).join(' ') }];
  }
  if (cmd === 'tunnel') {
    if (rest.length < 3 || rest.length > 4) throw new Error('tunnel needs <alias> <remoteHost> <remotePort> [localPort]');
    const [alias, remoteHost, remotePort, localPort] = rest;
    const args = { alias, remoteHost, remotePort: Number(remotePort) };
    if (localPort !== undefined) args.localPort = Number(localPort);
    return ['ssh_tunnel', args];
  }
  if (cmd === 'tunnel-close') {
    if (rest.length !== 1) throw new Error('tunnel-close needs <id>');
    return ['ssh_tunnel_close', { id: rest[0] }];
  }
  if (cmd === 'session-open') {
    if (rest.length < 1 || rest.length > 2) throw new Error('session-open needs <alias> [pty]');
    if (rest[1] !== undefined && rest[1] !== 'pty') throw new Error('session-open second argument must be "pty"');
    return ['ssh_session_open', { alias: rest[0], ...(rest[1] === 'pty' ? { mode: 'pty' } : {}) }];
  }
  if (cmd === 'exec') {
    if (rest.length < 2) throw new Error('exec needs <alias> <command>');
    return ['ssh_exec', { alias: rest[0], command: rest.slice(1).join(' ') }];
  }
  if (cmd === 'upload' || cmd === 'download') {
    if (rest.length !== 3) throw new Error(`${cmd} needs <alias> <${cmd === 'upload' ? 'localPath remotePath' : 'remotePath localPath'}>`);
    const [alias, a, b] = rest;
    return [cmd === 'upload' ? 'ssh_upload' : 'ssh_download', cmd === 'upload' ? { alias, localPath: a, remotePath: b } : { alias, remotePath: a, localPath: b }];
  }
  throw new Error(`unknown command: ${cmd ?? '(none)'}`);
}

// Foreground REPL: each stdin line is a command in the session, each reply is one JSON line. Ctrl+C or EOF ends it.
async function runSessionRepl(id) {
  process.stdout.write(JSON.stringify({ id }) + '\n');
  const lines = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
  for await (const line of lines) {
    if (!line.trim()) continue;
    process.stdout.write(JSON.stringify(await callTool('ssh_session_exec', { id, command: line })) + '\n');
  }
}

if (cmd === 'collect') {
  if (rest.length === 1 && rest[0] === '--once') {
    const { runCollectOnce } = await import('../src/collector.mjs');
    const summary = await runCollectOnce();
    process.stdout.write(JSON.stringify(summary) + '\n');
    process.exit(summary.every((item) => item.ok) ? 0 : 1);
  }
  const intervalSec = rest.length === 0 ? parseCollectInterval(process.env.SSHCTL_COLLECT_SEC) || 60 : Number(rest[0]);
  if (rest.length > 1 || !Number.isFinite(intervalSec) || intervalSec <= 0) {
    process.stderr.write(`sshctl: collect needs an optional positive intervalSec\n${usage}\n`);
    process.exit(2);
  }
  startCollector({ intervalSec });
  keepAliveForCollector();
} else if (cmd === 'mcp') {
  const collectSec = parseCollectInterval(process.env.SSHCTL_COLLECT_SEC);
  if (collectSec) startCollector({ intervalSec: collectSec });
  startMcpServer();
} else {
  let pair;
  try {
    pair = parseCli(cmd, rest);
  } catch (err) {
    process.stderr.write(`sshctl: ${err.message}\n${usage}\n`);
    process.exit(2);
  }
  const [tool, args] = pair;
  try {
    const result = await callTool(tool, args);
    if (tool === 'ssh_session_open' && result.id) {
      await runSessionRepl(result.id);
      process.exit(0);
    }
    await new Promise((resolve, reject) => {
      process.stdout.write(JSON.stringify(result) + '\n', (error) => error ? reject(error) : resolve());
    });
    if (tool === 'ssh_session_open') process.exit(1);
    if (tool === 'ssh_cluster') process.exit(result.results.every((r) => r.exitCode === 0) ? 0 : 1);
    if (tool === 'ssh_tunnel' && !result.error) process.exit(0);
    if (['ssh_exec', 'ssh_script', 'ssh_batch', 'ssh_logs'].includes(tool)) process.exit(result.exitCode ?? 1);
    if (tool === 'ssh_probe' && result.error) process.exit(typeof result.exitCode === 'number' && result.exitCode !== 0 ? result.exitCode : 1);
    if (tool === 'ssh_cron_list') process.exit(result.error ? 1 : 0);
    if (tool === 'ssh_cron_add' || tool === 'ssh_cron_remove') process.exit(result.ok ? 0 : 1);
    if (tool === 'ssh_tunnel_close') process.exit(result.closed ? 0 : 1);
    if (tool === 'ssh_read' || tool === 'ssh_write') process.exit(0);
    // Detached tunnels outlive this process; ssh_tunnel_close is the way to stop one.
    if (!['ssh_list', 'ssh_probe', 'ssh_snapshot', 'ssh_snapshot_all', 'ssh_audit', 'ssh_tunnel_list', 'ssh_tunnel_close'].includes(tool) && !result.ok) process.exit(typeof result.exitCode === 'number' && result.exitCode !== 0 ? result.exitCode : 1);
  } catch (err) {
    process.stderr.write(`sshctl: ${err.message}\n`);
    process.exit(2);
  }
}
