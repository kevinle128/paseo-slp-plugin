// The bound runtime follows the plugin: after a plugin update, the first
// connected API rebinds an existing ACTIVE binding to the packaged candidate.
// Real manager and journal; the seam doubles come from helpers/plugin-doubles.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { appendFileSync, cpSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { createRuntimeFollow } from '../plugin/server/runtime-follow.ts';
import { createManager } from '../plugin/server/manager.ts';
import { createJournal } from '../plugin/server/journal.ts';
import { createStateStore } from '../plugin/server/state-store.ts';
import { readInjectionBinding } from '../plugin/server/injection-binding.ts';
import {
  activateInput, deactivateInput, makeBinaries, makeDaemon, makeDeps, makeHome, makeMaterializer, makePayload,
  opCodes, readConfigJson, readReceipt, receiptPath, reconcileInput, targetOf, waitTerminal,
} from './helpers/plugin-doubles.mjs';

const payloadA = makePayload({ 'roles/peer.md': '# peer A\n' });
const payloadB = makePayload({ 'roles/peer.md': '# peer B\n' });
const userId = n => `aaaaaaaa-0000-4000-8000-${String(n).padStart(12, '0')}`;
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

// One plugin process: published candidates stay on disk, so verification
// accepts the older one as the real materializer does.
function makePlugin(payload, execOpts) {
  const other = payload === payloadA ? payloadB : payloadA;
  const own = makeMaterializer(payload);
  const materializer = {
    ...own,
    materialize: (...args) => own.materialize(...args),
    verifyPublished: (path, candidate, digest) => candidate === other.candidate.sha256
      ? makeMaterializer(other).verifyPublished(path, candidate, digest)
      : own.verifyPublished(path, candidate, digest),
  };
  const deps = makeDeps({ payload, materializer, execOpts });
  return { manager: createManager(deps), candidate: payload.candidate.sha256 };
}

function serveHome(t, home) {
  const previous = process.env.PASEO_HOME;
  process.env.PASEO_HOME = home;
  t.after(() => {
    if (previous === undefined) delete process.env.PASEO_HOME;
    else process.env.PASEO_HOME = previous;
  });
}

/** A host bound to `from`, then the plugin process that carries `to`. */
async function bound(t, { from = payloadA, to = payloadB, routing } = {}) {
  const home = makeHome(t);
  serveHome(t, home);
  const execOpts = { binaries: makeBinaries(t) };
  if (routing) await createStateStore().setRoleRouting({ schemaVersion: 1, target: targetOf(home), routing });
  const daemon = await makeDaemon(t, home);
  const old = makePlugin(from, execOpts);
  await old.manager.activate(activateInput(home, from, userId(1)), daemon);
  await waitTerminal(old.manager, home, userId(1), daemon);
  assert.equal(readReceipt(home).state, 'ACTIVE');
  const next = makePlugin(to, execOpts);
  return { home, daemon, execOpts, from, to, ...next };
}

function follower(host, overrides = {}) {
  const sent = [];
  const follow = createRuntimeFollow({
    journal: createJournal(),
    manager: host.manager,
    candidateSha256: host.candidate,
    notify: async input => { sent.push(input); },
    ...overrides,
  });
  return { note: paseo => follow.note(paseo ?? host.daemon), sent };
}

const operations = home => readReceipt(home).operations;
const boundCandidate = home => readReceipt(home).binding.candidateSha256;

/** Let one look and any operation it started end. */
async function idle(home) {
  const deadline = Date.now() + 8000;
  await sleep(150);
  while (operations(home).some(op => op.outcome === 'pending')) {
    if (Date.now() > deadline) throw new Error('operation never settled');
    await sleep(15);
  }
  await sleep(30);
}

async function until(condition) {
  const deadline = Date.now() + 8000;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error('condition never became true');
    await sleep(10);
  }
}

test('one connected call moves an older binding to the packaged candidate', async t => {
  const host = await bound(t);
  const follow = follower(host);
  follow.note();
  await idle(host.home);
  assert.equal(readReceipt(host.home).state, 'ACTIVE');
  assert.equal(boundCandidate(host.home), payloadB.candidate.sha256);
  assert.equal(operations(host.home).length, 2);
  assert.equal(operations(host.home)[1].outcome, 'succeeded');
  assert.deepEqual(follow.sent, []);
});

