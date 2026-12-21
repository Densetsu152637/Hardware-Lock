import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import Ajv2020 from 'ajv/dist/2020.js';

import { leaseOf } from '../hooks/admitcore';
import { v2Of } from '../hooks/ledgerguard';
import { commitLease, isStaleLease, leaseDirName, writeLeaseRecord } from '../hooks/leasefs';
import { layoutOf } from '../hooks/logic';
import { parseLease } from '../hooks/records';

const fixtureNow = 1700000100000;
const schemaDirectory = 'docs/lease-schemas';
const root = new URL('../', import.meta.url);
const readJson = (path: string) => JSON.parse(readFileSync(new URL(path, root), 'utf8'));
const schemaPath = (version: number) => `${schemaDirectory}/v${version}.json`;
const readFixture = (name: string) => readFileSync(new URL(`tests/fixtures/lease-v2/${name}.json`, root), 'utf8');

const validateV2 = new Ajv2020().compile(readJson(schemaPath(2)));
const fixtures = [
  { name: 'weighted', kind: 'command', exclusive: [], stale: false },
  { name: 'reservation', kind: 'reservation', exclusive: [], stale: false },
  { name: 'exclusive', kind: 'tool', exclusive: ['gpu-0'], stale: false },
  { name: 'stale', kind: 'command', exclusive: [], stale: true },
];

for (const fixture of fixtures) {
  test(`v2 fixture: ${fixture.name}`, () => {
    const raw = readFixture(fixture.name);
    assert.ok(validateV2(JSON.parse(raw)), JSON.stringify(validateV2.errors));
    const lease = parseLease(raw);
    assert.ok(lease);
    assert.equal(lease.kind, fixture.kind);
    assert.deepEqual(lease.exclusive, fixture.exclusive);
    assert.equal(isStaleLease(lease, fixtureNow), fixture.stale);
  });
}

test('the v2 schema and reader reject a lease with an unknown version', () => {
  const raw = readFixture('unknown-version');
  assert.equal(validateV2(JSON.parse(raw)), false);
  assert.equal(parseLease(raw), null);
});

test('the reader normalizes each noncanonical field rejected by the v2 schema', () => {
  const canonical = JSON.parse(readFixture('weighted'));
  const expected = parseLease(JSON.stringify(canonical));
  assert.ok(expected);
  const cases = [
    {
      name: 'missing expected end time',
      input: { ...canonical, expectedEndAt: undefined },
      output: { ...expected, expectedEndAt: expected.acquiredAt },
    },
    {
      name: 'unknown property',
      input: { ...canonical, unrelated: true },
      output: expected,
    },
    {
      name: 'nonnumeric resource amount',
      input: { ...canonical, amounts: { ...canonical.amounts, 'disk-0': 'unknown' } },
      output: expected,
    },
  ];

  for (const { name, input, output } of cases) {
    const raw = JSON.stringify(input);
    assert.equal(validateV2(JSON.parse(raw)), false, name);
    assert.deepEqual(parseLease(raw), output, name);
  }
});

test('heartbeat staleness uses the same strict threshold in either direction', () => {
  const lease = parseLease(readFixture('weighted'));
  assert.ok(lease);
  assert.equal(isStaleLease(lease, lease.heartbeatAt + 120000), false);
  assert.equal(isStaleLease(lease, lease.heartbeatAt + 120001), true);
  assert.equal(isStaleLease(lease, lease.heartbeatAt - 120000), false);
  assert.equal(isStaleLease(lease, lease.heartbeatAt - 120001), true);
});

test('local overrides and rejected lock root options resolve to the documented paths', () => {
  assert.equal(layoutOf('/home/owner').root, '/home/owner/.claude/hardware-lock');
  assert.equal(layoutOf('/home/owner', ' /local locks ').root, '/local locks');
  assert.equal(layoutOf('C:/Users/owner', 'D:\\local locks').root, 'D:/local locks');
  for (const rejected of ['leases', '~/leases', '//host/leases']) {
    const layout = layoutOf('/home/owner', rejected);
    assert.equal(layout.root, '/home/owner/.claude/hardware-lock');
    assert.equal(layout.rejected, rejected);
  }
  assert.equal(layoutOf('C:/Users/owner', 'C:/invalid|path').rejected, 'C:/invalid|path');
});

test('admission and heartbeat write records matching the schema for their version', async () => {
  const lease = leaseOf(
    {
      sessionId: 'session-demo', agentId: 'agent-demo', agentName: 'worker',
      hardware: 'build', reason: 'test', class: 'cargo', kind: 'background',
      minutes: 10, reserveMs: 0, shared: false,
    },
    { amounts: { cpu: 4, ram: 4096 }, exclusive: ['cpu'], jobs: 4, baselines: { ram: 1024 }, priors: { cpu: 8 } },
    fixtureNow,
  );
  const minimal = leaseOf(
    {
      sessionId: 'session-demo', agentId: '', hardware: 'build', reason: 'test',
      class: 'cargo', kind: 'command', minutes: 10, reserveMs: 0, shared: false,
    },
    { amounts: { cpu: 2 }, exclusive: [] },
    fixtureNow,
  );

  const schema = readJson(schemaPath(lease.v));
  assert.equal(schema.properties.v.const, lease.v);
  const validate = new Ajv2020().compile(schema);
  const paths = v2Of(layoutOf('/home/owner', '/test/hardware-lock'));
  assert.equal(paths.leases, `/test/hardware-lock/v${lease.v}/leases`);
  const writes: { path: string; data: string }[] = [];
  const engine = {
    fs: {
      exists: async () => true,
      write: async (path: string, data: string) => { writes.push({ path, data }); },
    },
    process: { run: async () => ({ exitCode: 0 }) },
    clock: { now: async () => fixtureNow },
  } as unknown as Parameters<typeof commitLease>[0];

  const name = leaseDirName(lease, fixtureNow);
  assert.match(name, /^session-demo_agent-demo-1700000100000-[a-z0-9]+$/);
  assert.equal(await commitLease(engine, paths, name, lease, async () => true), name);
  assert.equal(await commitLease(engine, paths, 'minimal', minimal, async () => true), 'minimal');
  const heartbeatAt = fixtureNow + 30000;
  assert.equal(await writeLeaseRecord(engine, paths, name, { ...lease, heartbeatAt }), 'kept');
  assert.deepEqual(writes.slice(0, 2).map(({ path }) => path), [
    `${paths.tmp}/${name}/lease.json`, `${paths.tmp}/minimal/lease.json`,
  ]);
  assert.equal(writes.length, 3);
  for (const { data } of writes) {
    assert.ok(validate(JSON.parse(data)), JSON.stringify(validate.errors));
    assert.ok(parseLease(data));
  }
  assert.equal(parseLease(writes[2].data)?.heartbeatAt, heartbeatAt);
});

test('published schemas remain intact when a format changes', () => {
  const base = process.env.LEASE_CONTRACT_BASE ?? '';
  assert.match(base, /^[a-f0-9]{40}$/, 'Set LEASE_CONTRACT_BASE to the PR base commit.');
  const git = (args: string[]) => execFileSync('git', args, { cwd: root, encoding: 'utf8' });
  const baselinePaths = git(['ls-tree', '-r', '--name-only', base, '--', schemaDirectory]).trim();
  for (const path of baselinePaths.split('\n').filter((name) => /\/v\d+\.json$/.test(name))) {
    const baseline = JSON.parse(git(['show', `${base}:${path}`]));
    assert.deepEqual(readJson(path), baseline, `${path} is already published. Bump the format version and add a new schema.`);
  }
});
