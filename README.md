# sshctl

Small zero-dependency Node.js stdio MCP server + CLI to let AI agents (Codex, DeepSeek Harness, Claude Code) operate servers listed in `~/.ssh/config`.

- No npm dependencies. Auth is done by the system `ssh.exe` / `scp.exe` using the alias, so `IdentityFile`, `ProxyJump`, `StrictHostKeyChecking` etc. from `~/.ssh/config` apply automatically.
- Config source: `~/.ssh/config` (override with env `SSHCTL_CONFIG`). Wildcard `Host *` blocks are ignored; only concrete aliases are listed and accepted. To keep a concrete `Host` block out of sshctl (e.g. a `Host github.com` git entry), add a comment containing `sshctl:ignore` — on the header line (`Host github.com  # sshctl:ignore`) or as a comment line inside the block. The whole block is skipped: its aliases are not listed and are rejected as `unknown alias`.
- Never accepts raw host/IP/port/user. Only aliases parsed from the config, validated with `/^[A-Za-z0-9._-]+$/`.

## Tools

| tool | params | returns |
|---|---|---|
| `ssh_list` | `{ query? }` | `{ hosts: [{ alias, host, user, port }] }` (no IdentityFile) |
| `ssh_exec` | `{ alias, command, timeoutSec?, stdin?, saveOutputTo? }` | `{ exitCode, exitCodeName, stdout, stderr, durationMs, timedOut, truncated, via?, outputFile? }` (default 60s, killed on timeout; stdout/stderr each capped at 200 KiB — the first 200 KiB is kept and `truncated: true` is set when either stream was cut, the rest is drained and dropped). `stdin` (string ≤ 1 MiB) is piped to the remote command. `saveOutputTo` (local file path, not a directory) writes the full stdout there (up to 20 MiB) and returns `outputFile`. `exitCodeName`: `ok` 0, `error` 1, `misuse` 2, `not executable` 126, `command not found` 127, `interrupted` 130, `ssh error` 255, `exit <n>` otherwise, `spawn failed` for null, `timeout` when killed. Reuses an open ssh session for the alias (auto-opens on first use, ~150ms per call after that) and sets `via: 'session'`; in that mode stderr is merged into `stdout` and `stderr` is `''`. `stdin`/`saveOutputTo` always use a fresh `runSsh` connection (no `via`) |
| `ssh_read` | `{ alias, path, offset?, limit? }` | `{ alias, path, content, lines, truncated }` — numbered lines from `awk` in one ssh call (default offset 1, limit 200); `lines` is the file's total `wc -l`; remote failure → `{ alias, path, error }` |
| `ssh_write` | `{ alias, path, content }` | `{ alias, path, ok, bytes }` — base64 → `<path>.sshctl.tmp.$$` → `mv`, one ssh call; `content` ≤ 1 MiB |
| `ssh_cron_list` | `{ alias }` | `{ alias, entries: [{ line, schedule, command }] }` from `crontab -l` (blank, comment and `NAME=value` lines skipped) |
| `ssh_cron_add` | `{ alias, schedule, command }` | `{ alias, ok, line, duplicate? }` — 5-field schedule (`*`, `*/5`, `1,2,3`, `1-5`, `MON-FRI`), single-line command; an identical line is not added twice (audit `command` is `<schedule> <command>`, cut at 500 chars) |
| `ssh_cron_remove` | `{ alias, line }` | `{ alias, ok, removed }` — removes exact whole-line matches; `removed` is false when the line was not there (audit `command` is the line) |
| `ssh_upload` | `{ alias, localPath, remotePath }` | `{ ok, exitCode, stderr, durationMs, timedOut, truncated }` |
| `ssh_download` | `{ alias, remotePath, localPath }` | `{ ok, exitCode, stderr, durationMs, timedOut, truncated }` |
| `ssh_probe` | `{ alias, timeoutSec? }` | one ssh round-trip: status object (shape below); ssh failure gives `{ alias, error, exitCode, durationMs }`. Success also appends a snapshot |
| `ssh_cluster` | `{ aliases, command, timeoutSec?, concurrency? }` | `{ results: [{ alias, exitCode, stdout, stderr, durationMs, timedOut, truncated, via?, exitCodeName? } \| { alias, error }] }` in input order; concurrency default 4, max 16; same 200 KiB per-stream cap as `ssh_exec`; each host goes through `execOnHost`, so it reuses/auto-opens sessions like `ssh_exec` |
| `ssh_tunnel` | `{ alias, localPort?, remoteHost, remotePort }` | `{ id, alias, localPort, remoteHost, remotePort, state: 'running' }` or `{ error: 'tunnel failed: ...' }`; `localPort` defaults to a free port. Detached: survives the MCP server |
| `ssh_tunnel_list` | `{}` | an array `[{ id, alias, localPort, remoteHost, remotePort, state, pid?, startedAt?, exitCode? }]` (`state: 'running'` or `'exited'`); an exited tunnel is reported once as `state: 'exited'` and then pruned from `tunnels.json` |
| `ssh_tunnel_close` | `{ id }` | `{ closed: boolean }` |
| `ssh_snapshot` | `{ alias, limit? }` | `{ alias, count, snapshots: [...] }` last N probes oldest→newest (default 20, max 200); missing file → `count: 0` |
| `ssh_snapshot_all` | `{}` | `{ snapshots: { alias: latestEntry } }` |
| `ssh_audit` | `{ alias?, limit? }` | `{ entries: [...], count }` last audit lines oldest→newest (default 50, max 500); `alias` must resolve |
| `ssh_session_open` | `{ alias, timeoutSec?, mode? }` | `{ id, alias, state: 'open' }` or `{ error }` — starts one long-lived `ssh -T <alias> sh -i` (or `ssh -tt <alias>` with `mode: 'pty'`) and waits up to `timeoutSec` (default 15) for the shell to answer |
| `ssh_session_exec` | `{ id, command, timeoutSec? }` | `{ id, output, exitCode, durationMs, timedOut }` — `output` has stdout and stderr merged; on error shapes see Sessions (`exitCode: 3+` = shell could not parse/frame the command) |
| `ssh_session_list` | `{}` | `{ sessions: [{ id, alias, mode, state: 'open', startedAt }] }` — sessions of this process only, including ones auto-opened by `ssh_exec` (`mode` is `sh` or `pty`) |
| `ssh_session_close` | `{ id }` | `{ closed: boolean }` — kills the ssh child and drops the session |
| `ssh_session_input` | `{ id, data }` | `{ id, written }` or `{ id, error, written: false }` — PTY sessions only: writes `data` (raw keys/text, no newline added) to the terminal of a program the last `ssh_session_exec` left running (vim, less, sudo prompt); the reply shows up in the next exec result. A sh session refuses (stdin is its command stream) |

