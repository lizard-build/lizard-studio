import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const source = readFileSync(new URL('../../src/panel/chat.js', import.meta.url), 'utf8');
const section = (from, to) => source.slice(source.indexOf(from), source.indexOf(to, source.indexOf(from)));
const cost = 'Total cost: $5.74\nTotal duration (API): 13m 49s\nTotal duration (wall): 33m 53s\nTotal code changes: 71 lines added, 40 lines removed\nUsage by model:\nclaude-opus-5-5: 172 input, 66.9k output';
function setup(harness = 'claude') {
  const sent = [], rendered = [], chat = { id: 'chat', harness, model: 'opus', started: true, turnRunning: false, queue: [] };
  const scope = { chats: new Map([['chat', chat]]), activeId: 'chat', connected: true, hostReady: true,
    Date, USAGE_THROTTLE_MS: 45000, codexUsage: { at: 0, fetching: false, rows: [] },
    usageState: { at: 0, fetching: false, rows: [] }, customModel: () => null,
    post: msg => { sent.push(msg); return true; },
    attachAssistantRow() {}, closeToolGroup() {}, atBottom: () => false,
    R: { markdown: text => { rendered.push(text); return text; } },
    absorbUsageDump() {}, showUsageMenu() {},
  };
  vm.createContext(scope);
  vm.runInContext(section('  const USAGE_LINE_RE', '  // Screenshot-matching labels') +
    section('  function refreshUsage(', '  // Accept replies still in flight') +
    section('  const SYNTHETIC_MODEL', '  // The CLI answers a local, zero-turn'), scope);
  return { scope, chat, sent, rendered };
}

test('Claude startup, turn completion and forced usage refresh never send chat prompts', () => {
  const { scope, sent, chat } = setup();
  for (let i = 0; i < 20; i++) { scope.refreshUsage(); scope.refreshUsage(true); }
  chat.turnRunning = true;
  scope.chats.set('idle', { ...chat, id: 'idle', turnRunning: false });
  scope.refreshUsage(true);
  scope.activeId = 'missing'; scope.refreshUsage(true);
  assert.equal(sent.length, 0);
  assert.equal(scope.usageState.fetching, false);
});

test('Codex still refreshes through its planUsage protocol with throttling', () => {
  const { scope, sent } = setup('codex');
  scope.refreshUsage(); scope.refreshUsage(true);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].type, 'planUsage');
  assert.equal(sent[0].agent, 'codex');
  scope.codexUsage.fetching = false; scope.codexUsage.at = Date.now();
  scope.refreshUsage(); assert.equal(sent.length, 1);
  scope.refreshUsage(true); assert.equal(sent.length, 2);
});

test('cost output from older usage probes is recognized without hiding ordinary prose', () => {
  const { scope } = setup();
  assert.equal(scope.isUsageText(cost), true);
  assert.equal(scope.isUsageDump('<local-command-stdout>' + cost + '</local-command-stdout>'), true);
  assert.equal(scope.usageEchoText({ model: '<synthetic>', content: [{ type: 'text', text: cost }] }), cost);
  assert.equal(scope.isUsageEchoResult({ num_turns: 0, result: cost }), true);
  assert.equal(scope.isUsageEchoResult({ num_turns: 1, result: cost }), false);
  assert.equal(scope.isUsageText('Total cost: $5.74 for this change.'), false);
  assert.equal(scope.isUsageText('Here is the report:\n' + cost), false);
  assert.equal(scope.isUsageText('Current session: 20% used'), true);
});

test('unasked cost replies stay hidden, while an explicit user request keeps its report', () => {
  const { scope, chat, rendered } = setup();
  const body = { appendChild() {} };
  assert.equal(scope.takeUsageReply(chat, body, cost, false), true);
  assert.equal(rendered.length, 0);
  assert.equal(scope.takeUsageReply(chat, body, cost, true), true);
  assert.deepEqual(rendered, [cost]);
});

test('worker replay hides old usage prompt bubbles and preserves real prompts', () => {
  const { scope, chat } = setup();
  const bubbles = [];
  Object.assign(scope, { CTX_MARK_RE: /<context>.*?<\/context>/g,
    userBubble: (_chat, text) => bubbles.push(text) });
  vm.runInContext('function replay(msg) {' + section('    if (msg.type === "backgroundReplay")', '    if (msg.type === "backgroundRestoreEnd")') + '}', scope);
  for (const text of ['/usage', '/usage-credits', '/extra-usage', 'Fix the bug', '/usage explain this'])
    scope.replay({ type: 'backgroundReplay', message: { type: 'backgroundPrompt', id: chat.id, text } });
  assert.deepEqual(bubbles, ['Fix the bug', '/usage explain this']);
});

