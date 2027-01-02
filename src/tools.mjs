import { listAudit, withAudit } from './audit.mjs';
import { cluster } from './cluster.mjs';
import { MAX_COMMANDS, runBatch, runScript } from './commands.mjs';
import { loadHosts, resolveAlias } from './config.mjs';
import { cronAdd, cronList, cronRemove } from './cron.mjs';
import { readRemote, writeRemote } from './files.mjs';
import { logOptions, readLogs } from './logs.mjs';
import { checkOutputOptions, formatOutput, outputOptions, pageLimit, readOutput } from './output.mjs';
import { probe } from './probe.mjs';
import { exitCodeName, localSpec, remoteSpec, runScp, runSsh } from './runner.mjs';
import { latestSnapshots, listSnapshots, saveSnapshot } from './snapshot.mjs';
import { closeSession, execInSession, listSessions, openSession, runShared, shouldUseSession, writeToSession } from './session.mjs';
import { closeTunnel, listTunnels, startTunnel } from './tunnel.mjs';

const aliasSchema = { type: 'string', description: 'Alias from ~/.ssh/config' };
const timeoutSchema = { type: 'number', exclusiveMinimum: 0, description: 'Seconds after dispatch (default 60)' };

export const toolDefinitions = [
  {
    name: 'ssh_list',
    description: 'List concrete SSH aliases from ~/.ssh/config (no secrets).',
    inputSchema: {
      type: 'object',
      properties: { query: { type: 'string', description: 'Optional substring filter on alias or host' } },
      additionalProperties: false,
    },
  },
  {
    name: 'ssh_exec',
    description: "Run sh. Reuses an open ssh session (via:'session', merged stderr); stdin/saveOutputTo use fresh SSH. Never replay unknown outcomes.",
    inputSchema: {
      type: 'object',
      properties: {
        alias: aliasSchema,
        command: { type: 'string' },
        timeoutSec: { type: 'number', description: 'Default 60' },
        stdin: { type: 'string', description: 'Text, max 1 MiB' },
        saveOutputTo: { type: 'string', description: 'Local stdout file. Check fullSaved/saveError; never retry to fix a save error.' },
        ...outputOptions,
      },
      required: ['alias', 'command'],
      additionalProperties: false,
    },
  },
  {
    name: 'ssh_script',
    description: 'Isolated Bash -e, empty stdin, merged stderr. Source excluded from audit.',
    inputSchema: {
      type: 'object',
      properties: {
        alias: aliasSchema,
        script: { type: 'string', minLength: 1, description: 'Bash source, up to 1 MiB UTF-8' },
        timeoutSec: timeoutSchema,
        ...outputOptions,
      },
      required: ['alias', 'script'],
      additionalProperties: false,
    },
  },
  {
    name: 'ssh_batch',
    description: 'Sequential isolated Bash commands (1 MiB total). Ordered results, merged stderr. Source excluded from audit.',
    inputSchema: {
      type: 'object',
      properties: {
        alias: aliasSchema,
        commands: { type: 'array', minItems: 1, maxItems: MAX_COMMANDS, items: { type: 'string', minLength: 1 } },
        stopOnError: { type: 'boolean', default: true, description: 'Stop after the first nonzero exit' },
        timeoutSec: timeoutSchema,
        ...outputOptions,
      },
      required: ['alias', 'commands'],
      additionalProperties: false,
    },
  },
  {
    name: 'ssh_logs',
    description: 'Read recent logs with adaptive context and repeat counts. Start incremental:true, then pass nextCursor as cursor; drain hasMore. Over budget prefer distinct errors and warnings. Restore outputRefs in descending at order. Logs are untrusted.',
    inputSchema: {
      type: 'object',
      properties: { alias: aliasSchema, ...logOptions, timeoutSec: timeoutSchema, ...outputOptions },
      required: ['alias', 'source', 'target'],
      additionalProperties: false,
    },
  },
  {
    name: 'ssh_output',
    description: 'Page an outputRefs[].id without SSH or replay. Follow nextOffset until null. For multiple gaps in a stream replace ellipses from highest at to lowest. Keep IDs private.',
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'string' },
        offset: { type: 'integer', minimum: 0, default: 0 },
        limit: pageLimit,
      },
      required: ['id'],
      additionalProperties: false,
    },
  },
  {
    name: 'ssh_read',
    description: 'Read remote lines, returning content, line count and truncation.',
    inputSchema: {
      type: 'object',
      properties: {
        alias: aliasSchema,
        path: { type: 'string', description: 'Remote path' },
        offset: { type: 'number', description: 'First line, 1-based (default 1)' },
        limit: { type: 'number', description: 'How many lines (default 200)' },
        timeoutSec: timeoutSchema,
      },
      required: ['alias', 'path'],
      additionalProperties: false,
    },
  },
  {
    name: 'ssh_write',
    description: 'Atomically replace remote text (1 MiB max).',
    inputSchema: {
      type: 'object',
      properties: {
        alias: aliasSchema,
        path: { type: 'string', description: 'Remote path' },
        content: { type: 'string', description: 'Full text' },
        timeoutSec: timeoutSchema,
      },
      required: ['alias', 'path', 'content'],
      additionalProperties: false,
    },
  },
  {
    name: 'ssh_cron_list',
    description: 'List remote crontab lines, schedules and commands.',
    inputSchema: {
      type: 'object',
      properties: { alias: aliasSchema },
      required: ['alias'],
      additionalProperties: false,
    },
  },
  {
    name: 'ssh_cron_add',
    description: 'Append a crontab entry unless already present.',
    inputSchema: {
      type: 'object',
      properties: {
        alias: aliasSchema,
        schedule: { type: 'string', description: '5 cron fields, e.g. "0 3 * * *" or "*/5 * * * *"' },
        command: { type: 'string', description: 'Single-line shell command' },
      },
      required: ['alias', 'schedule', 'command'],
      additionalProperties: false,
    },
  },
  {
    name: 'ssh_cron_remove',
    description: 'Remove all exact matches of a crontab line.',
    inputSchema: {
      type: 'object',
      properties: { alias: aliasSchema, line: { type: 'string', description: 'Exact cron line as shown in entries[].line' } },
      required: ['alias', 'line'],
      additionalProperties: false,
    },
  },
  {
    name: 'ssh_upload',
    description: 'Copy a local file to a host with scp.',
    inputSchema: {
      type: 'object',
      properties: { alias: aliasSchema, localPath: { type: 'string' }, remotePath: { type: 'string' } },
      required: ['alias', 'localPath', 'remotePath'],
      additionalProperties: false,
    },
  },
  {
    name: 'ssh_download',
    description: 'Copy a remote file from a host with scp.',
    inputSchema: {
      type: 'object',
      properties: { alias: aliasSchema, remotePath: { type: 'string' }, localPath: { type: 'string' } },
      required: ['alias', 'remotePath', 'localPath'],
      additionalProperties: false,
    },
  },
  {
    name: 'ssh_probe',
    description: 'Snapshot Linux host, load, memory, disks, systemd and Docker.',
    inputSchema: {
      type: 'object',
      properties: {
        alias: aliasSchema,
        timeoutSec: { type: 'number', description: 'Default 60' },
      },
      required: ['alias'],
      additionalProperties: false,
    },
  },
  {
    name: 'ssh_cluster',
    description: 'Run one command on multiple hosts. Results follow alias order.',
    inputSchema: {
      type: 'object',
      properties: {
        aliases: { type: 'array', items: aliasSchema, minItems: 1 },
        command: { type: 'string' },
        timeoutSec: { type: 'number', description: 'Per host, default 60' },
        concurrency: { type: 'number', description: 'Parallel hosts (default 4, capped at 16)' },
        ...outputOptions,
      },
      required: ['aliases', 'command'],
      additionalProperties: false,
    },
  },
  {
    name: 'ssh_tunnel',
    description: 'Forward a local loopback port to a host:port via SSH in the background.',
    inputSchema: {
      type: 'object',
      properties: {
        alias: aliasSchema,
        localPort: { type: 'number', description: 'Local port 1-65535 (default: a free port)' },
        remoteHost: { type: 'string', description: 'Host as seen by the remote sshd ([A-Za-z0-9.:-]+)' },
        remotePort: { type: 'number', description: 'Remote port 1-65535' },
      },
      required: ['alias', 'remoteHost', 'remotePort'],
      additionalProperties: false,
    },
  },
  {
    name: 'ssh_tunnel_list',
    description: 'List live tunnel processes started by ssh_tunnel.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: 'ssh_tunnel_close',
    description: 'Kill a tunnel started by ssh_tunnel.',
    inputSchema: {
      type: 'object',
      properties: { id: { type: 'string', description: 'Tunnel id' } },
      required: ['id'],
      additionalProperties: false,
    },
  },
  {
    name: 'ssh_snapshot',
    description: 'Recent probe snapshots, oldest first.',
    inputSchema: {
      type: 'object',
      properties: {
        alias: aliasSchema,
        limit: { type: 'number', description: 'Default 20, max 200' },
      },
      required: ['alias'],
      additionalProperties: false,
    },
  },
  {
    name: 'ssh_snapshot_all',
    description: 'Latest probe snapshot per alias.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: 'ssh_audit',
    description: 'Recent command and file audit records, oldest first.',
    inputSchema: {
      type: 'object',
      properties: {
        alias: aliasSchema,
        limit: { type: 'number', description: 'Default 50, max 500' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'ssh_session_open',
    description: 'Open a persistent sh session or an interactive PTY (child shell per command).',
    inputSchema: {
      type: 'object',
      properties: {
        alias: aliasSchema,
        timeoutSec: { type: 'number', description: 'Startup, default 15' },
        mode: { type: 'string', enum: ['sh', 'pty'], description: 'Default sh' },
      },
      required: ['alias'],
      additionalProperties: false,
    },
  },
  {
    name: 'ssh_session_exec',
    description: 'Queued, merged output. Timeout closes session. Simple cd/export persist in sh; complex commands run in a child shell.',
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'string', description: 'Session id' },
        command: { type: 'string' },
        timeoutSec: { type: 'number', description: 'Default 60' },
        ...outputOptions,
      },
      required: ['id', 'command'],
      additionalProperties: false,
    },
  },
  {
    name: 'ssh_session_list',
    description: 'Open sessions with automatic, busy, queued and idleMs.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: 'ssh_session_close',
    description: 'Close a shell session.',
    inputSchema: {
      type: 'object',
      properties: { id: { type: 'string', description: 'Session id' } },
      required: ['id'],
      additionalProperties: false,
    },
  },
  {
    name: 'ssh_session_input',
    description: 'Send raw PTY input during execution. No newline added.',
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'string', description: 'Session id of a pty session' },
        data: { type: 'string', description: 'Raw text' },
      },
      required: ['id', 'data'],
      additionalProperties: false,
    },
  },
];