`ssh_exec` runs `ssh -o BatchMode=yes -o ConnectTimeout=10 -o ControlMaster=auto -o ControlPersist=600 -o ControlPath=<tmpdir>/sshctl-cm-%C <alias> <command>`; the scp tools pass the same `-o` options. `%C` is OpenSSH's hash of host+port+user, so repeated calls to one alias should reuse the first connection. Set `SSHCTL_NO_MUX=1` to drop the ControlMaster options. `ssh_tunnel` runs `ssh -o BatchMode=yes -o ConnectTimeout=10 -o ExitOnForwardFailure=yes -N -L 127.0.0.1:<localPort>:<remoteHost>:<remotePort> <alias>` (no mux options) and waits up to 5s for the local port to accept TCP before returning. All via `spawn(..., { shell: false })`.

On Windows OpenSSH 9.5p2 the `ControlPath=<path>` option is rejected at connect time (`getsockname failed: Not a socket` / `Read from remote host ...: Unknown error`, exit -1); without an explicit ControlPath, ControlMaster is accepted but gives no speedup on that build. When ssh fails with `getsockname failed` / `not a socket` / `ControlPath` / `multiplexing` / `ControlMaster` in stderr, `runSsh` retries that call once without the mux options and remembers `muxSupported = false` for the rest of the process (so no further calls pay the failed-attempt latency).

### Snapshots

After every successful `ssh_probe` (not on error), one JSON line `{ ts, alias, ...probeResult }` is appended to `%USERPROFILE%\.sshctl\snapshots\<alias>.jsonl` (dir created 0700; override the base dir with env `SSHCTL_DATA_DIR`). `ssh_snapshot` / `ssh_snapshot_all` read it for the dashboard.

### Tunnels

