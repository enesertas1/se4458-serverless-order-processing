// Static checks of the workflow definitions: every transition points to an
// existing state, every JSONata expression compiles, and the order workflow
// contains every construct the assignment requires (section 5.2).
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describe, it } from 'node:test';
import jsonata from 'jsonata';

const load = (name) =>
  JSON.parse(readFileSync(new URL(`../../statemachines/${name}`, import.meta.url), 'utf8'));

/** Yields [stateName, state, machine] for all states, including nested ones. */
function* allStates(machine) {
  for (const [name, state] of Object.entries(machine.States)) {
    yield [name, state, machine];
    for (const branch of state.Branches ?? []) yield* allStates(branch);
    if (state.ItemProcessor) yield* allStates(state.ItemProcessor);
  }
}

function* expressions(value) {
  if (typeof value === 'string') {
    const m = /^\{%([\s\S]*)%\}$/.exec(value.trim());
    if (m) yield m[1];
  } else if (value && typeof value === 'object') {
    for (const v of Object.values(value)) yield* expressions(v);
  }
}

function checkMachine(machine) {
  assert.equal(machine.QueryLanguage, 'JSONata');
  assert.ok(machine.States[machine.StartAt], 'StartAt exists');
  for (const [name, state, owner] of allStates(machine)) {
    const targets = [state.Next, state.Default, ...(state.Choices ?? []).map((c) => c.Next), ...(state.Catch ?? []).map((c) => c.Next)]
      .filter(Boolean);
    for (const target of targets) assert.ok(owner.States[target], `${name} -> ${target} exists`);
    const terminal = ['Succeed', 'Fail'].includes(state.Type) || state.End === true;
    if (state.Type !== 'Choice') assert.ok(terminal || state.Next, `${name} has Next or End`);
    for (const r of state.Retry ?? []) assert.ok(r.MaxAttempts >= 1, `${name} retry has attempts`);
    for (const c of state.Catch ?? []) {
      if (c.ErrorEquals.includes('States.ALL')) assert.equal(c, state.Catch.at(-1), `${name}: States.ALL catcher is last`);
    }
    for (const expr of expressions(state)) {
      assert.doesNotThrow(() => jsonata(expr), `${name}: JSONata compiles: ${expr}`);
    }
  }
}

describe('order-processing.asl.json', () => {
  const machine = load('order-processing.asl.json');
  const states = [...allStates(machine)].map(([, s]) => s);

  it('is structurally valid', () => checkMachine(machine));

  it('contains every construct required by the assignment', () => {
    const types = new Set(states.map((s) => s.Type));
    for (const type of ['Task', 'Choice', 'Parallel', 'Map', 'Succeed', 'Fail']) assert.ok(types.has(type), type);
    assert.ok(states.some((s) => s.Retry?.some((r) => r.ErrorEquals.includes('PaymentTemporaryError'))), 'retry for temporary failure');
    assert.ok(states.some((s) => s.Catch?.length), 'catch configured');
  });

  it('uses at least five different Lambda functions', () => {
    const fns = new Set(states.filter((s) => s.Type === 'Task').map((s) => s.Arguments.FunctionName));
    assert.ok(fns.size >= 5, `${fns.size} functions`);
  });

  it('never retries a permanent payment failure', () => {
    const payment = machine.States.ProcessPayment;
    assert.ok(!payment.Retry.some((r) => r.ErrorEquals.includes('PaymentPermanentError')));
  });
});

describe('reporting.asl.json', () => {
  it('is structurally valid', () => checkMachine(load('reporting.asl.json')));

  it('passes the report to S3 as an object (Step Functions serialises it once)', async () => {
    // Observed on AWS: a Body that is already a string ($string(...)) is serialised again and
    // lands in S3 as a quoted JSON string literal. Passing the object gives a plain JSON file.
    const expr = load('reporting.asl.json').States.SaveReport.Arguments.Body.replace(/^\{%|%\}$/g, '');
    const report = { totalProcessedOrders: 1, totalRevenue: '360.00' };
    const body = await jsonata(expr).evaluate({}, { states: { input: { report } } });
    assert.equal(typeof body, 'object');
    assert.deepEqual(JSON.parse(JSON.stringify(body)), report);
  });
});

describe('JSONata conditions used by EvaluateChecks', () => {
  const machine = load('order-processing.asl.json');
  const rule = (reason) =>
    machine.States.EvaluateChecks.Choices.find((c) => c.Assign.rejectionReason === reason).Condition.replace(/^\{%|%\}$/g, '');
  const run = (expr, input) => jsonata(expr).evaluate({}, { states: { input } });

  const ok = { customer: { exists: true, eligible: true }, items: [{ exists: true, sufficient: true }] };

  it('OUT_OF_STOCK matches when any one item is insufficient', async () => {
    const input = { ...ok, items: [{ exists: true, sufficient: true }, { exists: true, sufficient: false }] };
    assert.equal(await run(rule('OUT_OF_STOCK'), input), true);
    assert.equal(await run(rule('OUT_OF_STOCK'), ok), false);
  });

  it('UNKNOWN_PRODUCT matches a single unknown item', async () => {
    assert.equal(await run(rule('UNKNOWN_PRODUCT'), { ...ok, items: [{ exists: false, sufficient: false }] }), true);
  });

  it('CUSTOMER_BLOCKED matches an ineligible customer', async () => {
    assert.equal(await run(rule('CUSTOMER_BLOCKED'), { ...ok, customer: { exists: true, eligible: false } }), true);
  });
});