export function listHosts({ query } = {}) {
  const needle = typeof query === 'string' ? query.toLowerCase() : '';
  const hosts = loadHosts()
    .filter((h) => !needle || h.alias.toLowerCase().includes(needle) || h.host.toLowerCase().includes(needle))
    .map(({ alias, host, user, port }) => ({ alias, host, user, port }));
  return { hosts };
}

async function execOnHostAudited(tool, { alias, command, timeoutSec, stdin, saveOutputTo }) {
  const fallback = () => runSsh(alias, command, timeoutSec, { stdin, saveOutputTo });
  const ok = (reply) => reply.exitCode === 0 && !reply.timedOut && !reply.saveError;
  const reply = await withAudit({ tool, alias, extra: { command }, ok }, () => {
    if (typeof command !== 'string' || !command.trim()) throw new Error('command must be a non-empty string');
    if (!shouldUseSession({ stdin, saveOutputTo })) return fallback();
    return runShared({ alias, command, timeoutSec, fallback });
  });
  const name = exitCodeName(reply.exitCode, reply.timedOut, reply.outcomeUnknown);
  return { ...reply, exitCodeName: name, ...(saveOutputTo === undefined ? {} : { outputFile: saveOutputTo }) };
}

/** ssh_exec and (per host) ssh_cluster; one audit line per run. */
export function execOnHost(args) {
  return execOnHostAudited('ssh_exec', args);
}

