import assert from 'node:assert/strict';
import { test } from 'node:test';
import * as fs from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { BudgetExhaustedError, BudgetStateError, RequestBudget } from '../src/lib/budget.js';

async function location(t) {
  const directory = await fs.mkdtemp(join(tmpdir(), 'visa-budget-'));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  return join(directory, 'budget.json');
}

test('budget: persists exact admissions across restart and expires at the rolling boundary', async t => {
  const file = await location(t);
  let time = 1000;
  const now = () => time;
  const budget = await RequestBudget.open(2, { file, now });
  await budget.admit();
  time++;
  await budget.admit();
  const restarted = await RequestBudget.open(2, { file, now });
  await assert.rejects(restarted.admit(), error =>
    error instanceof BudgetExhaustedError && error.retryAt === 86401000);
  time = 86400999;
  await assert.rejects(restarted.admit(), BudgetExhaustedError);
  time++;
  await restarted.admit();
  assert.deepEqual(JSON.parse(await fs.readFile(file, 'utf8')), { version: 1, requests: [1001, time] });
});

for (const state of ['not json', 'null', '{"version":2,"requests":[]}', '{"version":1,"requests":[100,50]}', '{"version":1,"requests":[9999999999999]}']) {
  test(`budget: rejects corrupt or unsafe persisted state ${state}`, async t => {
    const file = await location(t);
    await fs.writeFile(file, state);
    await assert.rejects(RequestBudget.open(10, { file, now: () => 1000 }), BudgetStateError);
    assert.equal(await fs.readFile(file, 'utf8'), state);
  });
}

test('budget: cannot silently admit a new request after a persistence failure', async t => {
  const file = await location(t);
  const budget = await RequestBudget.open(2, { file });
  budget.storage = { ...fs, rename: async () => { throw Object.assign(new Error('Read only'), { code: 'EACCES' }); } };
  await assert.rejects(budget.admit(), BudgetStateError);
  await assert.rejects(budget.admit(), BudgetStateError);
  assert.ok(budget.failure);
  assert.deepEqual(JSON.parse(await fs.readFile(file, 'utf8')).requests, []);
});

test('budget: only safety completion may exceed the cap, and every excess is saved', async t => {
  const budget = await RequestBudget.open(1, { file: await location(t) });
  t.mock.method(console, 'log', () => {});
  await budget.admit();
  await assert.rejects(budget.admit(), BudgetExhaustedError);
  await budget.admit({ critical: true });
  assert.equal(JSON.parse(await fs.readFile(budget.file, 'utf8')).requests.length, 2);
  await assert.rejects(budget.admit(), BudgetExhaustedError);
});

test('budget: persistence failure during safety completion remains fatal to future work', async t => {
  const budget = await RequestBudget.open(2, { file: await location(t) });
  const logs = t.mock.method(console, 'log', () => {});
  budget.storage = { ...fs, rename: async () => { throw new Error('Disk unavailable'); } };
  await budget.admit({ critical: true });
  assert.ok(budget.failure instanceof BudgetStateError);
  assert.equal(budget.requests.length, 1);
  await assert.rejects(budget.admit(), BudgetStateError);
  assert.ok(logs.mock.calls.some(call => call.arguments.join(' ').includes('finishing only')));
});