Tunnels are **detached** `ssh -N` processes (`detached: true`, `windowsHide: true`, stdio ignored after the 5s port wait), recorded in `%USERPROFILE%\.sshctl\tunnels.json` (`SSHCTL_DATA_DIR` override; atomic tmp+rename) as `[{ id, alias, localPort, remoteHost, remotePort, pid, startedAt }]`. They survive the MCP server and the CLI process: stop one with `ssh_tunnel_close { id }` (MCP) or `sshctl tunnel-close <id>` (CLI, exit 0 when closed, 1 when the id was unknown). `ssh_tunnel_list` checks each pid with `process.kill(pid, 0)` and, on Windows, also requires `tasklist` to report its image as `ssh.exe` (a reused pid belongs to some other program, so it is not treated as the tunnel): alive → `state: 'running'`, dead → `state: 'exited'` reported once and removed from the file. If `tasklist` itself fails (timeout, missing), a live pid is assumed to be the tunnel (a stderr warning is printed) rather than pruning or killing it. `sshctl tunnel` prints the JSON line and exits; the ssh process keeps running. `remoteHost` accepts only `[A-Za-z0-9.:-]+`; it is resolved by the remote sshd.

### Sessions

`ssh_session_open` spawns one `ssh -T -o BatchMode=yes -o ConnectTimeout=10 <alias> sh -i` child (no PTY) and frames each `ssh_session_exec` command onto its stdin: `{ <command>; } 2>&1; __sshctl_rc=$?; printf '\n__SSHCTL_DONE_<nonce>__ %d\n' "$__sshctl_rc"`. The child's stdout is parsed for the sentinel line — everything before it is `output` (stdout and stderr merged, like a terminal) — and that exit code is `exitCode`. On timeout the session is killed and removed and `{ id, error: 'timeout', output: <partial>, timedOut: true }` is returned; if the child died the call returns `{ id, error: 'session closed', exitCode: <last> }`. Execs on one session are queued (one remote command at a time, in call order).

- State persists: `cd`, `export` and any other top-level shell change carry over to the next `ssh_session_exec` on the same session. Each exec costs one round trip (~150 ms measured on `zgocloud`), not a new SSH handshake (~2 s).
- One session is one ssh connection: it lives as long as the MCP server process (the child dies with it). Use `ssh_session_list` / `ssh_session_close`; `sshctl session-open <alias>` keeps the CLI process in the foreground and reads commands from stdin (one JSON reply per line, Ctrl+C or EOF ends it).
- No PTY by default: interactive / fullscreen programs (vim, top, less, sudo password prompts, `ssh` inside the session) do not work in a `sh` session. Commands read from stdin are not supported (stdin is the command stream). Use `mode: 'pty'` (below) when a terminal is needed.
- **PTY sessions** (`ssh_session_open { alias, mode: 'pty' }`, CLI `sshctl session-open <alias> pty`): the child is `ssh -tt -o BatchMode=yes -o ConnectTimeout=10 <alias>`, so the remote side is a real terminal (`tty` → `/dev/tty`, `/dev/pts/N`, `$TERM` from the local client). Each exec sends one line: `stty -echo` and a base64 sh script written to `/tmp/.sshctl_rc_<nonce>.run`; the script decodes the command into a temp file, runs it with `</dev/tty >/dev/tty 2>&1` (so `isatty`/`tty`/full-screen programs see the terminal), writes the exit code to a temp file, and prints the marker line `__SSHCTL_PTY_<nonce>__ <code>`. `output` is the bytes between the echoed frame line and the marker (CRLF as the terminal prints it); the marker line is the exit code. The echoed frame line and the trailing prompt stay out of `output`. The command reads the terminal as its stdin. No `ssh_exec` auto-reuse of a PTY session (a later `ssh_session_exec` still works): `sessionFor` skips `mode: 'pty'`. Commands always run in a child shell, so `cd`/`export` do NOT persist in a PTY session. Opening relies on `/dev/tty` existing on the remote. **Input**: while an exec is pending (e.g. `vi`, `less`, `sudo` waiting for a key/password), call `ssh_session_input { id, data }` to type raw keys into the terminal — the bytes go straight to the ssh child's stdin, and whatever the program printed shows up when the pending exec's marker arrives. With MCP this needs a client that can issue a tool call while another one is in flight; `ssh_session_exec` on a session with a pending exec queues behind it.
- `sh` is dash (Debian/Ubuntu `/bin/sh`). Plain commands (`echo`, `cd`, `export`, pipes, `&&`) run at the session shell's top level so `cd`/`export` persist. A command containing quotes, `#`, backslash, parens or a newline is base64-wrapped and runs as a script through `sh`, so `cd`/`export` inside such a command do NOT persist and `exit` only ends the wrapper (run plain `cd /tmp`, `export FOO=bar` to change the session). A command with unbalanced quotes gives `exitCode: 2` and does not break the session.
- The session shell is started with `-i` (interactive `sh`): without it, a `sh` reading commands from a pipe runs each line in a subshell and `cd`/`export` are lost. dash prints `can't access tty; job control turned off` and `# ` prompts on stderr; both stay out of `output`. The next frame is only written after the sentinel arrives (`sh -i` would otherwise hand the next line to the running command as its stdin). Commands whose output waits on stdin should end with `</dev/null`.
- `ssh_exec`-style audit: every `ssh_session_exec` appends one audit line with `tool: 'ssh_session_exec'`, `alias`, `command`, `ok`, `exitCode`, `durationMs` (an unknown session id is audited with `alias: null`).
- `ssh_exec` auto-reuse: `execOnHost` (also `ssh_cluster`, per host) looks for an open session for the alias with `sessionFor(alias)`. None → it auto-opens one (`openSession`, one shared in-flight open per alias via a `pendingOpens` map, so parallel first calls make one ssh connect) and runs the command there; later calls reuse it (~150 ms). Results carry `via: 'session'`, `stderr: ''` and stderr merged into `stdout`. `stdin`/`saveOutputTo` skip the session and use fresh `runSsh`. If the session cannot be opened, or the session is closed mid-call, the call falls back to `runSsh` once. A `ssh_exec` timeout kills and drops the session (`timedOut: true`, `via: 'session'`, stderr note). Auto-opened sessions are real sessions: `ssh_session_list` shows them, `ssh_session_close` closes them, and a later `ssh_exec` re-opens one. `ssh_probe`, `ssh_read`, `ssh_write`, `ssh_cron_*` never use sessions.