test('transcript replay drops prior command reports in each CLI output shape', () => {
  const { scope, chat, rendered } = setup();
  const bubbles = [];
  Object.assign(scope, { activeId: 'other', replayStamp: 0, CTX_MARK_RE: /<context>.*?<\/context>/g,
    SYNTHETIC_USER_TAG_RE: /<local-command-caveat>.*?<\/local-command-caveat>/g,
    commandBubbleText: () => null, scanBgNotice() {}, scanAgentNotice() {},
    userBubble: (_chat, text) => bubbles.push(text), noteCtxUsage() {},
    ensureAssistantBody: () => ({ appendChild() {}, dataset: {} }), finalizeAssistant() {}, trayFinishedTurns() {},
    addText: (_chat, _body, text) => rendered.push(text),
    renderLocalCommandOutput: (_chat, text) => rendered.push(text),
  });
  vm.runInContext(section('  function replayTranscript(', '  // Render the output of a local slash command.'), scope);
  const stdout = '<local-command-stdout>' + cost + '</local-command-stdout>';
  scope.replayTranscript(chat, [
    { type: 'user', message: { content: '/usage' } },
    { type: 'user', message: { content: [{ type: 'text', text: '/usage' }] } },
    { type: 'local_command', content: stdout },
    { type: 'user', message: { content: stdout } },
    { type: 'assistant', message: { content: [{ type: 'text', text: cost }] } },
    { type: 'user', message: { content: 'My question' } },
    { type: 'assistant', message: { content: [{ type: 'text', text: 'Real answer' }] } },
  ]);
  assert.deepEqual(bubbles, ['My question']);
  assert.deepEqual(rendered, ['Real answer']);
});

test('Claude usage menu shows unavailable plan data instead of a permanent loading state', () => {
  const { scope, chat } = setup();
  const node = (tag, cls, text) => ({ tag, cls, text, children: [], appendChild(child) { this.children.push(child); } });
  const menu = node('div');
  Object.assign(scope, { els: { usageMenu: menu }, el: node, contextLimit: () => 1000000,
    usageMenuRow: (...args) => ({ args }), usageSkeletonRow() { throw Error('Unexpected loading placeholder'); } });
  chat.ctxTokens = 100;
  vm.runInContext(section('  function renderUsageMenu()', '  // Open the popover on demand'), scope);
  scope.renderUsageMenu();
  assert.equal(menu.children[1].children[1].text, 'Usage unavailable');
});

test('rate limit events fill Claude plan rows, persist them and hide windows past their reset', () => {
  const { scope, chat } = setup();
  const stored = {};
  let redraws = 0;
  const node = (tag, cls, text) => ({ tag, cls, text, children: [], appendChild(child) { this.children.push(child); } });
  Object.assign(scope, {
    chrome: { storage: { local: { set(values) { Object.assign(stored, values); } } } },
    refreshUsageUI() { redraws++; },
    els: { usageMenu: node('div') }, el: node, contextLimit: () => 1000000,
    usageMenuRow: (...args) => ({ args }), describeReset: (at) => 'at ' + at,
    normalizeUsageLabel: (label) => label,
  });
  vm.runInContext(section('  // Every reply\'s rate_limit_event', '  // A `/usage` reply identifies itself') +
    section('  function renderUsageMenu()', '  // Open the popover on demand'), scope);
  const soon = Math.floor(Date.now() / 1000) + 3600;
  scope.absorbRateLimitWindows({ status: 'allowed' });
  assert.equal(redraws, 0);
  scope.absorbRateLimitWindows({ status: 'allowed_warning', unifiedWindows: {
    five_hour: { utilization: 0.06, resetsAt: soon }, seven_day: { utilization: 0.5, resetsAt: soon + 86400 } } });
  assert.deepEqual(Array.from(scope.usageState.rows, r => [r.label, r.pct]), [['5-hour limit', 6], ['Weekly · all models', 50]]);
  assert.equal(stored.rkClaudePlanUsage.rows.length, 2);
  chat.ctxTokens = 100;
  scope.renderUsageMenu();
  const plan = scope.els.usageMenu.children[1];
  assert.deepEqual(plan.children.slice(1).map(r => [r.args[0], r.args[2], r.args[3]]),
    [['5-hour limit', '6%', 'Resets at ' + soon], ['Weekly · all models', '50%', 'Resets at ' + (soon + 86400)]]);
  scope.usageState.rows[0].resetsAt = Math.floor(Date.now() / 1000) - 1;
  scope.els.usageMenu = node('div');
  scope.renderUsageMenu();
  assert.deepEqual(scope.els.usageMenu.children[1].children.slice(1).map(r => r.args[0]), ['Weekly · all models']);
});