test('the update keeps role routing, the Peer pool, profile preferences and foreign configuration', async t => {
  const routing = { schemaVersion: 1, supervisor: { family: 'claude' }, lead: { family: 'codex' } };
  const host = await bound(t, { routing });
  const seat = {
    id: 'my-seat', provider: 'codex', roles: ['peer'], model: 'chosen-by-the-user', enabled: true,
    availability: 'ready', suitableFor: ['bounded coding tasks'], avoidFor: [], notes: 'kept by the user',
  };
  await createStateStore().setPeerPool({
    schemaVersion: 1,
    target: targetOf(host.home),
    pool: { version: 1, policy: 'Cheapest seat that fits.', quotaFallback: { enabled: true, optionId: 'my-seat' }, options: [seat] },
    expectedSha256: null,
  });
  const poolPath = join(host.home, 'slp-runtime', 'state', 'peer-pool.json');
  const poolBefore = readFileSync(poolPath);
  const config = readConfigJson(host.home);
  const profile = config.daemon.agentProfiles.find(entry => entry.provider === 'slp-claude-supervisor');
  profile.model = 'chosen-by-the-user';
  profile.modeId = 'chosen-mode';
  config.daemon.appendSystemPrompt = 'foreign value';
  config.agents.providers['my-provider'] = { extends: 'claude', label: 'Mine' };
  writeFileSync(join(host.home, 'config.json'), `${JSON.stringify(config, null, 2)}\n`);
  host.daemon = await makeDaemon(t, host.home);
  const routingBefore = readFileSync(join(host.home, 'slp-runtime', 'state', 'role-routing.json'), 'utf8');
  follower(host).note();
  await idle(host.home);
  assert.equal(boundCandidate(host.home), payloadB.candidate.sha256);
  const after = readConfigJson(host.home);
  assert.deepEqual(after.daemon.agentProfiles.find(entry => entry.id === profile.id), profile);
  assert.equal(after.daemon.appendSystemPrompt, 'foreign value');
  assert.deepEqual(after.agents.providers['my-provider'], config.agents.providers['my-provider']);
  assert.equal(readFileSync(join(host.home, 'slp-runtime', 'state', 'role-routing.json'), 'utf8'), routingBefore);
  assert.deepEqual(readFileSync(poolPath), poolBefore);
});

test('a host without a receipt is left alone', async t => {
  const home = makeHome(t);
  serveHome(t, home);
  const daemon = await makeDaemon(t, home);
  const plugin = makePlugin(payloadB, { binaries: makeBinaries(t) });
  const follow = follower({ ...plugin, daemon });
  follow.note();
  await sleep(150);
  assert.throws(() => readReceipt(home), /ENOENT/);
  assert.equal(daemon.patchCalls.length, 0);
  assert.deepEqual(follow.sent, []);
});

test('a deactivated host is left alone', async t => {
  const host = await bound(t);
  const old = makePlugin(payloadA, host.execOpts);
  const status = await old.manager.status({ schemaVersion: 1, target: targetOf(host.home) }, host.daemon);
  await old.manager.deactivate(deactivateInput(host.home, userId(2), status.binding.bindingSha256), host.daemon);
  await waitTerminal(old.manager, host.home, userId(2), host.daemon);
  const patches = host.daemon.patchCalls.length;
  follower(host).note();
  await sleep(150);
  assert.equal(operations(host.home).length, 2);
  assert.equal(host.daemon.patchCalls.length, patches);
});

test('a binding that already is the packaged candidate is not rebound', async t => {
  const host = await bound(t, { to: payloadA });
  const patches = host.daemon.patchCalls.length;
  follower(host).note();
  await sleep(150);
  assert.equal(operations(host.home).length, 1);
  assert.equal(host.daemon.patchCalls.length, patches);
});

test('a journal that needs recovery gets one notification and no mutation', async t => {
  const host = await bound(t);
  const receipt = readReceipt(host.home);
  receipt.state = 'RECOVERY_REQUIRED';
  writeFileSync(receiptPath(host.home), JSON.stringify(receipt), { mode: 0o600 });
  const follow = follower(host);
  for (let i = 0; i < 3; i += 1) { follow.note(); await sleep(100); }
  assert.equal(operations(host.home).length, 1);
  assert.equal(follow.sent.length, 1);
  assert.match(follow.sent[0].body, /^RECOVERY_REQUIRED/);
});

