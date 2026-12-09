import test from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, existsSync, lstatSync, mkdirSync, utimesSync, mkdtempSync, readdirSync, readlinkSync, statSync, symlinkSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createAntigravityProvider } from '../plugin/server/antigravity/provider.ts';
import { loadHostModule } from './helpers/plugin-doubles.mjs';
import { PROVIDER_CAPABILITIES } from '@getpaseo/plugin/server/provider';
import { auditCapabilities, CAPABILITY_IDS } from '../plugin/server/capabilities.ts';
import { createExecutableResolver } from '../plugin/server/executables.ts';

// Native-wire double: no installed agy, account, daemon or network is used.
// Like the real CLI it must be started with --gemini_dir; it records the root
// it saw so tests can assert where every process ran.
function fakeAgy(t, version = "1.5.20") {
  const cwd = mkdtempSync(join(tmpdir(), 'slp-antigravity-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const file = join(cwd, 'agy.mjs'), capture = join(cwd, 'input.jsonl');
  writeFileSync(file, `
import { appendFileSync, existsSync, lstatSync, mkdirSync, readdirSync, readlinkSync, statSync, writeFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
const flag = process.argv.find(arg => arg.startsWith('--gemini_dir='));
if (!flag) { console.error('fake agy: started without --gemini_dir'); process.exit(97); }
const root = flag.slice('--gemini_dir='.length);
const kind = process.argv.includes('--version') ? 'version' : process.argv.includes('models') ? 'models' : 'driver';
appendFileSync(process.env.TEST_CAPTURE + '.roots', JSON.stringify({
  kind, root, exists: existsSync(root), mode: existsSync(root) ? statSync(root).mode & 0o777 : null,
  entries: existsSync(root + '/config') ? readdirSync(root + '/config') : [],
  token: lstatSync(root + '/antigravity-cli/antigravity-oauth-token', { throwIfNoEntry: false }) ? readlinkSync(root + '/antigravity-cli/antigravity-oauth-token') : null,
}) + '\\n');
if (process.env.TEST_HANG_PROBE && kind !== 'driver') { writeFileSync(process.env.TEST_CAPTURE + '.pid', String(process.pid)); setInterval(() => {}, 1000); await new Promise(() => {}); }
if (kind === 'version') { console.log(${JSON.stringify(version)}); process.exit(0); }
if (kind === 'models') {
  if (process.env.TEST_FAIL_MODELS) { console.error('fake models failed'); process.exit(1); }
  console.log('gemini-test\\tTest model'); process.exit(0);
}
appendFileSync(process.env.TEST_CAPTURE + '.argv', JSON.stringify(process.argv.slice(2)) + '\\n');
appendFileSync(process.env.TEST_CAPTURE + '.environment', (process.env.SLP_ANTIGRAVITY_MCP_V1 || '{}') + '\\n');
// Like agy 1.5.20: a root only resumes conversations that live in its own store.
const resume = process.argv.includes('--conversation') ? process.argv[process.argv.indexOf('--conversation') + 1] : null;
const store = root + '/antigravity-cli/conversations';
if (resume && !existsSync(store + '/' + resume + '.db')) { console.error('fake agy: conversation not found: ' + resume); process.exit(1); }
if (process.env.TEST_FAIL_OPEN) { console.error('fake startup failed'); process.exit(1); }
const conversation = 'native-conversation';
if (!resume) { mkdirSync(store, { recursive: true }); writeFileSync(store + '/' + conversation + '.db', 'fresh conversation'); }
console.log(JSON.stringify({ event: 'init', conversation_id: conversation, init: { model: 'gemini-test' } }));
let ordinal = 0;
for await (const line of createInterface({ input: process.stdin })) {
  const frame = JSON.parse(line); appendFileSync(process.env.TEST_CAPTURE, JSON.stringify(frame) + '\\n');
  console.log(JSON.stringify({ event: 'step_update', step_update: {
    conversation_id: conversation, step_index: ordinal++, state: 'DONE', step_type: 'agent_response', text_delta: 'done',
    usage: { input_tokens: 5, output_tokens: 2, cache_read_tokens: 0 }
  }}));
  const denied_actions = String(frame.message?.content ?? '').includes('deny me') ? [{ action: 'command', display_name: 'rm -rf /' }] : [];
  console.log(JSON.stringify({ event: 'result', result: { conversation_id: conversation, status: 'SUCCESS', denied_actions } }));
}
`);
  // A stand-in for the user's ~/.gemini; the provider links its read-only inputs into each state root.
  const sharedHome = join(cwd, 'shared-gemini');
  mkdirSync(join(sharedHome, 'config', 'projects'), { recursive: true });
  writeFileSync(join(sharedHome, 'config', 'mcp_config.json'), '{"mcpServers":{}}');
  writeFileSync(join(sharedHome, 'config', 'hooks.json'), '{}');
  writeFileSync(join(sharedHome, 'config', 'config.json'), '{"userSettings":{}}', { mode: 0o600 });
  writeFileSync(join(sharedHome, 'config', '.migrated'), '');
  writeFileSync(join(sharedHome, 'config', 'projects', 'default-cli-project.json'), '{}');
  mkdirSync(join(sharedHome, 'skills'));
  writeFileSync(join(sharedHome, 'GEMINI.md'), 'shared instructions');
  const state = { base: join(cwd, 'seat-state'), sharedHome };
  const roots = () => existsSync(capture + '.roots') ? readFileSync(capture + '.roots', 'utf8').trim().split('\n').map(JSON.parse) : [];
  return { cwd, capture, state, sharedHome, roots, launch: { command: process.execPath, args: [file], env: { TEST_CAPTURE: capture } } };
}

function exchange(connection, input, predicate) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => { off(); reject(new Error(`no reply to ${input.type}`)); }, 5000);
    const off = connection.onEvent(event => {
      if (event.type === 'request.failed' || event.type === 'session.runtime_failed') {
        clearTimeout(timer); off(); reject(new Error(JSON.stringify(event))); return;
      }
      if (predicate(event)) { clearTimeout(timer); off(); resolve(event); }
    });
    Promise.resolve(connection.send(input)).catch(error => { clearTimeout(timer); off(); reject(error); });
  });
}