### Audit log

Every `ssh_exec`, `ssh_session_exec`, `ssh_cluster` (one line per host), `ssh_upload`, `ssh_download`, `ssh_read`, `ssh_write`, `ssh_cron_list`, `ssh_cron_add` and `ssh_cron_remove` appends one JSON line to `%USERPROFILE%\.sshctl\audit.jsonl` (`SSHCTL_DATA_DIR` override, dir 0700):

```json
{ "ts": "<ISO>", "tool": "ssh_exec", "alias": "zgocloud", "ok": true, "exitCode": 0, "durationMs": 1970, "command": "uptime" }
```

`ok` = `exitCode === 0 && !timedOut`. `command` (exec/cluster/cron-add/cron-remove) is verbatim, truncated to 500 chars; read/write log `path`; upload/download log `localPath` and `remotePath` instead. `cron_list` logs neither. If the tool fails before ssh runs (e.g. `ssh.exe` cannot be spawned), a line with `ok: false`, `exitCode: null`, `durationMs: 0` is still written and the error is rethrown; for `ssh_cluster` such a host becomes `{ alias, error }` in the results. A failed audit write prints a warning on stderr and never fails the tool call. Read it with `ssh_audit { alias?, limit? }` or `sshctl audit [alias] [limit]`.

### Periodic probe collector

Set `SSHCTL_COLLECT_SEC=<seconds>` and the MCP server probes every alias in `~/.ssh/config` every N seconds (one immediate tick at start, 250ms stagger, successful probes saved as snapshots like `ssh_probe`). The timer is unref'd, so the MCP server still exits when stdin closes. Or run it in the foreground / from Task Scheduler: `sshctl collect [intervalSec]` (prints one stderr line per tick; Ctrl+C stops it). Absent or `0` → off.

`sshctl collect --once` does one pass and exits: prints the summary array `[{ alias, ok, error? }]` to stdout (stderr gets the per-alias log lines) and exits 0 when every alias ok, 1 otherwise. This is what a Task Scheduler entry should run — the looping `collect` never exits, so a scheduled trigger would stack processes. On this machine: task `sshctl-collect`, every 5 minutes, `"<node.exe>" "D:\Projects\sshctl\bin\sshctl.mjs" collect --once`.

### `ssh_probe` output

