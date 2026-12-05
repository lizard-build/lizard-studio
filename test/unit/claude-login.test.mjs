// `claude auth login` driven by the panel (src/host/claude-host.mjs): a pasted code the CLI
// can't read must end the sign-in with a reason, not leave the card on "Signing in…".
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import vm from 'node:vm';

const source = readFileSync(new URL('../../src/host/claude-host.mjs', import.meta.url), 'utf8');
const code = source.slice(source.indexOf('// ---- interactive login'), source.indexOf('// ---- native folder chooser'));
const URL_LINE = "If the browser didn't open, visit: https://claude.com/cai/oauth/authorize?code=true&client_id=x\nPaste code here if prompted > ";

function setup() {
  const sent = [], children = [];
  const scope = {
    homedir: () => '/home', CHILD_ENV: {},
    send(msg) { sent.push(JSON.parse(JSON.stringify(msg))); },
    spawnClaude(args, opts) {
      const child = new EventEmitter();
      Object.assign(child, { args, opts, stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(), lines: [], signals: [] });
      child.stdin.on('data', (chunk) => child.lines.push(String(chunk)));
      child.kill = (signal) => { child.signals.push(signal); child.emit('exit', null, signal); };
      children.push(child);
      return child;
    },
  };
  vm.createContext(scope);
  vm.runInContext(code, scope);
  return { scope, sent, children };
}

test('a code the CLI calls invalid ends the sign-in with a reason', () => {
  const { scope, sent, children } = setup();
  scope.authLogin('chat-1');
  const [child] = children;
  child.stdout.emit('data', Buffer.from(URL_LINE));
  assert.deepEqual(sent.map((m) => m.type), ['authUrl']);
  scope.authCode('chat-1', '  sk-ant-oat01-abc  ');
  assert.deepEqual(child.lines, ['sk-ant-oat01-abc\n']);
  child.stdout.emit('data', Buffer.from('Invalid code. Please make sure the full code was copied.\n'));
  assert.deepEqual(child.signals, ['SIGKILL']);
  const done = sent.filter((m) => m.type === 'authDone');
  assert.equal(done.length, 1);
  assert.equal(done[0].id, 'chat-1');
  assert.equal(done[0].ok, false);
  assert.match(done[0].message, /^Invalid code: paste the code the sign-in page shows/);
  scope.authCode('chat-1', 'again');
  assert.equal(sent.at(-1).message, 'No sign-in is in progress.');
});

test('a code the CLI accepts or turns down on its own keeps the CLI outcome', () => {
  const { scope, sent, children } = setup();
  scope.authLogin('chat-1');
  children[0].stdout.emit('data', Buffer.from(URL_LINE));
  scope.authCode('chat-1', 'abc#def');
  children[0].stderr.emit('data', Buffer.from('Login failed: Request failed with status code 400\n'));
  children[0].emit('exit', 1);
  assert.deepEqual(children[0].signals, []);
  assert.match(sent.at(-1).message, /Login failed: Request failed with status code 400$/);

  scope.authLogin('chat-2');
  children[1].stdout.emit('data', Buffer.from(URL_LINE));
  scope.authCode('chat-2', 'good#state');
  children[1].stdout.emit('data', Buffer.from('Login successful.\n'));
  children[1].emit('exit', 0);
  assert.deepEqual(sent.at(-1), { type: 'authDone', id: 'chat-2', ok: true, message: '' });
});