test('Antigravity registered role provider discovers and runs native turns with persisted role context', async t => {
  const f = fakeAgy(t);
  const registration = createAntigravityProvider('slp-antigravity-peer', 'SLP Antigravity Peer', f.state);
  assert.equal(registration.id, 'slp-antigravity-peer');
  assert.equal(registration.requiresConfiguration, true);
  const fallback = { command: registration.command[0], args: registration.command.slice(1), env: f.launch.env };
  assert.equal((await registration.status({ launch: fallback })).available, false);
  assert.equal(await registration.getCatalogCacheKey({ launch: fallback }), undefined);
  await assert.rejects(registration.connect({ versions: [1], capabilities: PROVIDER_CAPABILITIES, launch: fallback }), /supply the Antigravity launch/);
  assert.deepEqual(await registration.status({ launch: f.launch }), { available: true });
  const connection = await registration.connect({ versions: [1], capabilities: PROVIDER_CAPABILITIES, launch: f.launch });
  t.after(() => connection.close());
  const events = []; connection.onEvent(event => events.push(event));
  const catalog = await exchange(connection, { type: 'catalog', requestId: 'catalog', cwd: f.cwd }, e => e.type === 'catalog');
  assert.equal(catalog.catalog.models[0].id, 'gemini-test');
  await exchange(connection, { type: 'session.open', requestId: 'open', sessionId: 'seat', config: {
    cwd: f.cwd, env: {}, mcpServers: {}, model: 'gemini-test', mode: 'full-access', systemPrompt: 'ROLE POLICY', persist: true,
  } }, e => e.type === 'session.ready');
  for (const [id, text] of [['first', 'first brief'], ['second', 'follow-up']]) {
    await exchange(connection, { type: 'session.prompt', sessionId: 'seat', prompt: {
      clientMessageId: id, delivery: 'turn', input: { type: 'message', content: [{ type: 'text', text }] },
    } }, e => e.type === 'session.turn' && e.state === 'completed');
  }
  const sent = readFileSync(f.capture, 'utf8').trim().split('\n').map(JSON.parse);
  assert.equal(sent[0].message.content, 'ROLE POLICY\n\nfirst brief');
  assert.equal(sent[1].message.content, 'ROLE POLICY\n\nfollow-up');
  assert.deepEqual(events.filter(e => e.type === 'timeline.item' && e.item.type === 'user_message').map(e => e.item.text), ['first brief', 'follow-up']);
  assert.ok(events.some(e => e.type === 'session.opened' && e.persistence.data.conversationId === 'native-conversation'));
  assert.equal(connection.capabilities.includes('prompt.steer'), false);
  await assert.rejects(connection.send({ type: 'session.prompt', sessionId: 'seat', prompt: {
    clientMessageId: 'steer', delivery: 'steer', input: { type: 'message', content: [{ type: 'text', text: 'never send' }] },
  } }), /prompt.steer/);
  const persistence = events.find(e => e.type === 'session.opened').persistence;
  await exchange(connection, { type: 'session.close', sessionId: 'seat', requestId: 'close' }, e => e.type === 'session.closed');
  await exchange(connection, { type: 'session.open', requestId: 'resume', sessionId: 'resumed', persistence, config: {
    cwd: f.cwd, env: {}, mcpServers: {}, model: 'gemini-test', mode: 'full-access', systemPrompt: 'ROLE POLICY', persist: true,
  } }, e => e.type === 'session.ready');
  await exchange(connection, { type: 'session.prompt', sessionId: 'resumed', prompt: {
    clientMessageId: 'third', delivery: 'turn', input: { type: 'message', content: [{ type: 'text', text: 'after resume' }] },
  } }, e => e.type === 'session.turn' && e.state === 'completed');
  const resumedSent = readFileSync(f.capture, 'utf8').trim().split('\n').map(JSON.parse);
  assert.equal(resumedSent[2].message.content, 'ROLE POLICY\n\nafter resume', 'resume reasserts current role instructions');
  const launches = readFileSync(f.capture + '.argv', 'utf8').trim().split('\n').map(JSON.parse);
  assert.ok(!launches[0].includes('--conversation'));
  assert.equal(launches[1][launches[1].indexOf('--conversation') + 1], 'native-conversation');
  assert.deepEqual(events.filter(e => e.type === 'session.notice'), [], 'open and resume emit no startup notice');
});

test('Antigravity reports policy denials as a session notice', async t => {
  const f = fakeAgy(t);
  const registration = createAntigravityProvider('slp-antigravity-peer', 'SLP Antigravity Peer', f.state);
  const connection = await registration.connect({ versions: [1], capabilities: PROVIDER_CAPABILITIES, launch: f.launch });
  t.after(() => connection.close());
  const events = []; connection.onEvent(event => events.push(event));
  await exchange(connection, { type: 'session.open', requestId: 'open', sessionId: 'seat', config: {
    cwd: f.cwd, env: {}, mcpServers: {}, model: 'gemini-test', mode: 'full-access', persist: false,
  } }, e => e.type === 'session.ready');
  await exchange(connection, { type: 'session.prompt', sessionId: 'seat', prompt: {
    clientMessageId: 'deny', delivery: 'turn', input: { type: 'message', content: [{ type: 'text', text: 'deny me' }] },
  } }, e => e.type === 'session.turn' && e.state === 'completed');
  const notices = events.filter(e => e.type === 'session.notice');
  assert.equal(notices.length, 1);
  assert.equal(notices[0].sessionId, 'seat');
  assert.match(notices[0].notice.id, /:denied$/);
  assert.equal(notices[0].notice.title, 'Shell command denied');
  assert.ok(!notices.some(e => e.notice.id.endsWith(':full-access')));
});

test('Antigravity records configured MCP plumbing without claiming full live acceptance', () => {
  const { records } = auditCapabilities({ now: new Date(0).toISOString(), observed: { rpcDispatched: false, providersSnapshot: null, agentsList: null } });
  const row = records.find(r => r.family === 'antigravity' && r.capabilityId === CAPABILITY_IDS.mcpStdioLaunch);
  assert.equal(row.status, 'supported');
  assert.match(row.evidenceRef, /current session environment/);
  const live = records.find(r => r.family === 'antigravity' && r.capabilityId === CAPABILITY_IDS.probeCreateMcpEnv);
  assert.equal(live.status, 'unknown');
});

// Exercise host launch resolution with a native-wire double, never a live daemon.
test('host resolves the explicit launcher override and leaves the default unavailable', async t => {
  const host = await loadHostModule('agent/plugin-provider.js');
  if (!host?.PluginAgentClientRegistry) { t.skip('host provider module unavailable'); return; }
  const f = fakeAgy(t);
  const registry = new host.PluginAgentClientRegistry({ warn() {} });
  t.after(() => registry.shutdown());
  const registration = createAntigravityProvider('slp-antigravity-peer', undefined, f.state);
  registry.replace([registration]);
  assert.equal(await registry.clients()[registration.id].isAvailable(), false);
  const client = registry.definitions()[registration.id].createClient({ warn() {} }, {
    command: { mode: 'replace', argv: [f.launch.command, ...f.launch.args] }, env: f.launch.env,
  });
  assert.equal(await client.isAvailable(), true, JSON.stringify(await client.getDiagnostic()));
  const catalog = await client.fetchCatalog({ scope: 'workspace', cwd: f.cwd });
  assert.equal(catalog.models[0].id, 'gemini-test');
});

test('older native CLIs fail catalog admission before a session is opened', async t => {
  const f = fakeAgy(t, '1.5.19');
  const registration = createAntigravityProvider('slp-antigravity-peer', undefined, f.state);
  assert.equal((await registration.status({ launch: f.launch })).available, false);
  const connection = await registration.connect({ versions: [1], capabilities: PROVIDER_CAPABILITIES, launch: f.launch });
  t.after(() => connection.close());
  await assert.rejects(exchange(connection, { type: 'catalog', requestId: 'old', cwd: f.cwd }, e => e.type === 'catalog'), /1.5.20/);
});

test('MCP opens bind persistence, refresh endpoint data and refuse changed native declarations', async t => {
  const f = fakeAgy(t);
  const registration = createAntigravityProvider('slp-antigravity-peer', undefined, f.state);
  const connection = await registration.connect({ versions: [1], capabilities: PROVIDER_CAPABILITIES, launch: f.launch });
  t.after(() => connection.close());
  const cfg = token => ({ cwd: f.cwd, env: {}, mcpServers: { paseo: { type: 'http', url: 'http://127.0.0.1/' + token, headers: { Authorization: token } } }, model: 'gemini-test', mode: 'full-access', persist: true });
  const first = await exchange(connection, { type: 'session.open', requestId: 'one', sessionId: 'one', config: cfg('old') }, e => e.type === 'session.opened');
  assert.equal(first.persistence.version, 4);
  await exchange(connection, { type: 'session.close', requestId: 'close-one', sessionId: 'one' }, e => e.type === 'session.closed');
  const firstArgs = JSON.parse(readFileSync(f.capture + '.argv', 'utf8').trim());
  const roots = firstArgs.flatMap((arg, i) => arg === '--add-dir' ? [firstArgs[i + 1]] : []).filter(p => p !== f.cwd);
  assert.equal(roots.length, 1); assert.equal(existsSync(roots[0]), false);
  const resumed = await exchange(connection, { type: 'session.open', requestId: 'two', sessionId: 'two', config: cfg('new'), persistence: first.persistence }, e => e.type === 'session.opened');
  assert.equal(resumed.persistence.data.mcpNamespace, first.persistence.data.mcpNamespace);
  assert.equal(resumed.persistence.data.mcpBinding, first.persistence.data.mcpBinding);
  const maps = readFileSync(f.capture + '.environment', 'utf8').trim().split('\n').map(JSON.parse);
  assert.equal(maps[1].servers.paseo.headers.Authorization, 'new');
  const legacyV2 = { version: 2, data: { conversationId: first.persistence.data.conversationId, mcpBinding: first.persistence.data.mcpBinding } };
  await assert.rejects(exchange(connection, { type: 'session.open', requestId: 'old-mcp', sessionId: 'old-mcp', config: cfg('new'), persistence: legacyV2 }, e => e.type === 'session.opened'), /MCP_BINDING_CHANGED/);
  const legacyV1 = { version: 1, data: { conversationId: first.persistence.data.conversationId } };
  await assert.rejects(exchange(connection, { type: 'session.open', requestId: 'v1-mcp', sessionId: 'v1-mcp', config: cfg('new'), persistence: legacyV1 }, e => e.type === 'session.opened'), /MCP_BINDING_CHANGED/);
  const changedNamespace = { ...first.persistence, data: { ...first.persistence.data, mcpNamespace: 'b'.repeat(32) } };
  await assert.rejects(exchange(connection, { type: 'session.open', requestId: 'namespace', sessionId: 'namespace', config: cfg('new'), persistence: changedNamespace }, e => e.type === 'session.opened'), /MCP_BINDING_CHANGED/);
  const noMcp = { ...cfg('new'), mcpServers: {} };
  const { mcpBinding } = await import('../plugin/server/antigravity/internal/mcp.ts');
  sharedConversation(f);
  for (const version of [1, 2]) {
    const old = { version, data: { conversationId: first.persistence.data.conversationId, ...(version === 2 ? { mcpBinding: mcpBinding(noMcp) } : {}) } };
    const migrated = await exchange(connection, { type: 'session.open', requestId: 'legacy-' + version, sessionId: 'legacy-' + version, config: noMcp, persistence: old }, e => e.type === 'session.opened');
    assert.equal(migrated.persistence.version, 4, 'a retained conversation is copied into a private root and persists as v4');
  }
  const different = cfg('new'); different.mcpServers = { another: different.mcpServers.paseo };
  await assert.rejects(exchange(connection, { type: 'session.open', requestId: 'different', sessionId: 'different', config: different, persistence: first.persistence }, e => e.type === 'session.opened'), /MCP_BINDING_CHANGED/);
});

