import { createRequire } from 'node:module';
import readline from 'node:readline';
import { stopCollector } from './collector.mjs';
import { outputOptions } from './output.mjs';
import { closeAllSessions } from './session.mjs';
import { callTool, toolDefinitions } from './tools.mjs';

const { version } = createRequire(import.meta.url)('../package.json');
const SUPPORTED_VERSIONS = ['2024-11-05'];
const outputDefaults = {
  compact: outputOptions.compact.default,
  maxOutputChars: outputOptions.maxOutputChars.default,
};

const send = (message) => process.stdout.write(JSON.stringify(message) + '\n');
const ok = (id, result) => send({ jsonrpc: '2.0', id, result });
const fail = (id, code, message) => send({ jsonrpc: '2.0', id, error: { code, message } });

function toolResult(value, isError = false) {
  return { content: [{ type: 'text', text: JSON.stringify(value) }], ...(isError ? { isError: true } : {}) };
}

async function handle(request) {
  const { id, method, params } = request;
  if (method === 'initialize') {
    const asked = params?.protocolVersion;
    ok(id, {
      protocolVersion: SUPPORTED_VERSIONS.includes(asked) ? asked : SUPPORTED_VERSIONS[0],
      serverInfo: { name: 'sshctl', version },
      capabilities: { tools: {} },
    });
  } else if (method === 'tools/list') {
    ok(id, { tools: toolDefinitions });
  } else if (method === 'tools/call') {
    try {
      ok(id, toolResult(await callTool(params?.name, params?.arguments, outputDefaults)));
    } catch (err) {
      ok(id, toolResult({ error: err.message }, true));
    }
  } else if (method === 'ping') {
    ok(id, {});
  } else if (id === undefined) {
    // Notifications (e.g. notifications/initialized) get no reply.
  } else {
    fail(id, -32601, `method not found: ${method}`);
  }
}

export function startMcpServer() {
  const lines = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
  const active = new Set();
  lines.once('close', () => {
    stopCollector();
    Promise.allSettled(active).then(closeAllSessions);
  });
  lines.on('line', (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    let request;
    try {
      request = JSON.parse(trimmed);
    } catch (err) {
      if (!(err instanceof SyntaxError)) throw err;
      fail(null, -32700, 'parse error: invalid JSON');
      return;
    }
    if (request === null || typeof request !== 'object' || request.jsonrpc !== '2.0' || typeof request.method !== 'string') {
      fail(request?.id ?? null, -32600, 'invalid request');
      return;
    }
    const pending = handle(request).catch((err) => {
      process.stderr.write(`sshctl: ${err.stack || err}\n`);
      if (request.id !== undefined) fail(request.id, -32603, err.message);
    }).finally(() => active.delete(pending));
    active.add(pending);
  });
}