test('a deactivation in progress is not disturbed', async t => {
  const host = await bound(t);
  const status = await host.manager.status({ schemaVersion: 1, target: targetOf(host.home) }, host.daemon);
  const stuck = { ...host.daemon, config: { get: () => new Promise(() => {}), patch: host.daemon.config.patch } };
  await host.manager.deactivate(deactivateInput(host.home, userId(2), status.binding.bindingSha256), stuck);
  const follow = follower(host);
  follow.note();
  await sleep(150);
  assert.equal(readReceipt(host.home).state, 'DEACTIVATING');
  assert.equal(operations(host.home).length, 2);
  assert.deepEqual(follow.sent, []);
});

test('a pending operation of this process is not disturbed', async t => {
  const host = await bound(t);
  const stuck = { ...host.daemon, config: { get: () => new Promise(() => {}), patch: host.daemon.config.patch } };
  await host.manager.activate(activateInput(host.home, payloadB, userId(2)), stuck);
  const follow = follower(host);
  follow.note();
  await sleep(150);
  assert.equal(operations(host.home).length, 2);
  assert.deepEqual(follow.sent, []);
});

test('a receipt that names another daemon home is not touched', async t => {
  const host = await bound(t);
  const served = makeHome(t);
  cpSync(join(host.home, 'slp-runtime'), join(served, 'slp-runtime'), { recursive: true });
  process.env.PASEO_HOME = served;
  follower(host).note();
  await sleep(150);
  assert.equal(operations(served).length, 1);
  assert.equal(operations(host.home).length, 1);
});

test('many calls at the same time start one operation', async t => {
  const host = await bound(t);
  const follow = follower(host);
  for (let i = 0; i < 20; i += 1) follow.note();
  await idle(host.home);
  assert.equal(operations(host.home).length, 2);
});

test('a configuration the plugin cannot carry keeps the old binding, one operation and one notification', async t => {
  const host = await bound(t);
  const config = readConfigJson(host.home);
  config.agents.somethingUnknown = { enabled: true };
  writeFileSync(join(host.home, 'config.json'), `${JSON.stringify(config, null, 2)}\n`);
  const follow = follower(host);
  for (let i = 0; i < 4; i += 1) { follow.note(); await idle(host.home); }
  assert.equal(operations(host.home).length, 2);
  assert.equal(operations(host.home)[1].outcome, 'failed');
  assert.equal(boundCandidate(host.home), payloadA.candidate.sha256);
  assert.equal(readInjectionBinding({ journal: createJournal() }).candidateSha256, payloadA.candidate.sha256);
  assert.equal(follow.sent.length, 1);
  const [notification] = follow.sent;
  assert.equal(notification.title, 'SLP runtime was not updated');
  assert.ok(notification.body.startsWith(opCodes(host.home, operations(host.home)[1].operationId)[0]));
  assert.ok(notification.body.endsWith('Open SLP, Maintenance, Runtime setup.'));
  assert.deepEqual(notification.open, { type: 'screen', screenId: 'manager' });
});

/** Change config.json while the plan is prepared, for the first `times` reads. */
function drifting(host, times) {
  let reads = 0;
  return {
    ...host.daemon,
    config: {
      patch: host.daemon.config.patch,
      get: async () => {
        reads += 1;
        if (reads <= times) appendFileSync(join(host.home, 'config.json'), '\n');
        return host.daemon.config.get();
      },
    },
  };
}

test('one configuration change during planning is tried again', async t => {
  const host = await bound(t);
  const daemon = drifting(host, 1);
  const follow = follower(host);
  for (let i = 0; i < 3; i += 1) { follow.note(daemon); await idle(host.home); }
  assert.deepEqual(operations(host.home).slice(1).map(op => op.outcome), ['failed', 'succeeded']);
  assert.equal(boundCandidate(host.home), payloadB.candidate.sha256);
  assert.deepEqual(follow.sent, []);
});

test('a configuration that changes every time stops after three attempts with one notification', async t => {
  const host = await bound(t);
  const daemon = drifting(host, Infinity);
  const follow = follower(host);
  for (let i = 0; i < 6; i += 1) { follow.note(daemon); await idle(host.home); }
  assert.deepEqual(operations(host.home).slice(1).map(op => op.outcome), ['failed', 'failed', 'failed']);
  assert.equal(follow.sent.length, 1);
  assert.match(follow.sent[0].body, /^RAW_LIVE_DIVERGENCE/);
});