test('failed native MCP opens remove their temporary carrier', async t => {
  const f = fakeAgy(t); f.launch.env.TEST_FAIL_OPEN = 'yes';
  const registration = createAntigravityProvider('slp-antigravity-peer', undefined, f.state);
  const connection = await registration.connect({ versions: [1], capabilities: PROVIDER_CAPABILITIES, launch: f.launch });
  t.after(() => connection.close());
  await assert.rejects(exchange(connection, { type: 'session.open', requestId: 'fail', sessionId: 'fail', config: {
    cwd: f.cwd, env: {}, mcpServers: { slp_desk: { type: 'stdio', command: '/bin/false' } }, model: 'gemini-test', mode: 'full-access', persist: true,
  } }, e => e.type === 'session.opened'), /fake startup failed/);
  const args = JSON.parse(readFileSync(f.capture + '.argv', 'utf8').trim());
  const root = args.flatMap((arg, i) => arg === '--add-dir' ? [args[i + 1]] : []).find(p => p !== f.cwd);
  assert.equal(typeof root, 'string'); assert.equal(existsSync(root), false);
});

test('a group signal that fails with EPERM, ESRCH or another code never throws', async t => {
  const { signalProcess } = await import('../plugin/server/antigravity/internal/signals.ts');
  const kill = process.kill;
  t.after(() => { process.kill = kill; });
  for (const code of ['EPERM', 'ESRCH', 'EINVAL']) {
    const sent = [];
    process.kill = (pid, signal) => { sent.push([pid, signal]); throw Object.assign(new Error(`kill ${code}`), { code }); };
    assert.doesNotThrow(() => signalProcess({ platform: 'darwin', pid: 4242, signal: 'SIGKILL' }), code);
    assert.deepEqual(sent, [[-4242, 'SIGKILL']], `${code} signals only the owned group, never a reusable leader pid`);
  }
});

test('closing a session whose process group answers EPERM settles instead of failing the plugin', async t => {
  const f = fakeAgy(t);
  const registration = createAntigravityProvider('slp-antigravity-peer', undefined, f.state);
  const connection = await registration.connect({ versions: [1], capabilities: PROVIDER_CAPABILITIES, launch: f.launch });
  t.after(() => connection.close());
  await exchange(connection, { type: 'session.open', requestId: 'open', sessionId: 'eperm', config: {
    cwd: f.cwd, env: {}, mcpServers: {}, model: 'gemini-test', mode: 'full-access', persist: true,
  } }, e => e.type === 'session.ready');
  const kill = process.kill;
  t.after(() => { process.kill = kill; });
  process.kill = (pid, signal) => {
    if (pid < 0) throw Object.assign(new Error('kill EPERM'), { code: 'EPERM' });
    return kill.call(process, pid, signal);
  };
  await exchange(connection, { type: 'session.close', requestId: 'close', sessionId: 'eperm' }, e => e.type === 'session.closed');
});

test('new MCP namespaces keep every Paseo and desk tool name inside the native 64-character limit', async t => {
  const { newMcpNamespace } = await import('../plugin/server/antigravity/internal/mcp.ts');
  const longest = ['list_pending_permissions', 'slp_assignment_register', 'slp_rollout_transition', 'start_workspace_script', 'list_workspace_scripts'];
  for (let i = 0; i < 20; i++) {
    const namespace = newMcpNamespace();
    assert.match(namespace, /^[a-f0-9]{16}$/);
    for (const tool of longest) for (const index of [0, 9]) {
      const name = `mcp_slp-${namespace}-${index}_${tool}`;
      assert.ok(name.length <= 64, `${name} has ${name.length} characters`);
    }
  }
  const f = fakeAgy(t);
  const registration = createAntigravityProvider('slp-antigravity-peer', undefined, f.state);
  const connection = await registration.connect({ versions: [1], capabilities: PROVIDER_CAPABILITIES, launch: f.launch });
  t.after(() => connection.close());
  const config = { cwd: f.cwd, env: {}, mcpServers: { paseo: { type: 'http', url: 'http://127.0.0.1/x', headers: {} } }, model: 'gemini-test', mode: 'full-access', persist: true };
  const opened = await exchange(connection, { type: 'session.open', requestId: 'short', sessionId: 'short', config }, e => e.type === 'session.opened');
  assert.match(opened.persistence.data.mcpNamespace, /^[a-f0-9]{16}$/);
  const { mcpBinding } = await import('../plugin/server/antigravity/internal/mcp.ts');
  const legacyNamespace = 'c'.repeat(32);
  sharedConversation(f);
  const legacy = { version: 3, data: { conversationId: opened.persistence.data.conversationId, mcpBinding: mcpBinding(config, legacyNamespace), mcpNamespace: legacyNamespace } };
  const resumed = await exchange(connection, { type: 'session.open', requestId: 'legacy', sessionId: 'legacy', config, persistence: legacy }, e => e.type === 'session.opened');
  assert.equal(resumed.persistence.data.mcpNamespace, legacyNamespace, 'a retained 32-hex namespace resumes unchanged');
  assert.equal(resumed.persistence.version, 4);
  const resumedDriver = f.roots().filter(r => r.kind === 'driver').pop();
  assert.notEqual(resumedDriver.root.split('/').pop(), opened.persistence.data.stateRootId, 'the legacy conversation resumed in its own migrated root');
  assert.ok(existsSync(join(resumedDriver.root, 'antigravity-cli', 'conversations', 'native-conversation.db')));
});

const seatConfig = f => ({ cwd: f.cwd, env: {}, mcpServers: {}, model: 'gemini-test', mode: 'full-access', persist: true });

async function connect(t, f) {
  const registration = createAntigravityProvider('slp-antigravity-peer', undefined, f.state);
  const connection = await registration.connect({ versions: [1], capabilities: PROVIDER_CAPABILITIES, launch: f.launch });
  t.after(() => connection.close());
  return { registration, connection };
}