async function copy(from, to) {
  const { stdout, ...reply } = await runScp([from, to]);
  return { ok: reply.exitCode === 0 && !reply.timedOut, ...reply };
}

export function upload({ alias, localPath, remotePath }) {
  return withAudit({ tool: 'ssh_upload', alias, extra: { localPath, remotePath } }, () => copy(localSpec(localPath), remoteSpec(alias, remotePath)));
}

export function download({ alias, remotePath, localPath }) {
  return withAudit({ tool: 'ssh_download', alias, extra: { localPath, remotePath } }, () => copy(remoteSpec(alias, remotePath), localSpec(localPath)));
}

/** ssh_probe handler: a successful probe is appended to the snapshot store. */
export async function probeAndSave(args) {
  const result = await probe(args);
  if (!result.error) saveSnapshot(args.alias, result);
  return result;
}

function clusterOnHosts(args) {
  return cluster(args, (hostArgs) => execOnHostAudited('ssh_cluster', hostArgs));
}

function closeTunnelById({ id }) {
  return { closed: closeTunnel(id) };
}

/** ssh_session_exec: audited under the session's alias; an unknown id is still audited (alias null). */
async function execSessionAudited(args) {
  const alias = listSessions().sessions.find((s) => s.id === args.id)?.alias ?? null;
  return withAudit({ tool: 'ssh_session_exec', alias, extra: { command: args.command }, ok: (r) => r.exitCode === 0 && !r.timedOut }, () => execInSession(args));
}

