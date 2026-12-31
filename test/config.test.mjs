import assert from 'node:assert/strict';
import { isDisplayableAlias, parseSshConfig } from '../src/config.mjs';

const config = `
# global comment
User nobody
Port 999

Host *
  User root
  Port 22
  IdentityFile ~/.ssh/id_ed25519

Host alpha bravo
  HostName 1.2.3.4
  User deploy   # inline comment
  Port 2200

Host * concrete
  User skipme

Host gamma
  HostName gamma.example.com

Host ?wildcard
  HostName nope

Match host foo
  User matchuser

Host delta
  User first
  User second
  Port 22
  PORT 2222
  IdentityFile ~/.ssh/secret
`;

const hosts = parseSshConfig(config);

assert.deepEqual(hosts, [
  { alias: 'alpha', host: '1.2.3.4', user: 'deploy', port: 2200 },
  { alias: 'bravo', host: '1.2.3.4', user: 'deploy', port: 2200 },
  { alias: 'concrete', host: 'concrete', user: 'skipme', port: 22 },
  { alias: 'gamma', host: 'gamma.example.com', user: undefined, port: 22 },
  { alias: 'delta', host: 'delta', user: 'second', port: 2222 },
]);

for (const h of hosts) {
  assert.ok(isDisplayableAlias(h.alias), `alias ${h.alias} must be concrete`);
  assert.ok(!JSON.stringify(h).includes('IdentityFile'));
}

// validation rejects wildcards and garbage
for (const bad of ['*', '?x', 'a b', 'a:b', 'a;b', '-o', '', 'foo\nbar', 'user@host']) {
  assert.equal(isDisplayableAlias(bad), false, `should reject ${JSON.stringify(bad)}`);
}
assert.equal(isDisplayableAlias('github.com'), true);
assert.equal(isDisplayableAlias('my_host-1.example'), true);
assert.equal(isDisplayableAlias('-oProxyCommand=x'), false);

// lines before first Host and Match blocks are ignored
assert.equal(hosts.some((h) => h.user === 'nobody' || h.user === 'matchuser'), false);
// a concrete alias sharing a Host line with a wildcard is still listed; the wildcard itself is not
assert.deepEqual(hosts.find((h) => h.alias === 'concrete'), { alias: 'concrete', host: 'concrete', user: 'skipme', port: 22 });
assert.equal(hosts.some((h) => h.alias === '*' || h.alias === '?wildcard'), false);

// sshctl:ignore: a header-line marker skips the whole block (every alias on that Host line)
const ignored = `
Host alpha
  HostName 1.2.3.4
Host github.com  # sshctl:ignore
  HostName github.com
  User git
  Port 22
Host bravo charlie # SSHCTL:IGNORE
  HostName 5.6.7.8
Host shared one  # see sshctl:ignore
  User git
Host shared
  User other
Host delta
  HostName delta.example
`;
assert.deepEqual(parseSshConfig(ignored), [
  { alias: 'alpha', host: '1.2.3.4', user: undefined, port: 22 },
  // later non-ignored block with the same alias still applies, without the ignored block's options
  { alias: 'shared', host: 'shared', user: 'other', port: 22 },
  { alias: 'delta', host: 'delta.example', user: undefined, port: 22 },
]);
// marker text on a Host name itself (no comment) is not a comment, so it is not a marker
assert.deepEqual(parseSshConfig('Host sshctl:ignore\n  HostName x\n'), []);
assert.deepEqual(parseSshConfig('Host hosted\n  HostName sshctl:ignore.example\n  User u\n'),
  [{ alias: 'hosted', host: 'sshctl:ignore.example', user: 'u', port: 22 }]);

// sshctl:ignore: a comment line inside the block skips it; the next block is unaffected
const inner = `
Host gitlab.com
  # sshctl:ignore
  HostName gitlab.com
  User git
Host git.example.com
  HostName git.example.com
  # managed by sshctl:ignore
  User git
Host good
  HostName 9.9.9.9
`;
assert.deepEqual(parseSshConfig(inner), [{ alias: 'good', host: '9.9.9.9', user: undefined, port: 22 }]);

console.log('ok');