function watchRejections(t) {
  const seen = [];
  const listener = reason => seen.push(reason);
  process.on('unhandledRejection', listener);
  t.after(() => process.off('unhandledRejection', listener));
  return seen;
}

const later = async () => { await sleep(10); throw new Error('injected'); };

for (const [name, overrides] of [
  ['the journal read throws', () => ({ journal: { read: () => { throw new Error('injected'); } } })],
  ['activate rejects later', host => ({ manager: { status: host.manager.status, activate: later } })],
  ['status rejects later', () => ({ manager: { status: later, activate: later } })],
]) {
  test(`a call returns normally and leaves no unhandled rejection when ${name}`, async t => {
    const rejections = watchRejections(t);
    const host = await bound(t);
    const follow = follower(host, overrides(host));
    assert.equal(follow.note(), undefined);
    await sleep(150);
    assert.equal(follow.note(), undefined);
    await sleep(150);
    assert.equal(operations(host.home).length, 1);
    assert.deepEqual(rejections, []);
  });
}

for (const [name, notify] of [['rejects', later], ['is absent', undefined]]) {
  test(`a failed update is quiet when the notification API ${name}`, async t => {
    const rejections = watchRejections(t);
    const host = await bound(t);
    const config = readConfigJson(host.home);
    config.agents.somethingUnknown = { enabled: true };
    writeFileSync(join(host.home, 'config.json'), `${JSON.stringify(config, null, 2)}\n`);
    const follow = follower(host, { notify });
    for (let i = 0; i < 3; i += 1) { follow.note(); await idle(host.home); }
    assert.equal(operations(host.home).length, 2);
    assert.deepEqual(rejections, []);
  });
}

test('a rejected request other than BUSY notifies once and is not sent again', async t => {
  const host = await bound(t);
  let requests = 0;
  const reason = `no such home ${'x'.repeat(2000)}`;
  const follow = follower(host, {
    manager: {
      status: host.manager.status,
      activate: async () => {
        requests += 1;
        return { accepted: false, conflicts: [{ code: 'HOME_UNVERIFIED', message: reason }] };
      },
    },
  });
  for (let i = 0; i < 3; i += 1) { follow.note(); await sleep(100); }
  assert.equal(requests, 1);
  assert.equal(follow.sent.length, 1);
  assert.match(follow.sent[0].body, /^HOME_UNVERIFIED: no such home/);
  // The host cuts a body at 500 characters; the instruction must survive.
  assert.ok(follow.sent[0].body.length <= 500);
  assert.ok(follow.sent[0].body.endsWith('Open SLP, Maintenance, Runtime setup.'));
});

test('a BUSY rejection is looked at again by a later call', async t => {
  const host = await bound(t);
  let requests = 0;
  const follow = follower(host, {
    manager: {
      status: host.manager.status,
      activate: async (input, paseo) => {
        requests += 1;
        return requests === 1
          ? { accepted: false, conflicts: [{ code: 'BUSY', message: 'in flight' }] }
          : host.manager.activate(input, paseo);
      },
    },
  });
  follow.note();
  await sleep(100);
  follow.note();
  await idle(host.home);
  assert.equal(boundCandidate(host.home), payloadB.candidate.sha256);
  assert.deepEqual(follow.sent, []);
});

test('while the patch is open seats keep the old binding and a live agent keeps its provider', async t => {
  const routing = { schemaVersion: 1, supervisor: { family: 'claude' }, lead: { family: 'claude' } };
  const host = await bound(t, { routing });
  await createStateStore().setRoleRouting({
    schemaVersion: 1,
    target: targetOf(host.home),
    routing: { schemaVersion: 1, supervisor: { family: 'codex' }, lead: { family: 'codex' } },
  });
  const daemon = await makeDaemon(t, host.home, { agents: [{ provider: 'slp-claude-supervisor' }] });
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  let dispatched = false;
  const held = {
    ...daemon,
    config: {
      get: () => daemon.config.get(),
      patch: patch => { dispatched = true; return gate.then(() => daemon.config.patch(patch)); },
    },
  };
  follower(host).note(held);
  await until(() => dispatched);
  const binding = () => readInjectionBinding({ journal: createJournal() }).candidateSha256;
  assert.equal(binding(), payloadA.candidate.sha256);
  release();
  await idle(host.home);
  assert.equal(binding(), payloadB.candidate.sha256);
  assert.ok(readConfigJson(host.home).agents.providers['slp-claude-supervisor']);
});