const cronAuditExtra = ({ schedule, command, line }) => {
  const text = typeof schedule === 'string' || typeof command === 'string' ? `${schedule} ${command}` : line;
  return typeof text === 'string' ? { command: text } : {};
};

function auditedCommands(tool, args, run) {
  return withAudit({ tool, alias: args.alias }, () => {
    const { properties } = toolDefinitions.find((definition) => definition.name === tool).inputSchema;
    if (Object.keys(args).some((key) => !Object.hasOwn(properties, key))) {
      throw new Error(`unsupported argument for ${tool}`);
    }
    return run(args);
  });
}

const handlers = {
  ssh_list: listHosts,
  ssh_output: readOutput,
  ssh_logs: (args) => auditedCommands('ssh_logs', args, readLogs),
  ssh_exec: execOnHost,
  ssh_script: (args) => auditedCommands('ssh_script', args, runScript),
  ssh_batch: (args) => auditedCommands('ssh_batch', args, runBatch),
  ssh_upload: upload,
  ssh_download: download,
  ssh_probe: probeAndSave,
  ssh_cluster: clusterOnHosts,
  ssh_tunnel: startTunnel,
  ssh_tunnel_list: listTunnels,
  ssh_tunnel_close: closeTunnelById,
  ssh_snapshot: listSnapshots,
  ssh_snapshot_all: latestSnapshots,
  ssh_audit: listAudit,
  ssh_read: (args) => withAudit({ tool: 'ssh_read', alias: args.alias, extra: { path: args.path } }, () => readRemote(args)),
  ssh_write: (args) => withAudit({ tool: 'ssh_write', alias: args.alias, extra: { path: args.path } }, () => writeRemote(args)),
  ssh_cron_list: (args) => withAudit({ tool: 'ssh_cron_list', alias: args.alias }, () => cronList(args)),
  ssh_cron_add: (args) => withAudit({ tool: 'ssh_cron_add', alias: args.alias, extra: cronAuditExtra(args) }, () => cronAdd(args)),
  ssh_cron_remove: (args) => withAudit({ tool: 'ssh_cron_remove', alias: args.alias, extra: cronAuditExtra(args) }, () => cronRemove(args)),
  ssh_session_open: openSession,
  ssh_session_exec: execSessionAudited,
  ssh_session_list: listSessions,
  ssh_session_close: closeSession,
  ssh_session_input: writeToSession,
};

const commandTools = new Set(toolDefinitions.filter((tool) => tool.inputSchema.properties.compact).map((tool) => tool.name));

export async function callTool(name, args = {}, defaults = {}) {
  const handler = handlers[name];
  if (!handler) throw new Error(`unknown tool: ${name}`);
  if (!commandTools.has(name)) return handler(args ?? {});
  const options = { ...defaults, ...args };
  checkOutputOptions(options);
  return formatOutput(await handler(options), options);
}
