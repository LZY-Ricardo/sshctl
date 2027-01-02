import { listAudit, withAudit } from './audit.mjs';
import { cluster } from './cluster.mjs';
import { MAX_COMMANDS, runBatch, runScript } from './commands.mjs';
import { loadHosts, resolveAlias } from './config.mjs';
import { cronAdd, cronList, cronRemove } from './cron.mjs';
import { readRemote, writeRemote } from './files.mjs';
import { probe } from './probe.mjs';
import { exitCodeName, localSpec, remoteSpec, runScp, runSsh } from './runner.mjs';
import { latestSnapshots, listSnapshots, saveSnapshot } from './snapshot.mjs';
import { closeSession, execInSession, listSessions, openSession, runShared, shouldUseSession, writeToSession } from './session.mjs';
import { closeTunnel, listTunnels, startTunnel } from './tunnel.mjs';

const aliasSchema = { type: 'string', description: 'Alias from ~/.ssh/config' };
const timeoutSchema = { type: 'number', exclusiveMinimum: 0, description: 'Execution timeout in seconds (default 60, one budget per batch after dispatch)' };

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
    description: 'Run a command on a host via system ssh (BatchMode, 10s connect timeout). Reuses an open ssh session for the alias when one exists (auto-opens on first use) and adds `via:\'session\'`. `stdin`/`saveOutputTo` always use a fresh connection.',
    inputSchema: {
      type: 'object',
      properties: {
        alias: aliasSchema,
        command: { type: 'string' },
        timeoutSec: { type: 'number', description: 'Kill after this many seconds (default 60)' },
        stdin: { type: 'string', description: 'Optional text piped to the remote command (max 1 MiB)' },
        saveOutputTo: { type: 'string', description: 'Optional local path; the full stdout (up to 20 MiB) is written there' },
      },
      required: ['alias', 'command'],
      additionalProperties: false,
    },
  },
  {
    name: 'ssh_script',
    description: 'Run multiline Bash with -e in a child of the shared session. stdin is empty. Returns stdout including stderr, exitCode, truncation, timeout and timing. Script text is excluded from audit.',
    inputSchema: {
      type: 'object',
      properties: {
        alias: aliasSchema,
        script: { type: 'string', minLength: 1, description: 'Bash source, up to 1 MiB UTF-8' },
        timeoutSec: timeoutSchema,
      },
      required: ['alias', 'script'],
      additionalProperties: false,
    },
  },
  {
    name: 'ssh_batch',
    description: 'Send commands together (1 MiB total), each in a separate Bash child. Ordered results include index, exitCode and combined stdout or skipped/outcomeUnknown. Command text is excluded from audit.',
    inputSchema: {
      type: 'object',
      properties: {
        alias: aliasSchema,
        commands: { type: 'array', minItems: 1, maxItems: MAX_COMMANDS, items: { type: 'string', minLength: 1 } },
        stopOnError: { type: 'boolean', default: true, description: 'Stop after the first nonzero exit' },
        timeoutSec: timeoutSchema,
      },
      required: ['alias', 'commands'],
      additionalProperties: false,
    },
  },
  {
    name: 'ssh_read',
    description: 'Read numbered lines [offset, offset+limit-1] of a remote file (default offset 1, limit 200) in one ssh call. Returns { alias, path, content, lines (total), truncated } or { alias, path, error }.',
    inputSchema: {
      type: 'object',
      properties: {
        alias: aliasSchema,
        path: { type: 'string', description: 'Remote file path (absolute or relative)' },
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
    description: 'Write up to 1 MiB atomically using a temporary file and rename. Reuses a shell up to 64 KiB. Returns alias, path, ok, bytes and timing.',
    inputSchema: {
      type: 'object',
      properties: {
        alias: aliasSchema,
        path: { type: 'string', description: 'Remote file path (absolute or relative)' },
        content: { type: 'string', description: 'Full file content (max 1 MiB)' },
        timeoutSec: timeoutSchema,
      },
      required: ['alias', 'path', 'content'],
      additionalProperties: false,
    },
  },
  {
    name: 'ssh_cron_list',
    description: 'List the remote user crontab entries: { alias, entries: [{ line, schedule, command }] }.',
    inputSchema: {
      type: 'object',
      properties: { alias: aliasSchema },
      required: ['alias'],
      additionalProperties: false,
    },
  },
  {
    name: 'ssh_cron_add',
    description: 'Append one cron entry (duplicate lines are not added again): { alias, ok, line, duplicate? }.',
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
    description: 'Remove every exact match of a crontab line: { alias, ok, removed }.',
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
    description: 'One ssh round-trip: read hostname, OS, kernel, uptime, load, CPU cores, memory, disks, systemd state/failed count and docker containers as a JSON status object. Never throws on remote failure (returns an error object).',
    inputSchema: {
      type: 'object',
      properties: {
        alias: aliasSchema,
        timeoutSec: { type: 'number', description: 'Kill after this many seconds (default 60)' },
      },
      required: ['alias'],
      additionalProperties: false,
    },
  },
  {
    name: 'ssh_cluster',
    description: 'Run one command on several aliases from ~/.ssh/config via ssh_exec, bounded concurrency (default 4, max 16). One result per alias in input order; a failing host gives { alias, error }.',
    inputSchema: {
      type: 'object',
      properties: {
        aliases: { type: 'array', items: aliasSchema, minItems: 1 },
        command: { type: 'string' },
        timeoutSec: { type: 'number', description: 'Kill each ssh after this many seconds (default 60)' },
        concurrency: { type: 'number', description: 'Parallel hosts (default 4, capped at 16)' },
      },
      required: ['aliases', 'command'],
      additionalProperties: false,
    },
  },
  {
    name: 'ssh_tunnel',
    description: 'Start a background local port forward: ssh -N -L 127.0.0.1:<localPort>:<remoteHost>:<remotePort> <alias>. Returns { id, alias, localPort, remoteHost, remotePort, state } or { error } if ssh fails. Lives as long as the MCP server.',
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
      properties: { id: { type: 'string', description: 'Tunnel id from ssh_tunnel / ssh_tunnel_list' } },
      required: ['id'],
      additionalProperties: false,
    },
  },
  {
    name: 'ssh_snapshot',
    description: 'Last N probe snapshots for an alias, oldest to newest (default 20, max 200).',
    inputSchema: {
      type: 'object',
      properties: {
        alias: aliasSchema,
        limit: { type: 'number', description: 'How many entries (default 20, max 200)' },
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
    description: 'Recent command audit entries (ssh_exec, ssh_script, ssh_batch, ssh_session_exec, ssh_cluster per host, ssh_upload, ssh_download, ssh_read, ssh_write, ssh_cron_list, ssh_cron_add, ssh_cron_remove), oldest to newest (default 50, max 500).',
    inputSchema: {
      type: 'object',
      properties: {
        alias: aliasSchema,
        limit: { type: 'number', description: 'How many entries (default 50, max 500)' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'ssh_session_open',
    description: 'Open a persistent shell session: one long-lived `ssh -T <alias> sh -s` child; cd and env vars persist across ssh_session_exec calls. Lives as long as the MCP server. No PTY by default: interactive/fullscreen programs do not work. `mode: \'pty\'` opens `ssh -tt <alias>` with a remote terminal instead (vim, top, sudo prompts; commands run through a child shell so cd/export do not persist; one command at a time).',
    inputSchema: {
      type: 'object',
      properties: {
        alias: aliasSchema,
        timeoutSec: { type: 'number', description: 'How long to wait for the shell to answer (default 15)' },
        mode: { type: 'string', enum: ['sh', 'pty'], description: 'sh (default): sh -s without PTY. pty: ssh -tt with a remote terminal' },
      },
      required: ['alias'],
      additionalProperties: false,
    },
  },
  {
    name: 'ssh_session_exec',
    description: 'Run a command in an open session. stderr is merged into output; execs on one session run one at a time (queued). Returns { id, output, exitCode, durationMs, timedOut }. On timeout the session is killed. The shell is `sh`: `cd` and `export` at top level persist; `exit` or `kill $$` ends the session. A command with quotes/#/backslash runs in a child shell, so its cd/export does not persist.',
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'string', description: 'Session id from ssh_session_open' },
        command: { type: 'string' },
        timeoutSec: { type: 'number', description: 'Kill the session after this many seconds (default 60)' },
      },
      required: ['id', 'command'],
      additionalProperties: false,
    },
  },
  {
    name: 'ssh_session_list',
    description: 'List sessions in this process: { sessions: [{ id, alias, mode, state, startedAt }] } (mode is sh or pty; state is always open; closed sessions are removed).',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: 'ssh_session_close',
    description: 'Kill a session child and remove it: { closed: boolean }.',
    inputSchema: {
      type: 'object',
      properties: { id: { type: 'string', description: 'Session id from ssh_session_open' } },
      required: ['id'],
      additionalProperties: false,
    },
  },
  {
    name: 'ssh_session_input',
    description: "Write raw text to a PTY session's terminal (mode: 'pty' only): keys for a program the last ssh_session_exec left running (vim, less, sudo's password prompt). Text is sent as given without a newline; the reply arrives in the next ssh_session_exec result.",
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'string', description: 'Session id of a pty session' },
        data: { type: 'string', description: 'Raw keystrokes or text to write to the terminal' },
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
  const reply = await withAudit({ tool, alias, extra: { command } }, () => {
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

export async function callTool(name, args = {}) {
  const handler = handlers[name];
  if (!handler) throw new Error(`unknown tool: ${name}`);
  return handler(args ?? {});
}