```json
{
  "alias": "zgocloud",
  "hostname": "server.api18.com",
  "os": "Debian GNU/Linux 12 (bookworm)",
  "kernel": "6.1.0-42-amd64",
  "uptimeSec": 6178764.77,
  "load": [0.09, 0.07, 0.01],
  "cpuCores": 1,
  "memTotalKb": 947524,
  "memAvailableKb": 312260,
  "disks": [{ "mount": "/", "sizeKb": 26021868, "usedKb": 7936128, "availKb": 18085740, "usePct": 31 }],
  "systemdState": "degraded",
  "failedUnits": 1,
  "containers": [{ "name": "sharev", "status": "Up 16 hours" }],
  "partial": false,
  "durationMs": 2040
}
```

Numbers are numbers; a missing or unparseable field is `null` and sets `"partial": true` (also true when no disk is reported or `systemdState` is not a known systemd state). `disks` keeps only `/`, `/boot`, `/boot/efi` and real `/dev/...` mounts (overlay, tmpfs, devtmpfs and efivarfs are dropped). `containers` is `[]` when docker is absent or not permitted. On ssh failure (non-zero exit, timeout, empty stdout):

```json
{ "alias": "zgocloud", "error": "<stderr or 'ssh failed'>", "exitCode": 255, "durationMs": 1042 }
```

## CLI

```powershell
node bin/sshctl.mjs list
node bin/sshctl.mjs exec zgocloud "uptime"
node bin/sshctl.mjs upload zgocloud D:\tmp\a.txt /tmp/a.txt
node bin/sshctl.mjs download zgocloud /tmp/a.txt D:\tmp\a.txt
node bin/sshctl.mjs read zgocloud /etc/hostname [offset] [limit]
node bin/sshctl.mjs write zgocloud /tmp/a.txt D:\tmp\a.txt   # contentFile `-` reads stdin
node bin/sshctl.mjs cron-list zgocloud
node bin/sshctl.mjs cron-add zgocloud "0 3 * * *" "logrotate /etc/logrotate.conf"
node bin/sshctl.mjs cron-remove zgocloud "0 3 * * * logrotate /etc/logrotate.conf"
node bin/sshctl.mjs probe zgocloud
node bin/sshctl.mjs cluster zgocloud,shvps,hwcloud "hostname"
node bin/sshctl.mjs tunnel zgocloud 127.0.0.1 22
node bin/sshctl.mjs tunnel-close zgocloud:41234
node bin/sshctl.mjs snapshot zgocloud 2
node bin/sshctl.mjs snapshot-all
node bin/sshctl.mjs audit [alias] [limit]
node bin/sshctl.mjs session-open zgocloud   # foreground REPL: each stdin line is a command, Ctrl+C ends
node bin/sshctl.mjs session-open zgocloud pty   # same, with a remote terminal (mode: 'pty')
node bin/sshctl.mjs collect [intervalSec]
node bin/sshctl.mjs collect --once   # one pass, prints a summary array, exits (for Task Scheduler)
node bin/sshctl.mjs mcp
```

Prints JSON to stdout. Exit code is ssh's exit code for `exec`/scp failure (and for `probe` when ssh failed), 1 for a failed `cluster` host, 1 for `tunnel-close` when the id was not found, 2 for validation errors. `tunnel` prints the JSON line and exits; the ssh process stays detached until `ssh_tunnel_close`. `collect` runs in the foreground (stderr log per tick) until Ctrl+C.

## Tests

```powershell
node test/config.test.mjs
node test/probe.test.mjs
node test/cluster.test.mjs
node test/snapshot.test.mjs
node test/tunnel.test.mjs
node test/audit.test.mjs
node test/collector.test.mjs
node test/runner.test.mjs
node test/files.test.mjs
node test/cron.test.mjs
node test/session.test.mjs
```

## Add to magpie (MCP)

```powershell
magpie library mcp add sshctl node D:\Projects\sshctl\bin\sshctl.mjs mcp -- agents=codex,dsh,claude
```

## Security notes

- Only aliases present in `~/.ssh/config` are accepted; `*`, `?`, spaces, colons, leading `-` and any non `[A-Za-z0-9._-]` input is rejected.
- `ssh_list` never returns `IdentityFile` or other options.
- No shell interpolation; argv arrays only. scp paths starting with `-` are rejected.
- `BatchMode=yes` means no password prompts; only key/agent auth works.
- `audit.jsonl` stores command text verbatim (on purpose, for audit); it lives under `~/.sshctl` (dir 0700), not in the repo.
