// A small local interpreter for the subset of Amazon States Language (JSONata
// mode) used by statemachines/*.asl.json. It lets the test suite run the real
// workflow definitions end to end against the real function code and an
// embedded PostgreSQL, before anything is deployed.
//
// Supported: Task, Pass, Choice, Parallel, Map (inline), Succeed, Fail; Arguments,
// Output, Assign, Retry (error matching and attempt counting, no waiting),
// Catch (with Assign/Output), $states.input / result / errorOutput / context.
//
// It is a test aid, not a replacement for Step Functions: timeouts, jitter,
// quotas and IAM are not simulated. The deployed workflow is the final check.
import jsonata from 'jsonata';

const EXPR = /^\{%([\s\S]*)%\}$/;

async function evaluate(value, scope) {
  if (typeof value === 'string') {
    const match = EXPR.exec(value.trim());
    if (!match) return value;
    const result = await jsonata(match[1]).evaluate({}, { states: scope.states, ...scope.vars });
    if (result === undefined) {
      throw Object.assign(new Error(`JSONata expression returned undefined: ${value}`), {
        name: 'States.QueryEvaluationError',
      });
    }
    return result;
  }
  if (Array.isArray(value)) return Promise.all(value.map((v) => evaluate(v, scope)));
  if (value && typeof value === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(value)) out[k] = await evaluate(v, scope);
    return out;
  }
  return value;
}

const matches = (errorEquals, name) =>
  errorEquals.includes(name) || (errorEquals.includes('States.ALL') && !name.startsWith('States.Runtime'));

class WorkflowFailed extends Error {
  constructor(error, cause) {
    super(`${error}: ${cause}`);
    this.error = error;
    this.cause = cause;
  }
}

export class AslSimulator {
  /**
   * @param definition parsed ASL JSON (after ${...} substitution)
   * @param resources  { [functionKey]: async (payload, meta) => result } and
   *                   { 'aws-sdk:s3:putObject': async (args) => result }
   */
  constructor(definition, resources) {
    this.definition = definition;
    this.resources = resources;
    this.trace = [];
  }

  async run(input, { executionId = 'arn:aws:states:local:execution:test' } = {}) {
    this.trace = [];
    this.context = { Execution: { Id: executionId, Input: input } };
    try {
      const output = await this.#runMachine(this.definition, input, {});
      return { status: 'SUCCEEDED', output, trace: this.trace };
    } catch (error) {
      if (error instanceof WorkflowFailed) {
        return { status: 'FAILED', error: error.error, cause: error.cause, trace: this.trace };
      }
      throw error;
    }
  }

  async #runMachine(machine, input, vars) {
    let name = machine.StartAt;
    let current = input;
    for (;;) {
      const state = machine.States[name];
      if (!state) throw new Error(`Unknown state ${name}`);
      this.trace.push(name);
      const step = await this.#runState(state, current, vars);
      if (step.end) return step.output;
      name = step.next;
      current = step.output;
    }
  }

  async #runState(state, input, vars) {
    const scope = (extra = {}) => ({ vars, states: { input, context: this.context, ...extra } });

    switch (state.Type) {
      case 'Succeed':
        return { end: true, output: state.Output !== undefined ? await evaluate(state.Output, scope()) : input };

      case 'Fail':
        throw new WorkflowFailed(await evaluate(state.Error, scope()), await evaluate(state.Cause ?? '', scope()));

      case 'Pass': {
        const assigns = state.Assign ? await evaluate(state.Assign, scope()) : {};
        const output = state.Output !== undefined ? await evaluate(state.Output, scope()) : input;
        Object.assign(vars, assigns);
        return state.End ? { end: true, output } : { next: state.Next, output };
      }

      case 'Choice': {
        for (const rule of state.Choices) {
          if ((await evaluate(rule.Condition, scope())) === true) {
            if (rule.Assign) Object.assign(vars, await evaluate(rule.Assign, scope()));
            return { next: rule.Next, output: input };
          }
        }
        if (!state.Default) throw new WorkflowFailed('States.NoChoiceMatched', 'No choice matched');
        return { next: state.Default, output: input };
      }

      case 'Task':
      case 'Parallel':
      case 'Map': {
        let result;
        let attempt = 0;
        const retriesUsed = new Map();
        for (;;) {
          try {
            result = await this.#execute(state, input, vars, attempt);
            break;
          } catch (error) {
            if (error instanceof WorkflowFailed) throw error;
            const errorName = error.name ?? 'Error';
            const retrier = (state.Retry ?? []).find((r) => matches(r.ErrorEquals, errorName));
            const used = retriesUsed.get(retrier) ?? 0;
            if (retrier && used < (retrier.MaxAttempts ?? 3)) {
              retriesUsed.set(retrier, used + 1);
              attempt += 1;
              this.trace.push(`  retry ${errorName}`);
              continue;
            }
            const errorOutput = {
              Error: errorName,
              Cause: JSON.stringify({ errorType: errorName, errorMessage: error.message }),
            };
            const catcher = (state.Catch ?? []).find((c) => matches(c.ErrorEquals, errorName));
            if (!catcher) throw new WorkflowFailed(errorName, errorOutput.Cause);
            this.trace.push(`  caught ${errorName}`);
            const catchScope = scope({ errorOutput });
            const assigns = catcher.Assign ? await evaluate(catcher.Assign, catchScope) : {};
            const output = catcher.Output !== undefined ? await evaluate(catcher.Output, catchScope) : errorOutput;
            Object.assign(vars, assigns);
            return { next: catcher.Next, output };
          }
        }
        const resultScope = scope({ result });
        const assigns = state.Assign ? await evaluate(state.Assign, resultScope) : {};
        const output = state.Output !== undefined ? await evaluate(state.Output, resultScope) : result;
        Object.assign(vars, assigns);
        return state.End ? { end: true, output } : { next: state.Next, output };
      }

      default:
        throw new Error(`Unsupported state type ${state.Type}`);
    }
  }

  async #execute(state, input, vars, attempt) {
    const scope = { vars, states: { input, context: this.context } };
    if (state.Type === 'Parallel') {
      return Promise.all(state.Branches.map((branch) => this.#runMachine(branch, input, { ...vars })));
    }
    if (state.Type === 'Map') {
      const items = await evaluate(state.Items, scope);
      const results = [];
      for (const item of items) results.push(await this.#runMachine(state.ItemProcessor, item, { ...vars }));
      return results;
    }
    const args = await evaluate(state.Arguments, scope);
    if (state.Resource === 'arn:aws:states:::lambda:invoke') {
      const key = String(args.FunctionName).replace(/^\$\{(.*)FunctionArn\}$/, '$1');
      const fn = this.resources[key];
      if (!fn) throw new Error(`No local implementation for ${key}`);
      return { Payload: await fn(args.Payload, { attempt }) };
    }
    const sdkKey = state.Resource.replace('arn:aws:states:::', '');
    const fn = this.resources[sdkKey];
    if (!fn) throw new Error(`No local implementation for ${sdkKey}`);
    return fn(args);
  }
}