test('an update interrupted by a reload is reported and resumes after reconciliation', async t => {
  const host = await bound(t);
  const dead = makePlugin(payloadB, host.execOpts);
  const stuck = { ...host.daemon, config: { get: () => new Promise(() => {}), patch: host.daemon.config.patch } };
  await dead.manager.activate(activateInput(host.home, payloadB, userId(2)), stuck);
  await until(() => operations(host.home)[1].phase === 'materialized');
  const follow = follower(host);
  for (let i = 0; i < 3; i += 1) { follow.note(); await sleep(100); }
  assert.equal(operations(host.home).length, 2);
  assert.equal(follow.sent.length, 1);
  assert.match(follow.sent[0].body, /^RECOVERY_REQUIRED/);
  await host.manager.reconcile(reconcileInput(host.home, userId(3), 'inspect'), host.daemon);
  await waitTerminal(host.manager, host.home, userId(3), host.daemon);
  assert.equal(readReceipt(host.home).state, 'ACTIVE');
  assert.equal(boundCandidate(host.home), payloadA.candidate.sha256);
  follow.note();
  await idle(host.home);
  assert.equal(boundCandidate(host.home), payloadB.candidate.sha256);
  assert.equal(follow.sent.length, 1);
});

for (const [name, userFirst] of [['the user presses update first', true], ['the automatic call comes first', false]]) {
  test(`one update succeeds and nothing is reported when ${name}`, async t => {
    const host = await bound(t);
    const follow = follower(host);
    const press = () => host.manager.activate(activateInput(host.home, payloadB, userId(2)), host.daemon);
    let pressed;
    if (userFirst) { pressed = press(); follow.note(); } else { follow.note(); pressed = press(); }
    await pressed;
    await idle(host.home);
    for (let i = 0; i < 2; i += 1) { follow.note(); await idle(host.home); }
    assert.equal(operations(host.home).slice(1).filter(op => op.outcome === 'succeeded').length, 1);
    assert.equal(boundCandidate(host.home), payloadB.candidate.sha256);
    assert.deepEqual(follow.sent, []);
  });
}

test('the runtime follows the plugin also back to an older packaged candidate', async t => {
  const host = await bound(t, { from: payloadB, to: payloadA });
  follower(host).note();
  await idle(host.home);
  assert.equal(boundCandidate(host.home), payloadA.candidate.sha256);
  assert.equal(operations(host.home)[1].outcome, 'succeeded');
});

test('an update that ends between the journal read and the status read is not sent again', async t => {
  const host = await bound(t);
  const follow = follower(host, {
    manager: {
      activate: host.manager.activate,
      status: async (input, paseo) => {
        await host.manager.activate(activateInput(host.home, payloadB, userId(2)), host.daemon);
        await waitTerminal(host.manager, host.home, userId(2), host.daemon);
        return host.manager.status(input, paseo);
      },
    },
  });
  follow.note();
  await until(() => operations(host.home).length === 2);
  await idle(host.home);
  assert.equal(operations(host.home).length, 2);
  assert.deepEqual(follow.sent, []);
});

test('three failed attempts with no conflict in the status still send one notification', async t => {
  const host = await bound(t);
  let requests = 0;
  const follow = follower(host, {
    manager: {
      status: async () => ({ state: 'ACTIVE', binding: { candidateSha256: payloadA.candidate.sha256 }, conflicts: [] }),
      activate: async () => { requests += 1; return { accepted: true, conflicts: [] }; },
    },
  });
  for (let i = 0; i < 6; i += 1) { follow.note(); await sleep(50); }
  assert.equal(requests, 3);
  assert.equal(follow.sent.length, 1);
  assert.ok(follow.sent[0].body.endsWith('Open SLP, Maintenance, Runtime setup.'));
});

test('the notification shortens paths below the home directory', async t => {
  const host = await bound(t);
  const follow = follower(host, {
    manager: {
      status: host.manager.status,
      activate: async () => ({
        accepted: false,
        conflicts: [{ code: 'IO_FAILURE', message: `cannot read ${join(homedir(), '.paseo', 'config.json')}` }],
      }),
    },
  });
  follow.note();
  await until(() => follow.sent.length === 1);
  const [{ body }] = follow.sent;
  assert.ok(body.startsWith(`IO_FAILURE: cannot read ${join('~', '.paseo', 'config.json')}`), body);
  assert.ok(!body.includes(homedir()));
});