test('a cloud chat\'s usage menu ends with the sandbox\'s load; a chat on this computer has none', () => {
  const { scope, chat } = setup();
  const node = (tag, cls, text) => ({ tag, cls, text, children: [], appendChild(child) { this.children.push(child); } });
  let view = {};
  Object.assign(scope, { el: node, contextLimit: () => 1000000, normalizeUsageLabel: (label) => label,
    usageMenuRow: (...args) => ({ args }), usageSkeletonRow: (label) => ({ skeleton: label }),
    StudioCloudPanel: { sandboxLoad: () => view } });
  vm.runInContext(section('  function renderUsageMenu()', '  // Open the popover on demand'), scope);
  const render = () => { scope.els = { usageMenu: node('div') }; scope.renderUsageMenu(); return scope.els.usageMenu.children; };
  chat.ctxTokens = 100;
  assert.equal(render().length, 2);

  chat.where = 'cloud';
  let sandbox = render()[2];
  assert.equal(sandbox.children[0].text, 'Cloud sandbox');
  assert.deepEqual(sandbox.children.slice(1).map((r) => r.skeleton), ['CPU', 'Memory', 'Disk /workspace']);

  const GB = 2 ** 30;
  view = { load: { cores: 16, cpu: 4, load: 0.61, mem: { used: 3.4 * GB, total: 31.4 * GB, pct: 11 },
    disk: { path: '/workspace', used: 5.5 * GB, total: 49 * GB, pct: 12 } } };
  sandbox = render()[2];
  assert.equal(sandbox.children[0].text, 'Cloud sandbox · 16 vCPU');
  assert.deepEqual(sandbox.children.slice(1).map((r) => [r.args[0], r.args[1], r.args[2], r.args[3]]), [
    ['CPU', 4, '4%', 'load 0.61'], ['Memory', 11, '11%', '3.4 / 31.4 GB'], ['Disk /workspace', 12, '12%', '5.5 / 49.0 GB']]);

  view = { note: 'Paused' };
  sandbox = render()[2];
  assert.deepEqual(sandbox.children.map((c) => c.text), ['Cloud sandbox', 'Paused']);

  // A custom endpoint drops the plan section; the sandbox stays.
  scope.customModel = () => ({ id: 'custom' });
  const children = render();
  assert.equal(children.length, 2);
  assert.equal(children[1].children[0].text, 'Cloud sandbox');
});

test('the context ring uses the window the CLI reports for the model that answered', () => {
  const { scope, chat } = setup();
  Object.assign(scope, { CONTEXT_LIMITS: {}, DEFAULT_CONTEXT_LIMIT: 200000, CODEX_CONTEXT_LIMITS: {}, refreshUsageUI() {} });
  vm.runInContext(section('  function contextLimit(', '  // ---- Claude Code model catalog') +
    section('  // The result\'s modelUsage names', '  function trackCtxStream('), scope);
  assert.equal(scope.contextLimit(chat), 200000);
  scope.learnContextWindow(chat, { 'claude-opus-5-5': { contextWindow: 1000000 } });
  assert.equal(scope.contextLimit(chat), 200000, 'no answering model yet');
  chat.apiModel = 'claude-opus-5-5';
  scope.learnContextWindow(chat, {
    'claude-haiku-4-5-20251001': { contextWindow: 200000 },
    'claude-opus-5-5[1m]': { contextWindow: 1000000 },
  });
  assert.equal(scope.contextLimit(chat), 1000000);
  chat.model = 'haiku';
  assert.equal(scope.contextLimit(chat), 200000, 'a model switch drops the learned window');
});

test('reset times keep their minutes and skip the date when the reset is today', () => {
  const now = new Date(2026, 9, 20, 15, 38).getTime();
  const scope = { Date: class extends Date { constructor(...a) { super(...(a.length ? a : [now])); } static now() { return now; } } };
  vm.createContext(scope);
  vm.runInContext(section('  function describeReset(', '  // Refresh through a separate protocol request'), scope);
  const time = { hour: 'numeric', minute: '2-digit' };
  const today = new Date(2026, 9, 20, 17, 40), tomorrow = new Date(2026, 9, 21, 17, 40);
  assert.equal(scope.describeReset(today / 1000), today.toLocaleTimeString(undefined, time));
  assert.equal(scope.describeReset(tomorrow / 1000), tomorrow.toLocaleString(undefined, { month: 'short', day: 'numeric', ...time }));
  assert.match(scope.describeReset(tomorrow / 1000), /21/);
  assert.match(scope.describeReset(today / 1000), /40/);
  assert.equal(scope.describeReset(new Date(2026, 9, 24, 12).getTime() / 1000), 'in 4 days');
});