test('every seat driver runs in its own private state root that links the shared read inputs', async t => {
  const f = fakeAgy(t);
  const { connection } = await connect(t, f);
  const a = await exchange(connection, { type: 'session.open', requestId: 'a', sessionId: 'a', config: seatConfig(f) }, e => e.type === 'session.opened');
  const b = await exchange(connection, { type: 'session.open', requestId: 'b', sessionId: 'b', config: seatConfig(f) }, e => e.type === 'session.opened');
  const drivers = f.roots().filter(r => r.kind === 'driver');
  assert.equal(drivers.length, 2);
  assert.notEqual(drivers[0].root, drivers[1].root, 'two open seats never share a store');
  for (const [driver, opened] of [[drivers[0], a], [drivers[1], b]]) {
    assert.equal(opened.persistence.data.stateRootId, driver.root.split('/').pop(), 'persistence names the root that ran the process');
    assert.ok(driver.root.startsWith(f.state.base + '/'), 'roots live under the plugin state base');
    assert.equal(driver.exists, true);
    assert.equal(driver.mode, 0o700);
    assert.ok(driver.entries.includes('mcp_config.json') && driver.entries.includes('hooks.json'), 'shared config entries are linked');
    assert.ok(!driver.entries.includes('projects') || !lstatSync(join(driver.root, 'config', 'projects')).isSymbolicLink(), 'projects stay private');
  }
  const root = drivers[0].root;
  assert.equal(readlinkSync(join(root, 'config', 'mcp_config.json')), join(f.sharedHome, 'config', 'mcp_config.json'));
  assert.equal(readlinkSync(join(root, 'skills')), join(f.sharedHome, 'skills'));
  assert.equal(readlinkSync(join(root, 'GEMINI.md')), join(f.sharedHome, 'GEMINI.md'));
  assert.equal(lstatSync(join(root, 'config', 'config.json')).isSymbolicLink(), false, 'agy rewrites config.json, so each seat owns a copy');
  assert.equal(readFileSync(join(root, 'config', 'config.json'), 'utf8'), '{"userSettings":{}}');
  assert.equal(existsSync(join(root, 'config', '.migrated')), false, 'agy-owned bookkeeping is not shared');
  assert.equal(lstatSync(join(root, 'antigravity-cli')).isSymbolicLink(), false, 'conversations stay private: nothing links the shared store');
  assert.equal(existsSync(join(f.sharedHome, 'antigravity-cli')), false, 'a seat never writes into the shared store');
});

test('the agy sign-in file is linked into seat and probe roots only when the user has one', async t => {
  const f = fakeAgy(t);
  mkdirSync(join(f.sharedHome, 'antigravity-cli'));
  const token = join(f.sharedHome, 'antigravity-cli', 'antigravity-oauth-token');
  writeFileSync(token, 'signed in');
  const { connection } = await connect(t, f);
  await exchange(connection, { type: 'session.open', requestId: 'a', sessionId: 'a', config: seatConfig(f) }, e => e.type === 'session.opened');
  assert.ok(f.roots().length >= 2);
  for (const r of f.roots()) assert.equal(r.token, token, r.kind + ' root links the sign-in file, not a copy');
});

test('no sign-in link is created when the user keeps the login elsewhere', async t => {
  const f = fakeAgy(t);
  const { connection } = await connect(t, f);
  await exchange(connection, { type: 'session.open', requestId: 'a', sessionId: 'a', config: seatConfig(f) }, e => e.type === 'session.opened');
  assert.ok(f.roots().length >= 2);
  for (const r of f.roots()) assert.equal(r.token, null);
});

test('a retained v4 session reopens the same state root and conversation', async t => {
  const f = fakeAgy(t);
  const { connection } = await connect(t, f);
  const first = await exchange(connection, { type: 'session.open', requestId: 'one', sessionId: 'one', config: seatConfig(f) }, e => e.type === 'session.opened');
  await exchange(connection, { type: 'session.close', requestId: 'close', sessionId: 'one' }, e => e.type === 'session.closed');
  const second = await exchange(connection, { type: 'session.open', requestId: 'two', sessionId: 'two', config: seatConfig(f), persistence: first.persistence }, e => e.type === 'session.opened');
  assert.equal(second.persistence.version, 4);
  assert.deepEqual(second.persistence.data.stateRootId, first.persistence.data.stateRootId);
  const drivers = f.roots().filter(r => r.kind === 'driver');
  assert.equal(drivers[1].root, drivers[0].root);
  const argv = readFileSync(f.capture + '.argv', 'utf8').trim().split('\n').map(JSON.parse);
  assert.equal(argv[1][argv[1].indexOf('--conversation') + 1], 'native-conversation');
  const bad = { ...first.persistence, data: { ...first.persistence.data, stateRootId: '../../escape' } };
  await assert.rejects(exchange(connection, { type: 'session.open', requestId: 'bad', sessionId: 'bad', config: seatConfig(f), persistence: bad }, e => e.type === 'session.opened'));
});

test('catalog and status probes run in a throwaway root that is removed afterwards', async t => {
  const f = fakeAgy(t);
  const { registration, connection } = await connect(t, f);
  assert.deepEqual(await registration.status({ launch: f.launch }), { available: true });
  await exchange(connection, { type: 'catalog', requestId: 'catalog', cwd: f.cwd }, e => e.type === 'catalog');
  const probes = f.roots();
  assert.deepEqual(probes.map(r => r.kind), ['version', 'models', 'version', 'models']);
  for (const probe of probes) {
    assert.ok(probe.root.startsWith(f.state.base + '/'));
    assert.equal(probe.exists, true);
    assert.ok(probe.entries.includes('mcp_config.json'), 'a probe sees the same account and gateway config');
    assert.equal(existsSync(probe.root), false, 'throwaway root is gone after the probe');
  }
  assert.notEqual(probes[0].root, probes[2].root);
  assert.deepEqual(readdirSync(f.state.base), [], 'probes leave nothing in the state base');
});

test('a failing probe still removes its throwaway root', async t => {
  const f = fakeAgy(t); f.launch.env.TEST_FAIL_MODELS = 'yes';
  const { registration } = await connect(t, f);
  const status = await registration.status({ launch: f.launch });
  assert.equal(status.available, false);
  assert.match(status.diagnostic, /fake models failed/);
  const probes = f.roots();
  assert.ok(probes.length >= 2);
  for (const probe of probes) assert.equal(existsSync(probe.root), false);
});

test('an agy older than the first verified state-root release fails admission', async t => {
  const f = fakeAgy(t, '1.5.19');
  const { registration } = await connect(t, f);
  const status = await registration.status({ launch: f.launch });
  assert.equal(status.available, false);
  assert.match(status.diagnostic, /1\.5\.20/);
});

test('no process starts without an owned state root', async () => {
  const { probe, startDriver } = await import('../plugin/server/antigravity/internal/process.ts');
  const launch = { command: process.execPath, args: ['--eval', 'process.exit(0)'], env: {} };
  for (const stateRoot of ['', 'relative/root']) {
    await assert.rejects(probe({ launch, args: ['--version'], stateRoot }), /state root/);
    assert.throws(() => startDriver({ launch, config: { cwd: tmpdir(), env: {}, mcpServers: {} }, conversationId: null, mcpAgent: null, stateRoot, onFrame() {}, onExit() {} }), /state root/);
  }
});

