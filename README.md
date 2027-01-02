# sshctl

Run commands, transfer files, and check Linux hosts from an AI client or a terminal. sshctl is a local [Model Context Protocol (MCP)](https://modelcontextprotocol.io/) server and CLI built on Node.js and OpenSSH.

Use your existing SSH aliases and keys. The MCP server reuses a shell for repeated commands on the same host, runs jobs across multiple hosts in parallel, and returns structured results with exit codes and optional timing.

[Quick start](#quick-start) · [MCP setup](#mcp-setup) · [CLI](#cli) · [Tool reference](#tool-reference) · [Configuration](#configuration) · [Troubleshooting](#troubleshooting)

## Quick start

You need Node.js 18 or later and OpenSSH (`ssh` and `scp` on your PATH). The examples use a Linux host named `web` and a remote POSIX shell. Replace `web` with your own SSH alias.

### 1. Install from source

Clone the repository with Git into a directory you plan to keep. The source runs directly with Node.js and has zero npm dependencies.

```sh
git clone https://github.com/LZY-Ricardo/sshctl.git
cd sshctl
node bin/sshctl.mjs list
```

You can also choose **Code → Download ZIP** on [GitHub](https://github.com/LZY-Ricardo/sshctl), extract the archive, and run `node bin/sshctl.mjs list` from the extracted directory.

`list` reads your local SSH config without connecting to any hosts. Look for your alias in the `hosts` array. If the array is empty, add a concrete entry to `~/.ssh/config` (on Windows, `%USERPROFILE%\.ssh\config`). Use your own hostname and account in place of these examples.

```sshconfig
Host web
    HostName web.example.com
    User deploy
```

### 2. Check the connection

For a new host, connect with `ssh web` first and verify the host key. sshctl uses `BatchMode=yes`, so authentication must succeed without a prompt. Load your key into your SSH agent if needed.

```sh
ssh -o BatchMode=yes web hostname
node bin/sshctl.mjs exec web hostname
```

The second command should return JSON with `exitCode: 0` and the same hostname in `stdout`. You can now use the [CLI](#cli) directly or connect an MCP client.

## MCP setup

Choose one registration method per client. The client launches `node /absolute/path/to/sshctl/bin/sshctl.mjs mcp` and communicates over standard input and output. Keep the checkout at that path.

From the repository root, set `$entry` in your current shell. Run the registration command in that same shell.

**PowerShell**

```powershell
$entry = (Resolve-Path ./bin/sshctl.mjs).Path
```

**Bash or Zsh**

```sh
entry="$PWD/bin/sshctl.mjs"
```

### Magpie

Choose the agents that should receive sshctl. This example enables Codex, DeepSeek Harness, and Claude Code through Magpie.

```sh
magpie library mcp add sshctl node "$entry" mcp "agents=codex,dsh,claude"
magpie library mcp show sshctl
```

Check that `args` contains the absolute script path followed by `mcp` and that `agents` lists your chosen clients.

### Claude Code

Register sshctl directly for your user account across projects.

```sh
claude mcp add --scope user --transport stdio sshctl -- node "$entry" mcp
claude mcp get sshctl
```

### Codex

Register sshctl directly with the Codex CLI.

```sh
codex mcp add sshctl -- node "$entry" mcp
codex mcp get sshctl
```

### Other MCP clients

For clients that use `mcpServers`, merge this entry into the client configuration. Replace the first argument with the absolute path on your machine. Windows paths can use forward slashes, for example `C:/tools/sshctl/bin/sshctl.mjs`.

```json
{
  "mcpServers": {
    "sshctl": {
      "command": "node",
      "args": ["/absolute/path/to/sshctl/bin/sshctl.mjs", "mcp"]
    }
  }
}
```

### Verify the integration

Reload the client and start a new conversation. Try these prompts in order.

1. “Use sshctl to list my SSH aliases.” Compare the result with `node bin/sshctl.mjs list`.
2. “Use sshctl to run `hostname` on `web` and report the exit code.” Use the alias from your connection check.

Magpie may display a tool such as `ssh_list` as `sshctl__ssh_list`.

## CLI

Run commands from the repository root. These examples read host information and local history. For the cluster example, replace both aliases with entries from your config.

```sh
node bin/sshctl.mjs exec web "uptime"
node bin/sshctl.mjs cluster "web,worker" "hostname"
node bin/sshctl.mjs read web /etc/os-release 1 10
node bin/sshctl.mjs logs web systemd nginx.service 100 warn 2
node bin/sshctl.mjs probe web
node bin/sshctl.mjs snapshot web 5
```

<details>
<summary>All CLI commands and arguments</summary>

Prefix each command with `node bin/sshctl.mjs`. Square brackets mark optional arguments. Quote commands, cron schedules, and paths containing spaces.

```text
list
exec <alias> <command>
script <alias> <localScript|->
batch <alias> <localJsonFile|-> [--continue]
cluster <alias,alias,...> <command>
session-open <alias> [pty]

read <alias> <remotePath> [offset] [limit]
logs <alias> <systemd|docker|file> <target> [lines] [warn|error|all] [context] [--no-dedupe]
write <alias> <remotePath> <localTextFile|->
upload <alias> <localPath> <remotePath>
download <alias> <remotePath> <localPath>

cron-list <alias>
cron-add <alias> <schedule> <command>
cron-remove <alias> <line>
tunnel <alias> <remoteHost> <remotePort> [localPort]
tunnel-close <id>

probe <alias>
snapshot <alias> [limit]
snapshot-all
audit [alias] [limit]
collect [intervalSec]
collect --once
mcp
```

`write`, `script` and `batch` read UTF-8 text from a local file or stdin (`-`). For `batch`, supply a JSON array such as `["hostname","uptime"]`. Add `--continue` to run subsequent commands after a failure. `session-open` reads one command per line and prints one JSON reply per command until EOF or Ctrl+C.

</details>

Commands print JSON to stdout. `exec`, `script` and `logs` propagate the command exit code when available. `batch` returns the first nonzero exit code. An unknown outcome, a failed host in `cluster` or a failed `collect --once` gives status 1. Argument errors exit with status 2. For `read` and `write`, check the JSON fields `error` and `ok` respectively, since a remote failure can still produce exit status 0.

## Tool reference

sshctl exposes 26 tools over stdio. Each tool returns JSON encoded as MCP text content. A trailing `?` marks an optional parameter.

### Smaller MCP replies

`ssh_exec`, `ssh_script`, `ssh_batch`, `ssh_cluster`, `ssh_session_exec` and `ssh_logs` return compact successes by default. CLI output and other tools are unchanged.

- `compact: true` keeps exit codes, output and host or command identity. On success it omits timing and transport fields, empty stderr, false timeout/truncation flags and the success exit name. Clients that require those fields should pass `compact: false` or set `SSHCTL_MCP_COMPACT=0` for the server. A per-call setting takes priority.
- A nonzero or unknown exit, error, timeout, unknown outcome, nonempty separate stderr, capture truncation or incomplete save preserves all available diagnostic fields for the **entire call**, including successful batch or cluster entries. Session stderr is merged into stdout and cannot be detected separately.
- `maxOutputChars` defaults to **4,096** for `stdout`, `stderr` and `output` **combined across the entire call**, not per host or command. Pass a positive integer to change the budget or `0` to return all captured text for this call only. This applies even on failure and is independent of `compact`. The budget counts UTF-16 code units, not JSON metadata or model tokens.
- Short streams get their share first. Longer streams retain the start and end around `…` when space permits, except that [log previews](#recent-logs) can select distinct events. A tiny budget can leave some streams empty. Affected results and the containing response have `truncated: true`. Hitting the reply budget alone does not switch to full diagnostics.

Example: `{"alias":"web","command":"uptime","compact":false,"maxOutputChars":0}` requests full diagnostics and all captured text. The [per-stream capture limit](#execution-behavior) still applies. Use `ssh_output` to read budget omissions without rerunning a command. Reply formatting never reruns a command, changes saved files or removes audit timing. Audit truncation refers to the original capture limit, not the smaller reply budget. To avoid transferring large logs over SSH, filter them on the host first.

### Reading omitted output without replay

When a reply budget cuts text, look for `outputRefs` on the top-level reply. Call `ssh_output` with a reference's `id` in the same MCP process. Each reference covers one omitted span, never a new SSH request. Pass the returned `nextOffset` as the next `offset` until it is `null`. Example:

```json
{"id":"<outputRefs[0].id>","offset":0,"limit":4096}
```

- Each reference identifies a `stream` and, for batch or cluster replies, its zero-based `index` in `results`. Replace the preview ellipsis at `at` with the joined pages (`chars` UTF-16 units). For multiple gaps in a log preview, replace **highest `at` first** so earlier positions stay valid. Do not search for literal ellipses. For an empty preview, use the pages as the entire text. Page offsets start at zero within each gap. Limits are 2–65,536 units, default 4,096; a page can be shorter to avoid splitting a surrogate pair.
- Only omitted, captured text is kept in memory, for up to five minutes (256 streams or 16 MiB per process, oldest evicted first). IDs are private bearer references: anyone with an ID on a shared server can read that fragment. Set `cacheOutput: false` on sensitive calls. IDs and cached text are not written to the sshctl audit log. A restart clears the cache.
- Expired or unknown IDs return an error. If a stream has no reference, no more text is available through this tool. It cannot recover text beyond capture limits or lines excluded by log filtering. Never repeat a side-effecting command to get more output.

### Recent logs

Use `ssh_logs` with an alias, a source (`systemd`, `docker` or `file`) and a target (unit, container or regular file). Relative paths use the original login directory. Examples:

```json
{"alias":"web","source":"systemd","target":"nginx.service"}
```
```json
{"alias":"web","source":"docker","target":"api","level":"error","context":3}
```
```json
{"alias":"web","source":"file","target":"/var/log/app.log","lines":100,"level":"all"}
```

- `lines`: last 1–2,000 lines or journal entries (default 200). A remote Bash pipeline takes at most the last 192 KiB plus a one-byte overflow check. An incomplete first line is dropped when possible. The usual MCP budget then applies to the filtered text. Requires Bash, `/dev/fd`, `tail` and the relevant CLI and read permissions; no privilege escalation.
- `level`: `warn` (default, includes errors), `error` or `all`. Matches journal priorities 0–4 (0–3 for errors) or common English and Chinese indicators. This is a heuristic, not proof of service health. Docker includes stderr. `context`: explicitly set 0–10 neighboring entries on each side; when omitted, it adapts to match density (0 at 25% or higher, 1 at 10% or higher, otherwise 2). Overlaps merge; an ellipsis line separates disjoint groups.
- `dedupe` (default true) folds adjacent repeats **after** selecting context, even for `level: "all"`. Journal entries must have the same priority, identifier and message. File and Docker lines must match exactly except for a leading RFC 3339 timestamp. Each group shows the first entry, total count and last timestamp if different. Use `dedupe: false` (CLI: append `--no-dedupe`) to see individual entries. Paging cannot undo folding.
- Over budget, `ssh_logs` tries up to 12 complete examples in source order, favoring errors over warnings and newer examples within each severity. It ignores common timestamps, long hex IDs and most numbers when comparing patterns for preview only. It keeps the usual head and tail unless the sample shows more distinct patterns or more error patterns without reducing either count. Gaps can include context. Use [pagination](#reading-omitted-output-without-replay) or `maxOutputChars: 0` for the complete filtered selection.
- On success, `scanned` counts captured entries, `matched` counts raw hits, `contextUsed` reports the radius in raw entries and `deduplicated` counts repeats removed from the selection before budgeting `stdout`. Compact successes with no matches return empty text and omit `contextUsed` and `deduplicated`. On source failure, diagnostics bypass filtering. Logs are untrusted text and may contain secrets. The same output options, pagination and `timeoutSec` apply as for commands.

### Incremental logs (MCP)

For repeated checks, set `incremental: true` on the first `ssh_logs` call. It returns the recent tail and an opaque `nextCursor`. Pass that value as `cursor` on the next call. Without either option each call still reads the recent tail independently.

```json
{"alias":"web","source":"systemd","target":"nginx.service","incremental":true}
```
```json
{"alias":"web","source":"systemd","target":"nginx.service","cursor":"<nextCursor>"}
```

- Keep the latest successful `nextCursor` even when `matched` is zero. The position advances over scanned entries **before** filtering, context, deduplication and previewing. These apply within each page only. Reusing an older cursor intentionally rereads from that point. No new entries means `scanned: 0` and empty text.
- `hasMore: true` means continue with `cursor` to drain a backlog, oldest new entries first, up to `lines` at a time. In contrast, `outputRefs` page omitted text from the **current** reply using `ssh_output`. Check both independently. An error does not advance the previous cursor.
- Keep cursors private. They are bound to alias, source and target in one MCP process, not persisted across CLI calls or restarts. Up to 256 positions are retained, expiring after 30 minutes of inactivity or earlier on eviction. Cursor state stores source identifiers and boundary metadata, not log bodies. The audit log omits cursors.
- systemd verifies a journal cursor. Docker requires ordered, newline-terminated timestamped logs and checks the inclusive `--since` boundary. Files require UTF-8 and GNU `stat`, `dd` and `base64`; only newline-complete records advance the byte offset. File reads check device, inode and up to 64 preceding bytes. Encoding leaves just under 144 KiB for file content per call. The stream capture limit includes boundary records.
- This is not a lossless log shipper. Retention, rotation, ambiguous timestamps, oversized records or an expired cursor can prevent continuation. If the boundary is lost, start a fresh tail without the old cursor; it may overlap or miss older history. Same-inode rewrites with an unchanged boundary may not be detected.

### Hosts and commands

| Tool | Parameters | Result |
| --- | --- | --- |
| `ssh_list` | `query?` | `hosts` with `alias`, `host`, `user` (if configured), and `port`. Filters by alias or hostname substring. |
| `ssh_exec` | `alias, command, timeoutSec?, stdin?, saveOutputTo?` | Exit code, output and optional [diagnostics](#execution-behavior). |
| `ssh_script` | `alias, script, timeoutSec?` | Multiline Bash with `-e`. Returns the command result with combined `stdout`. |
| `ssh_batch` | `alias, commands, stopOnError?, timeoutSec?` | 1–32 Bash commands on one host. Returns `ok`, `exitCode`, ordered `results` and optional timing. |
| `ssh_cluster` | `aliases, command, timeoutSec?, concurrency?` | One entry per alias in `results`, in input order. Runs up to 4 hosts at once by default, capped at 16. |

For example, pass these arguments to `ssh_script` and `ssh_batch` respectively.

```json
{ "alias": "web", "script": "set -o pipefail\nhostname\nuptime\n" }
```

```json
{ "alias": "web", "commands": ["hostname", "uptime"], "stopOnError": false }
```

Both tools require Linux with `/bin/bash`, `/bin/cat` and `/dev/fd`. Supply nonblank, NUL-free source up to 1 MiB of UTF-8 per request. CRLF becomes LF. A quoted here-document on a separate descriptor supplies the source. Programs see EOF on stdin, so `read` and `cat` cannot consume subsequent commands. For a separate input stream use `ssh_exec` with `stdin`. Each child inherits the session directory and environment. Changes to either stay in that child. A background job holding the output pipe open delays completion until it closes or the request times out.

`ssh_batch` sends one frame and runs each entry sequentially in its own Bash process. Each completed result includes zero-based `index`, `exitCode` and `stdout` (including stderr). Full results also include `exitCodeName`, empty `stderr` and `truncated`. The output cap applies independently. By default, a nonzero status stops the batch and later entries have `skipped: true`. Set `stopOnError: false` to continue. The first nonzero status determines the batch exit code even if a later entry succeeds. A timeout or disconnect preserves completed results, returns available partial output and marks unconfirmed entries `outcomeUnknown: true`.

### Files

| Tool | Parameters | Result |
| --- | --- | --- |
| `ssh_read` | `alias, path, offset?, limit?, timeoutSec?` | `content`, total line count from `wc -l`, and `truncated`. Starts at line 1 and reads up to 200 lines by default. |
| `ssh_write` | `alias, path, content, timeoutSec?` | Writes UTF-8 text through a temporary file and rename. Returns `ok` and `bytes`. Input limit 1 MiB. |
| `ssh_upload` | `alias, localPath, remotePath` | Copies a file to the host with SCP. Returns `ok`, `exitCode`, `stderr`, timing, and truncation flags. |
| `ssh_download` | `alias, remotePath, localPath` | Copies a file from the host with the same SCP result fields. |

Reads and writes up to 64 KiB of input use a shared shell with `/dev/fd`. Relative paths resolve from its initial directory even after `cd`. Larger writes use a separate SSH process with content on stdin. File operations can also use this independent path when session setup fails. Both write paths check the byte count before renaming. Use SCP for binary files and larger transfers.

### Sessions

| Tool | Parameters | Result |
| --- | --- | --- |
| `ssh_session_open` | `alias, timeoutSec?, mode?` | Session `id`, `alias`, and `state`. Opens in `sh` or `pty` mode with a 15-second default startup timeout. |
| `ssh_session_exec` | `id, command, timeoutSec?` | Combined `output`, `exitCode` and optional timing and flags. |
| `ssh_session_input` | `id, data` | Sends raw keystrokes to a PTY, preserving the supplied line endings. Returns `written`. |
| `ssh_session_list` | — | Open `sessions` with `automatic`, `busy`, `queued` (waiting behind active work), and `idleMs` (zero while busy). |
| `ssh_session_close` | `id` | Stops the session and returns `closed`. |

### Cron and tunnels

| Tool | Parameters | Result |
| --- | --- | --- |
| `ssh_cron_list` | `alias` | The remote user's crontab `entries` with `line`, `schedule`, and `command`. |
| `ssh_cron_add` | `alias, schedule, command` | Adds a five-field schedule and a single-line command. An existing identical line returns `duplicate: true`. |
| `ssh_cron_remove` | `alias, line` | Removes all exact matches of a line from `ssh_cron_list`. Returns `ok` and `removed`. |
| `ssh_tunnel` | `alias, localPort?, remoteHost, remotePort` | Opens a local forward and returns its `id`, endpoints, alias, and state. Omitting `localPort` selects a free port. |
| `ssh_tunnel_list` | — | Array of tunnel records. Exited tunnels appear once before removal. |
| `ssh_tunnel_close` | `id` | Stops a tunnel by ID and returns `closed`. |

Tunnels bind to `127.0.0.1` and run as detached SSH processes. The SSH server resolves `remoteHost`. Tunnels can outlive the client, so keep the returned ID. For example, close `web:15432` with `node bin/sshctl.mjs tunnel-close web:15432`.

### Monitoring and history

| Tool | Parameters | Result |
| --- | --- | --- |
| `ssh_probe` | `alias, timeoutSec?` | Collects Linux host metrics in one SSH command and saves a snapshot on success. |
| `ssh_snapshot` | `alias, limit?` | Recent snapshots for one alias, oldest first. Default 20, maximum 200. |
| `ssh_snapshot_all` | — | Latest saved snapshot for each alias with history. |
| `ssh_audit` | `alias?, limit?` | Recent audit entries, oldest first. Default 50, maximum 500. |

<details>
<summary>Example probe result</summary>

```json
{
  "alias": "web",
  "hostname": "web.example.com",
  "os": "Debian GNU/Linux 12 (bookworm)",
  "kernel": "6.1.0-42-amd64",
  "uptimeSec": 86400,
  "load": [0.09, 0.07, 0.01],
  "cpuCores": 2,
  "memTotalKb": 2048000,
  "memAvailableKb": 1300000,
  "disks": [
    { "source": "/dev/vda1", "mount": "/", "sizeKb": 40000000, "usedKb": 12000000, "availKb": 28000000, "usePct": 30 }
  ],
  "systemdState": "running",
  "failedUnits": 0,
  "containers": [{ "name": "api", "status": "Up 2 hours" }],
  "partial": false,
  "durationMs": 420
}
```

Missing metrics can appear as `null`. Check `partial` for missing core metrics, an unrecognized systemd state, or an empty disk list. `containers` includes up to 30 running containers and can be empty when Docker is unavailable. A failed connection returns `alias`, `error`, `exitCode`, and `durationMs`.

</details>

## Execution behavior

**Session reuse.** Within one MCP process, `ssh_exec`, `ssh_cluster`, `ssh_script`, `ssh_batch`, `ssh_logs` and small file operations share a non-PTY `sh -s` session per alias. Concurrent calls share the initial connection and queue on that session. Separate CLI invocations have separate session state. To run several commands in a single CLI session, use `node bin/sshctl.mjs session-open web`.

**Automatic pool.** Up to 16 automatic shells, including those still opening, are retained by default. At capacity the least recently used idle shell is closed. If all are busy, new aliases wait for capacity; this counts toward `queueMs`, not the execution timeout. After 10 minutes idle a shell is closed and its state is lost. Use `ssh_session_open` and the returned ID for persistent state. Explicit sessions (including PTYs), independent SSH/SCP processes and tunnels are outside the pool. When MCP input closes, sshctl finishes accepted requests and closes both automatic and explicit shells.

**Timing.** Full command results, file results and their audit records report `connectionReused` (an existing or concurrently opening sshctl session), `connectMs` (opening through readiness), `queueMs` (including another caller's pending open), and `totalMs` (server-side elapsed time including setup, queue and checks). `durationMs` retains execution time from dispatch to completion. For independent SSH/SCP processes it includes startup and `connectMs` is `null` because OpenSSH handles the connection internally. Measure around the MCP call to include client transport, audit and JSON overhead.

**Shell state.** In the default `sh` mode, simple commands such as `cd /tmp` and `export APP_ENV=test` persist. Commands containing quotes, a newline, or other special characters can run in a child shell, so their state changes stay in that child. PTY mode runs each command in a child shell with a terminal. Sending input to an active program requires an MCP client that can issue `ssh_session_input` while `ssh_session_exec` is pending.

**Output.** Check `exitCode` on `ssh_exec`. In [compact replies](#smaller-mcp-replies), missing `timedOut` and `truncated` flags mean false. In a shared session, `stdout` includes stderr. Supplying `stdin` (up to 1 MiB) or `saveOutputTo` (a local file path) runs a separate SSH command with distinct output streams. Capture is capped at 204,800 characters per stream before the [MCP reply budget](#smaller-mcp-replies) is applied. Saved stdout is capped at 20,971,520 characters. Check `fullSaved` to see whether it fit.

**Timeouts and retries.** OpenSSH uses a 10-second connection timeout and session keepalives every 15 seconds with two missed replies allowed. After 30 seconds idle, automatic reuse checks the shell with a five-second probe. Before dispatch, a failed probe or a closed queued session allows one reconnect. If setup fails, `ssh_exec` and file operations can use independent SSH. Commands default to 60 seconds after dispatch, with one timeout for the entire batch. A timeout closes the session. After dispatch, a lost reply or timeout gives `outcomeUnknown: true` and sshctl suppresses replay. Remote work may continue. Check its effects before retrying.

## Configuration

Set environment variables in the process launching sshctl. For an MCP client, use its server environment settings.

| Variable | Default | Purpose |
| --- | --- | --- |
| `SSHCTL_CONFIG` | `~/.ssh/config` | File sshctl reads to discover and validate aliases. OpenSSH still resolves each alias using its own configuration. |
| `SSHCTL_DATA_DIR` | `~/.sshctl` | Base directory for snapshots, the audit log, and tunnel records. |
| `SSHCTL_COLLECT_SEC` | `0` | A positive value starts periodic collection in the MCP process and sets the default interval for the CLI collector. |
| `SSHCTL_NO_MUX` | Unset | Set to `1` to omit ControlMaster options for individual SSH and SCP commands. Persistent shell sessions still work. |
| `SSHCTL_MAX_AUTO_SESSIONS` | `16` | Maximum automatic shells per process (integer 1–1024). |
| `SSHCTL_SESSION_IDLE_SEC` | `600` | Automatic idle timeout in seconds (integer 0–2147483). Zero disables idle expiry, not capacity eviction. |
| `SSHCTL_MCP_COMPACT` | `1` | Set to `0` to disable [compact success replies](#smaller-mcp-replies) by default in MCP. CLI replies are unchanged. |

### SSH aliases

sshctl reads explicit `Host` names in the selected file. Put aliases directly in that file because discovery skips `Include` directives, `Match` sections, and wildcard-only entries. Use letters, digits, dots, underscores, and hyphens. A leading hyphen is invalid.

Add `# sshctl:ignore` to a `Host` header or a comment inside the block to exclude every alias in that block from discovery.

```sshconfig
Host git.example.com  # sshctl:ignore
    User git
```

### Scheduled collection

For cron or Windows Task Scheduler, run `node bin/sshctl.mjs collect --once` with the repository as the working directory. It probes each alias in turn, saves successful results, prints a JSON summary, and exits. For a foreground collector, run `node bin/sshctl.mjs collect 300` to start immediately and repeat every five minutes. The CLI interval defaults to 60 seconds when no positive interval is configured.

### Security and local data

The client can run commands with the permissions of your remote SSH account and access local files through transfers. Grant access to trusted clients and use an account with the permissions needed for the task. OpenSSH handles identity files, jump hosts, and host key verification.

| File under `SSHCTL_DATA_DIR` | Contents |
| --- | --- |
| `audit.jsonl` | Command, session execution, cluster, file, and cron operations. Entries can include paths and the first 500 characters of command text. Keep secrets out of commands. |
| `snapshots/<alias>.jsonl` | Timestamped probe results, including hostnames and container names. |
| `tunnels.json` | Detached tunnel IDs, endpoints, process IDs, and start times. |

Audit writes are best effort. A write failure emits a warning on stderr and the operation continues. Each script, batch or log query produces one audit entry. Script bodies, batch command text, log targets, stdin, file content and output stay out of that log. Script and batch source travel through the SSH input pipe. Remote diagnostics and command output can still disclose input to the calling client.

## Troubleshooting

| Symptom | What to check |
| --- | --- |
| Empty host list or `unknown alias` | Check the account running the client, the [alias rules](#ssh-aliases), and the path in `SSHCTL_CONFIG`. |
| SSH exits with 255 | Run `ssh -o BatchMode=yes web hostname` under the same account. Check host keys, agent access, and SSH config. |
| Client cannot start sshctl | Check that the client can find `node`, `ssh`, and `scp`. Use an absolute Node.js executable path if its PATH differs from your terminal. |
| `ControlPath` or `Not a socket` errors | sshctl omits multiplexing flags on Windows. Elsewhere a recognized SSH multiplexing error disables them for future calls. Set `SSHCTL_NO_MUX=1` to omit them from startup. |

## Contributing

Run the test suite from the repository root with `node --test`. Include the Node.js version, OpenSSH version, and operating system in [bug reports](https://github.com/LZY-Ricardo/sshctl/issues). Redact hostnames and credentials from logs before sharing them.

## License

[MIT](LICENSE) © LZY-Ricardo