test('seat state roots are idempotent, validate ids and tolerate a missing shared home', async t => {
  const { openSeatStateRoot, releaseSeatStateRoot, withProbeRoot } = await import('../plugin/server/antigravity/internal/state-root.ts');
  const dir = mkdtempSync(join(tmpdir(), 'slp-state-root-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const state = { base: join(dir, 'base'), sharedHome: join(dir, 'does-not-exist') };
  const id = 'a1b2c3d4e5f60718';
  t.after(() => releaseSeatStateRoot(state, id));
  const path = await openSeatStateRoot(state, id);
  assert.equal(path, join(state.base, id));
  assert.equal(statSync(path).mode & 0o777, 0o700);
  await releaseSeatStateRoot(state, id);
  assert.equal(await openSeatStateRoot(state, id), path, 'reopening a released root returns the same root');
  for (const bad of ['', '../x', 'A1B2C3D4E5F60718', 'a1b2']) await assert.rejects(openSeatStateRoot(state, bad), /state root id/);
  let seen;
  await assert.rejects(withProbeRoot(state, async root => { seen = root; throw new Error('probe boom'); }), /probe boom/);
  assert.equal(existsSync(seen), false, 'a throwing probe leaves no root behind');
});

// A conversation as an older plugin left it: in the shared agy store.
function sharedConversation(f, id = 'native-conversation') {
  const store = join(f.sharedHome, 'antigravity-cli');
  mkdirSync(join(store, 'conversations'), { recursive: true });
  mkdirSync(join(store, 'brain', id), { recursive: true });
  writeFileSync(join(store, 'conversations', id + '.db'), 'conversation bytes');
  writeFileSync(join(store, 'conversations', 'other-conversation.db'), 'belongs to someone else');
  writeFileSync(join(store, 'brain', id, 'note.md'), 'brain bytes');
  return store;
}
const legacyPersistence = (id = 'native-conversation') => ({ version: 3, data: {
  conversationId: id, mcpBinding: '', mcpNamespace: 'd'.repeat(32),
} });

test('a retained v3 session moves its conversation into a private root and persists as v4', async t => {
  const f = fakeAgy(t);
  const store = sharedConversation(f);
  const { connection } = await connect(t, f);
  const { mcpBinding } = await import('../plugin/server/antigravity/internal/mcp.ts');
  const config = seatConfig(f);
  const persistence = { version: 3, data: { ...legacyPersistence().data, mcpBinding: mcpBinding(config, 'd'.repeat(32)) } };
  const opened = await exchange(connection, { type: 'session.open', requestId: 'legacy', sessionId: 'legacy', config, persistence }, e => e.type === 'session.opened');
  assert.equal(opened.persistence.version, 4);
  assert.equal(opened.persistence.data.conversationId, 'native-conversation');
  assert.equal(opened.persistence.data.mcpNamespace, 'd'.repeat(32), 'the native MCP declarations keep their namespace');
  const [driver] = f.roots().filter(r => r.kind === 'driver');
  assert.notEqual(driver.root, f.sharedHome, 'the seat no longer runs in the shared store');
  assert.equal(readFileSync(join(driver.root, 'antigravity-cli', 'conversations', 'native-conversation.db'), 'utf8'), 'conversation bytes');
  assert.equal(readFileSync(join(driver.root, 'antigravity-cli', 'brain', 'native-conversation', 'note.md'), 'utf8'), 'brain bytes');
  assert.equal(existsSync(join(driver.root, 'antigravity-cli', 'conversations', 'other-conversation.db')), false, 'only this conversation moves');
  assert.equal(existsSync(join(store, 'conversations', 'native-conversation.db')), true, 'the shared copy is left in place');
});

test('a retained session whose conversation cannot be moved fails closed and never touches the shared store', async t => {
  const f = fakeAgy(t);
  const { connection } = await connect(t, f);
  const events = []; connection.onEvent(event => events.push(event));
  const { mcpBinding } = await import('../plugin/server/antigravity/internal/mcp.ts');
  const config = seatConfig(f);
  const persistence = { version: 3, data: { ...legacyPersistence().data, mcpBinding: mcpBinding(config, 'd'.repeat(32)) } };
  const open = id => exchange(connection, { type: 'session.open', requestId: id, sessionId: id, config, persistence }, e => e.type === 'session.opened');
  // Not in the shared store: ENOENT while reading it.
  await assert.rejects(open('missing-store'), /STATE_ROOT_MIGRATION_FAILED/);
  // In the store but the copy fails: the seat root cannot hold the files.
  sharedConversation(f);
  const store = join(f.sharedHome, 'antigravity-cli', 'conversations');
  writeFileSync(join(store, 'native-conversation.db.wal'), 'x');
  chmodSync(store, 0o000);
  try { await assert.rejects(open('unreadable-store'), /STATE_ROOT_MIGRATION_FAILED/); }
  finally { chmodSync(store, 0o755); }
  assert.equal(f.roots().filter(r => r.kind === 'driver').length, 0, 'agy never started, so it never saw the shared store');
  assert.equal(events.some(e => e.type === 'session.opened' || e.type === 'session.persistence'), false, 'no persistence is written for a failed move');
  assert.deepEqual(readdirSync(f.state.base), [], 'a failed move leaves no half-built root');
  // The same persistence opens once the cause is fixed.
  const opened = await open('retry');
  assert.equal(opened.persistence.version, 4);
  const argvs = readFileSync(f.capture + '.argv', 'utf8').trim().split('\n').map(JSON.parse);
  assert.equal(argvs.length, 1);
  assert.ok(argvs.every(argv => !argv.some(arg => arg.includes(f.sharedHome))), 'no agy argv ever names the shared store');
  assert.ok(f.roots().every(r => r.root !== f.sharedHome && !r.root.startsWith(f.sharedHome)));
});

test('a migrated conversation is announced and the shared copy is called out', async t => {
  const f = fakeAgy(t);
  sharedConversation(f);
  const { connection } = await connect(t, f);
  const events = []; connection.onEvent(event => events.push(event));
  const { mcpBinding } = await import('../plugin/server/antigravity/internal/mcp.ts');
  const config = seatConfig(f);
  const persistence = { version: 3, data: { ...legacyPersistence().data, mcpBinding: mcpBinding(config, 'd'.repeat(32)) } };
  await exchange(connection, { type: 'session.open', requestId: 'legacy', sessionId: 'legacy', config, persistence }, e => e.type === 'session.ready');
  const notice = events.find(e => e.type === 'session.notice');
  assert.equal(notice.notice.severity, 'info');
  assert.match(notice.notice.description, /agy conversations clean/);
});

test('closing a session keeps its state root so the conversation can resume', async t => {
  const f = fakeAgy(t);
  const { connection } = await connect(t, f);
  const opened = await exchange(connection, { type: 'session.open', requestId: 'one', sessionId: 'one', config: seatConfig(f) }, e => e.type === 'session.opened');
  await exchange(connection, { type: 'session.close', requestId: 'close', sessionId: 'one' }, e => e.type === 'session.closed');
  assert.deepEqual(readdirSync(f.state.base), [opened.persistence.data.stateRootId]);
});

test('the sweep removes idle roots and crashed probe roots but keeps recent and live ones', async t => {
  const f = fakeAgy(t);
  const { sweepStateRoots } = await import('../plugin/server/antigravity/internal/state-root.ts');
  // Roots an earlier plugin process left behind: present on disk, held by no session here.
  const leftover = id => { const path = join(f.state.base, id); mkdirSync(path, { recursive: true }); return path; };
  const day = 24 * 3600 * 1000, now = Date.now();
  const age = (path, days) => utimesSync(path, new Date(now - days * day), new Date(now - days * day));
  const idle = leftover('1111111111111111'); age(idle, 31);
  const recent = leftover('2222222222222222'); age(recent, 2);
  const midway = leftover('4444444444444444'); age(midway, 20);
  const { connection } = await connect(t, f);
  const live = await exchange(connection, { type: 'session.open', requestId: 'live', sessionId: 'live', config: seatConfig(f) }, e => e.type === 'session.opened');
  const liveRoot = join(f.state.base, live.persistence.data.stateRootId); age(liveRoot, 40);
  const probe = leftover('probe-crashed'); age(probe, 1);
  const freshProbe = leftover('probe-running');
  await sweepStateRoots(f.state, { now });
  assert.equal(existsSync(idle), false, 'idle for 31 days and held by no session');
  assert.equal(existsSync(recent), true);
  assert.equal(existsSync(midway), true, 'a root idle for 20 days is inside the 30-day window');
  assert.equal(existsSync(liveRoot), true, 'an open session keeps its root however old');
  assert.equal(existsSync(probe), false);
  assert.equal(existsSync(freshProbe), true, 'a probe that may still be running is left alone');
  await exchange(connection, { type: 'session.close', requestId: 'close', sessionId: 'live' }, e => e.type === 'session.closed');
  await sweepStateRoots(f.state, { now });
  assert.equal(existsSync(liveRoot), true, 'closing counts as activity, so the root outlives the sweep that follows');
});

test('a first open that fails leaves no state root behind', async t => {
  const f = fakeAgy(t); f.launch.env.TEST_FAIL_OPEN = 'yes';
  const { connection } = await connect(t, f);
  await assert.rejects(exchange(connection, { type: 'session.open', requestId: 'fail', sessionId: 'fail', config: seatConfig(f) }, e => e.type === 'session.opened'), /fake startup failed/);
  assert.deepEqual(readdirSync(f.state.base), []);
});

test('connecting sweeps roots that earlier plugin processes left idle', async t => {
  const f = fakeAgy(t);
  const idle = join(f.state.base, '3333333333333333'); mkdirSync(idle, { recursive: true });
  const old = new Date(Date.now() - 31 * 24 * 3600 * 1000); utimesSync(idle, old, old);
  await connect(t, f);
  for (let i = 0; i < 50 && existsSync(idle); i++) await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(existsSync(idle), false);
});

test('a second session with the same v4 persistence is refused and leaves the first untouched', async t => {
  const f = fakeAgy(t);
  const { connection } = await connect(t, f);
  const first = await exchange(connection, { type: 'session.open', requestId: 'one', sessionId: 'one', config: seatConfig(f) }, e => e.type === 'session.opened');
  const open = id => exchange(connection, { type: 'session.open', requestId: id, sessionId: id, config: seatConfig(f), persistence: first.persistence }, e => e.type === 'session.opened');
  await assert.rejects(open('two'), /STATE_ROOT_IN_USE/);
  const root = join(f.state.base, first.persistence.data.stateRootId);
  assert.equal(existsSync(root), true, 'refusing the second open never removes the first session root');
  await exchange(connection, { type: 'session.prompt', sessionId: 'one', prompt: {
    clientMessageId: 'still-mine', delivery: 'turn', input: { type: 'message', content: [{ type: 'text', text: 'still here' }] },
  } }, e => e.type === 'session.turn' && e.state === 'completed');
  const { sweepStateRoots } = await import('../plugin/server/antigravity/internal/state-root.ts');
  await sweepStateRoots(f.state, { now: Date.now() + 60 * 24 * 3600 * 1000 });
  assert.equal(existsSync(root), true, 'the refused open did not release the first session hold');
  await exchange(connection, { type: 'session.close', requestId: 'close', sessionId: 'one' }, e => e.type === 'session.closed');
  await open('three');
});

test('opening a seat root restarts the driver without refusing its own hold', async t => {
  const f = fakeAgy(t);
  const { connection } = await connect(t, f);
  await exchange(connection, { type: 'session.open', requestId: 'one', sessionId: 'one', config: seatConfig(f) }, e => e.type === 'session.opened');
  const prompt = id => exchange(connection, { type: 'session.prompt', sessionId: 'one', prompt: {
    clientMessageId: id, delivery: 'turn', input: { type: 'message', content: [{ type: 'text', text: id }] },
  } }, e => e.type === 'session.turn' && e.state === 'completed');
  await prompt('before');
  await exchange(connection, { type: 'session.configure', sessionId: 'one', requestId: 'cfg', changes: { mode: 'full-access' } }, e => e.type === 'session.config');
  await connection.send({ type: 'session.interrupt', requestId: 'int', sessionId: 'one' });
  await prompt('after');
});

const ageTree = (path, days) => {
  const when = new Date(Date.now() - days * 24 * 3600 * 1000);
  for (const name of existsSync(path) && lstatSync(path).isDirectory() ? readdirSync(path) : []) ageTree(join(path, name), days);
  utimesSync(path, when, when);
};

test('the sweep measures idleness from the newest file under antigravity-cli, not from the root directory', async t => {
  const f = fakeAgy(t);
  const { sweepStateRoots } = await import('../plugin/server/antigravity/internal/state-root.ts');
  const build = (id, file) => {
    const root = join(f.state.base, id);
    mkdirSync(join(root, 'antigravity-cli', 'conversations'), { recursive: true });
    mkdirSync(join(root, 'antigravity-cli', 'brain', 'c1'), { recursive: true });
    writeFileSync(join(root, 'antigravity-cli', 'conversations', 'c1.db'), 'db');
    writeFileSync(join(root, 'antigravity-cli', 'brain', 'c1', 'note.md'), 'note');
    ageTree(root, 90);
    if (file) utimesSync(join(root, ...file), new Date(), new Date());
    return root;
  };
  const recentDb = build('aaaaaaaaaaaaaaaa', ['antigravity-cli', 'conversations', 'c1.db']);
  const recentBrain = build('bbbbbbbbbbbbbbbb', ['antigravity-cli', 'brain', 'c1', 'note.md']);
  const abandoned = build('cccccccccccccccc', null);
  await sweepStateRoots(f.state);
  assert.equal(existsSync(recentDb), true, 'a recent conversation write keeps the root although the root directory is 90 days old');
  assert.equal(existsSync(recentBrain), true, 'a recent write deep under brain keeps the root');
  assert.equal(existsSync(abandoned), false);
});

test('the sweep keeps a root that a session opens while the sweep is measuring it', async t => {
  const f = fakeAgy(t);
  const { openSeatStateRoot, releaseSeatStateRoot, sweepStateRoots } = await import('../plugin/server/antigravity/internal/state-root.ts');
  const id = 'dddddddddddddddd', root = join(f.state.base, id);
  t.after(() => releaseSeatStateRoot(f.state, id));
  mkdirSync(join(root, 'antigravity-cli', 'conversations'), { recursive: true });
  writeFileSync(join(root, 'antigravity-cli', 'conversations', 'resumable.db'), 'db');
  ageTree(root, 90);
  let opening;
  const result = await sweepStateRoots(f.state, {
    onMeasured(measuredRoot) {
      if (measuredRoot === root) opening = openSeatStateRoot(f.state, id);
    },
  });
  assert.ok(opening, 'sweep measured the idle root before checking its hold again');
  await opening;
  assert.deepEqual(result.removed, []);
  assert.equal(existsSync(join(root, 'antigravity-cli', 'conversations', 'resumable.db')), true, 'the conversation survives the open');
});

test('a root is held from the moment its open starts', async t => {
  const f = fakeAgy(t);
  const { openSeatStateRoot, releaseSeatStateRoot } = await import('../plugin/server/antigravity/internal/state-root.ts');
  const id = 'eeeeeeeeeeeeeeee';
  t.after(() => releaseSeatStateRoot(f.state, id));
  const first = openSeatStateRoot(f.state, id);
  const second = openSeatStateRoot(f.state, id); // before the first has awaited anything
  await assert.rejects(second, /already in use/);
  await first;
  await releaseSeatStateRoot(f.state, id);
  rmSync(join(f.state.base, id), { recursive: true });
  symlinkSync(f.cwd, join(f.state.base, id));
  await assert.rejects(openSeatStateRoot(f.state, id), /not a real directory/);
  rmSync(join(f.state.base, id));
  await openSeatStateRoot(f.state, id); // a failed open leaves no stale hold
});

test('one root that cannot be removed does not stop the sweep', async t => {
  const f = fakeAgy(t);
  const { sweepStateRoots } = await import('../plugin/server/antigravity/internal/state-root.ts');
  const stuck = join(f.state.base, '0000000000000000');
  mkdirSync(join(stuck, 'antigravity-cli'), { recursive: true });
  writeFileSync(join(stuck, 'antigravity-cli', 'locked.db'), 'db');
  const others = ['1111111111111111', '2222222222222222'].map(id => { const path = join(f.state.base, id); mkdirSync(path, { recursive: true }); return path; });
  for (const path of [stuck, ...others]) ageTree(path, 90);
  chmodSync(join(stuck, 'antigravity-cli'), 0o555);
  try {
    ageTree(stuck, 90);
    const result = await sweepStateRoots(f.state);
    assert.equal(existsSync(stuck), true);
    assert.equal(result.failed.length, 1, 'the failure is reported');
    for (const path of others) assert.equal(existsSync(path), false, 'later roots are still swept');
  } finally { chmodSync(join(stuck, 'antigravity-cli'), 0o755); }
});

test('a probe that cannot build its root reports unavailable instead of rejecting', async t => {
  const f = fakeAgy(t);
  const blocked = { ...f.state, base: join(f.cwd, 'agy.mjs', 'under-a-file') };
  const registration = createAntigravityProvider('slp-antigravity-peer', undefined, blocked);
  const status = await registration.status({ launch: f.launch });
  assert.equal(status.available, false);
  assert.match(status.diagnostic, /state root/i);
});

test('a probe whose shared inputs cannot be read reports unavailable instead of rejecting', async t => {
  const f = fakeAgy(t);
  const registration = createAntigravityProvider('slp-antigravity-peer', undefined, f.state);
  const config = join(f.sharedHome, 'config');
  chmodSync(config, 0o000);
  try {
    const status = await registration.status({ launch: f.launch });
    assert.equal(status.available, false);
    assert.match(status.diagnostic, /state root/i);
  } finally { chmodSync(config, 0o755); }
  assert.deepEqual(readdirSync(f.state.base), [], 'the half-built probe root is removed');
});

test('a probe that times out rejects only once its child has exited, then its root is removed', async t => {
  const f = fakeAgy(t); f.launch.env.TEST_HANG_PROBE = 'yes';
  const { probe } = await import('../plugin/server/antigravity/internal/process.ts');
  const { withProbeRoot } = await import('../plugin/server/antigravity/internal/state-root.ts');
  let seen, pid, gone;
  await assert.rejects(withProbeRoot(f.state, async root => {
    seen = root;
    try { return await probe({ launch: f.launch, args: ['--version'], stateRoot: root, timeoutMs: 400 }); }
    finally {
      // Checked at the moment of rejection, before the root is touched.
      pid = Number(readFileSync(f.capture + '.pid', 'utf8'));
      try { process.kill(pid, 0); gone = false; } catch (error) { gone = error.code === 'ESRCH'; }
    }
  }), { code: 'PROBE_TIMEOUT' });
  assert.equal(gone, true, 'the child has exited when the probe rejects');
  assert.equal(existsSync(seen), false, 'the throwaway root is removed');
  assert.deepEqual(readdirSync(f.state.base), []);
});

test('a probe root that cannot be removed does not replace the probe error', async t => {
  const f = fakeAgy(t);
  const { withProbeRoot } = await import('../plugin/server/antigravity/internal/state-root.ts');
  let inner;
  try {
    await assert.rejects(withProbeRoot(f.state, async root => {
      inner = join(root, 'locked'); mkdirSync(inner); writeFileSync(join(inner, 'file'), 'x'); chmodSync(inner, 0o555);
      throw new Error('probe boom');
    }), /probe boom/);
  } finally { chmodSync(inner, 0o755); }
});

test('a seat root links only the shared inputs agy is known not to write', async t => {
  const f = fakeAgy(t);
  const config = join(f.sharedHome, 'config');
  for (const name of ['hooks.json.agent-memory-backup-20261120T100300Z', 'mcp_config.json.bak', '.pengi-active', 'future-agy-file.json']) writeFileSync(join(config, name), 'x');
  mkdirSync(join(config, 'plugins')); mkdirSync(join(config, 'node_modules'));
  writeFileSync(join(config, 'import_manifest.json'), '{}');
  const { connection } = await connect(t, f);
  await exchange(connection, { type: 'session.open', requestId: 'a', sessionId: 'a', config: seatConfig(f) }, e => e.type === 'session.opened');
  const [driver] = f.roots().filter(r => r.kind === 'driver');
  assert.deepEqual([...driver.entries].sort(), ['config.json', 'hooks.json', 'import_manifest.json', 'mcp_config.json', 'node_modules', 'plugins'].sort(),
    'only an explicit allowlist is linked; backups, flags written by other tools and unknown entries are left out');
  assert.equal(lstatSync(join(driver.root, 'config', 'config.json')).isSymbolicLink(), false);
});

test('closing a session that never persists removes its root, but a resumed one keeps it', async t => {
  const f = fakeAgy(t);
  const { connection } = await connect(t, f);
  const config = { ...seatConfig(f), persist: false };
  await exchange(connection, { type: 'session.open', requestId: 'tmp', sessionId: 'tmp', config }, e => e.type === 'session.opened');
  assert.equal(readdirSync(f.state.base).length, 1);
  await exchange(connection, { type: 'session.close', requestId: 'close-tmp', sessionId: 'tmp' }, e => e.type === 'session.closed');
  assert.deepEqual(readdirSync(f.state.base), [], 'nothing can resume a conversation that was never persisted');
  const kept = await exchange(connection, { type: 'session.open', requestId: 'kept', sessionId: 'kept', config: seatConfig(f) }, e => e.type === 'session.opened');
  await exchange(connection, { type: 'session.close', requestId: 'close-kept', sessionId: 'kept' }, e => e.type === 'session.closed');
  await exchange(connection, { type: 'session.open', requestId: 'again', sessionId: 'again', config, persistence: kept.persistence }, e => e.type === 'session.opened');
  await exchange(connection, { type: 'session.close', requestId: 'close-again', sessionId: 'again' }, e => e.type === 'session.closed');
  assert.deepEqual(readdirSync(f.state.base), [kept.persistence.data.stateRootId], 'a retained conversation resumed without persistence is not deleted');
});

test('activation probes agy in a throwaway root and leaves other families\' argv alone', async t => {
  const f = fakeAgy(t);
  const bin = join(f.cwd, 'bin'); mkdirSync(bin);
  for (const name of ['agy', 'codex']) writeFileSync(join(bin, name), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  const calls = [];
  const run = async (file, args) => {
    const flag = args.find(arg => arg.startsWith('--gemini_dir='));
    calls.push({ name: file.split('/').pop(), args: [...args], rootExisted: flag ? existsSync(flag.slice('--gemini_dir='.length)) : null });
    return { code: 0, stderr: '', stdout: args[0] === '-e' ? JSON.stringify({ node: process.versions.node, electron: null, execPath: process.execPath }) : '1.5.20\n' };
  };
  const resolver = createExecutableResolver({ env: { PATH: bin }, run, stateRoot: f.state });
  const { binaries } = await resolver.resolve({ daemonHome: join(f.cwd, 'home'), stableRoot: join(f.cwd, 'stable'), nodePath: process.execPath });
  assert.equal(binaries.antigravity.available, true);
  const agy = calls.filter(c => c.name === 'agy');
  assert.equal(agy.length, 1);
  assert.match(agy[0].args[0], /^--gemini_dir=\//);
  assert.ok(agy[0].args[0].slice('--gemini_dir='.length).startsWith(f.state.base + '/probe-'));
  assert.deepEqual(agy[0].args.slice(1), ['--version']);
  assert.equal(agy[0].rootExisted, true);
  assert.deepEqual(readdirSync(f.state.base), [], 'the activation probe root is removed');
  assert.deepEqual(calls.find(c => c.name === 'codex').args, ['--version'], 'other families are probed as before');
});

test('a close whose temporary cleanup fails still releases the seat root for the next open', async t => {
  const f = fakeAgy(t);
  const { connection } = await connect(t, f);
  const config = { ...seatConfig(f), mcpServers: { paseo: { type: 'http', url: 'http://127.0.0.1/x', headers: {} } } };
  const first = await exchange(connection, { type: 'session.open', requestId: 'one', sessionId: 'one', config }, e => e.type === 'session.opened');
  const { McpFiles } = await import('../plugin/server/antigravity/internal/mcp.ts');
  const close = McpFiles.prototype.close;
  t.after(() => { McpFiles.prototype.close = close; });
  McpFiles.prototype.close = async function () { await close.call(this); throw Object.assign(new Error('rm EBUSY'), { code: 'EBUSY' }); };
  await exchange(connection, { type: 'session.close', requestId: 'close', sessionId: 'one' }, () => false).catch(() => undefined);
  McpFiles.prototype.close = close;
  await exchange(connection, { type: 'session.open', requestId: 'two', sessionId: 'two', config, persistence: first.persistence }, e => e.type === 'session.opened');
});

test('default executable probe uses a temporary root, respects env.HOME, and never mutates daemon home', async t => {
  const f = fakeAgy(t);
  const bin = join(f.cwd, 'bin'); mkdirSync(bin);
  writeFileSync(join(bin, 'agy'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  const fakeHome = join(f.cwd, 'user-home');
  mkdirSync(join(fakeHome, '.gemini', 'config'), { recursive: true });
  writeFileSync(join(fakeHome, '.gemini', 'config', 'mcp_config.json'), '{"from":"env-home"}');
  const daemonHome = join(f.cwd, 'daemon-home');
  const stableRoot = join(daemonHome, 'slp-runtime');
  let seenRoot = null, linkedMcp = null;
  const run = async (_file, args) => {
    if (args[0] === '-e') return { code: 0, stderr: '', stdout: JSON.stringify({ node: process.versions.node, electron: null, execPath: process.execPath }) };
    const flag = args.find(arg => arg.startsWith('--gemini_dir='));
    seenRoot = flag.slice('--gemini_dir='.length);
    linkedMcp = readlinkSync(join(seenRoot, 'config', 'mcp_config.json'));
    return { code: 0, stderr: '', stdout: '1.5.20\n' };
  };
  const resolver = createExecutableResolver({ env: { PATH: bin, HOME: fakeHome }, run });
  const { binaries } = await resolver.resolve({ daemonHome, stableRoot, nodePath: process.execPath });
  assert.equal(binaries.antigravity.available, true);
  assert.ok(seenRoot && seenRoot.startsWith(tmpdir()), 'default probe root is allocated under os.tmpdir()');
  assert.equal(linkedMcp, join(fakeHome, '.gemini', 'config', 'mcp_config.json'), 'default probe links from deps.env.HOME');
  assert.equal(existsSync(seenRoot), false, 'temporary probe root is removed');
  assert.equal(existsSync(join(stableRoot, 'state', 'antigravity')), false, 'default probe never mutates slp-runtime/state');
});

test('executable resolver rejects agy older than 1.5.20 on PATH and when explicitly pinned', async t => {
  const f = fakeAgy(t);
  const bin = join(f.cwd, 'bin'); mkdirSync(bin);
  const agyPath = join(bin, 'agy');
  writeFileSync(agyPath, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  const makeRun = version => async (_file, args) => ({
    code: 0, stderr: '',
    stdout: args[0] === '-e' ? JSON.stringify({ node: process.versions.node, electron: null, execPath: process.execPath }) : `${version}\n`,
  });
  const req = { daemonHome: join(f.cwd, 'home'), stableRoot: join(f.cwd, 'stable'), nodePath: process.execPath };
  const oldResolver = createExecutableResolver({ env: { PATH: bin }, run: makeRun('1.5.19'), stateRoot: f.state });
  assert.deepEqual((await oldResolver.resolve(req)).binaries.antigravity, { available: false, path: null, version: null });
  await assert.rejects(
    oldResolver.resolve({ ...req, binaries: { antigravity: agyPath } }),
    error => error.code === 'EXECUTABLE_UNAVAILABLE' && />=1\.5\.20/.test(error.message),
  );
  const okResolver = createExecutableResolver({ env: { PATH: bin }, run: makeRun('antigravity 2.0.24'), stateRoot: f.state });
  assert.equal((await okResolver.resolve(req)).binaries.antigravity.available, true);
  for (const prerelease of ['1.5.20-alpha.1', '1.5.20-rc.1', '1.5.20-rc.1+build.1']) {
    const preResolver = createExecutableResolver({ env: { PATH: bin }, run: makeRun(prerelease), stateRoot: f.state });
    assert.deepEqual((await preResolver.resolve(req)).binaries.antigravity, { available: false, path: null, version: null });
  }
  for (const accepted of ['1.5.20+build.1', '2.0.0-rc.1+build.1', 'agy 1.5.20', 'v1.5.20']) {
    const goodResolver = createExecutableResolver({ env: { PATH: bin }, run: makeRun(accepted), stateRoot: f.state });
    assert.equal((await goodResolver.resolve(req)).binaries.antigravity.available, true);
  }
});

test('catalog admission shares the same SemVer and prefix rules as activation', async t => {
  for (const accepted of ['antigravity 2.0.24', '2.0.0-rc.1+build.1', '1.5.20+build.1']) {
    const f = fakeAgy(t, accepted);
    const { registration } = await connect(t, f);
    assert.equal((await registration.status({ launch: f.launch })).available, true, `${accepted} passes catalog admission`);
  }
  const fPre = fakeAgy(t, '1.5.20-rc.1');
  const { registration } = await connect(t, fPre);
  const status = await registration.status({ launch: fPre.launch });
  assert.equal(status.available, false);
  assert.match(status.diagnostic, /1\.5\.20/);
});

test('state-root open, probe and sweep refuse symlinked slp-runtime/state ancestors', async t => {
  const f = fakeAgy(t);
  const { discardSeatStateRoot, openSeatStateRoot, sweepStateRoots, withProbeRoot } = await import('../plugin/server/antigravity/internal/state-root.ts');
  const outside = join(f.cwd, 'outside');
  const victim = join(outside, '1111111111111111');
  mkdirSync(victim, { recursive: true });
  ageTree(victim, 90);
  const anchor = join(f.cwd, 'daemon-home');
  mkdirSync(join(anchor, 'slp-runtime', 'state'), { recursive: true });
  symlinkSync(outside, join(anchor, 'slp-runtime', 'state', 'antigravity'));
  const state = { base: join(anchor, 'slp-runtime', 'state', 'antigravity'), sharedHome: f.sharedHome, anchor };
  await assert.rejects(openSeatStateRoot(state, 'a1b2c3d4e5f60718'), { code: 'INVALID_STATE_ROOT' });
  await assert.rejects(withProbeRoot(state, async () => 'ok'), { code: 'INVALID_STATE_ROOT' });
  await assert.rejects(sweepStateRoots(state), { code: 'INVALID_STATE_ROOT' });
  await discardSeatStateRoot(state, '1111111111111111');
  assert.equal(existsSync(victim), true, 'sweep and discard never delete entries through a symlinked state base');
  assert.equal(existsSync(join(outside, 'a1b2c3d4e5f60718')), false, 'open never populates through a symlinked state base');
});

test('canonicalized seat root holds prevent split-brain opens and sweeps across symlinked anchors', async t => {
  const f = fakeAgy(t);
  const { openSeatStateRoot, releaseSeatStateRoot, sweepStateRoots } = await import('../plugin/server/antigravity/internal/state-root.ts');
  const realAnchor = join(f.cwd, 'real-home');
  const linkAnchor = join(f.cwd, 'link-home');
  mkdirSync(realAnchor, { recursive: true });
  symlinkSync(realAnchor, linkAnchor);
  const stateLink = { base: join(linkAnchor, 'slp-runtime', 'state', 'antigravity'), sharedHome: f.sharedHome, anchor: linkAnchor };
  const stateReal = { base: join(realAnchor, 'slp-runtime', 'state', 'antigravity'), sharedHome: f.sharedHome, anchor: realAnchor };
  const id = 'abababababababab';
  t.after(() => releaseSeatStateRoot(stateLink, id));
  const opened = await openSeatStateRoot(stateLink, id);
  await assert.rejects(openSeatStateRoot(stateReal, id), { code: 'STATE_ROOT_IN_USE' });
  ageTree(opened, 90);
  const swept = await sweepStateRoots(stateReal);
  assert.deepEqual(swept.removed, [], 'canonical sweep respects hold acquired through symlinked anchor');
  assert.equal(existsSync(opened), true);
  await releaseSeatStateRoot(stateLink, id);
  // Reverse direction: held via canonical config, second open via symlinked config must fail without dropping canonical hold.
  await openSeatStateRoot(stateReal, id);
  t.after(() => releaseSeatStateRoot(stateReal, id));
  await assert.rejects(openSeatStateRoot(stateLink, id), { code: 'STATE_ROOT_IN_USE' });
  await assert.rejects(openSeatStateRoot(stateReal, id), { code: 'STATE_ROOT_IN_USE' });
  await releaseSeatStateRoot(stateReal, id);
});
