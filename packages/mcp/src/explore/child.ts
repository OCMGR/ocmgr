/** Only this process loads QuickJS. No tool handlers, database or credentials. */
import {
  newQuickJSWASMModule,
  newVariant,
  type QuickJSDeferredPromise,
  type QuickJSHandle,
  type QuickJSWASMModule,
  RELEASE_SYNC,
} from 'quickjs-emscripten';

// Node exposes WebAssembly, but this package intentionally excludes the browser DOM lib.
declare const WebAssembly: {
  Memory: new (options: {
    initial: number;
    maximum: number;
  }) => ReturnType<QuickJSWASMModule['getWasmMemory']>;
};
// Native type stripping keeps source tests under the same permissions as production,
// without a loader worker or subprocess. Compiled builds resolve the .js siblings.
const ext = import.meta.url.endsWith('.ts') ? 'ts' : 'js';
const {
  boundedValue,
  checkpointValue,
  failure,
  EXPLORE_LIMITS: L,
} = await import(new URL(`./protocol.${ext}`, import.meta.url).href);
const { readFrames, writeFrame } = await import(new URL(`./framing.${ext}`, import.meta.url).href);
const send = (message: unknown) => writeFrame(process.stdout, message);
let started = false;
let receiveReply: ((reply: { id: number; json: string; bytesIn: number }) => void) | undefined;
readFrames(
  process.stdin,
  L.parentMessageBytes,
  (message: unknown) => {
    if (!started) {
      started = true;
      void start(
        message as {
          bindings?: 'explore' | 'act';
          code: string;
          deadline: number;
          resume: unknown;
          cutoff: string;
          resultBytes: number;
        },
      );
    } else receiveReply?.(message as { id: number; json: string; bytesIn: number });
  },
  () => process.exit(1),
);
process.stdin.on('end', () => process.exit(0));

async function start(start: {
  bindings?: 'explore' | 'act';
  code: string;
  deadline: number;
  resume: unknown;
  cutoff: string;
  resultBytes: number;
}) {
  try {
    const wasm = await newQuickJSWASMModule(
      newVariant(RELEASE_SYNC, {
        wasmMemory: new WebAssembly.Memory({ initial: 256, maximum: 1280 }),
      }),
    );
    const runtime = wasm.newRuntime();
    runtime.setMemoryLimit(L.memoryBytes);
    runtime.setMaxStackSize(L.stackBytes);
    runtime.setInterruptHandler(() => Date.now() >= start.deadline);
    // No loader, network, filesystem, timers, Node globals or host references.
    runtime.setModuleLoader(() => {
      throw new Error('Imports are unavailable');
    });
    const vm = runtime.newContext();
    const pending = new Map<number, QuickJSDeferredPromise>();
    const logs: string[] = [];
    let logBytes = 0;
    let logsTruncated = false;
    let nextId = 0;
    let messages = 0;
    let calls = 0;
    let checkpointBytes =
      start.resume == null ? 0 : Buffer.byteLength(JSON.stringify(start.resume));
    let bytesIn = 0;
    // A caught JS exception must not turn an interrupted walk into success.
    // Report the stop once, before the script can return a different result.
    const messageLimit = () => {
      const message =
        start.bindings === 'act' ? 'Act message limit exceeded' : 'Explore message limit exceeded';
      if (messages === L.messages + 1) {
        send({
          type: 'done',
          result: {
            ...failure('LIMIT', message),
            partial: true,
            reason: 'LIMIT',
            logs,
            logsTruncated,
          },
        });
      }
      return { error: vm.newError(message) };
    };
    const rpc = vm.newFunction('rpc', (payload) => {
      if (++messages > L.messages) return messageLimit();
      ++nextId;
      const length = vm.getProp(payload, 'length');
      const chars = vm.getNumber(length);
      length.dispose();
      if (chars > L.inputBytes) return { error: vm.newError('Call input exceeds 64KB') };
      const json = vm.getString(payload);
      if (Buffer.byteLength(json) > L.inputBytes)
        return { error: vm.newError('Call input exceeds 64KB') };
      if (JSON.parse(json).op === 'call') calls++;
      const promise = vm.newPromise();
      pending.set(nextId, promise);
      send({ type: 'request', json, id: nextId });
      return promise.handle;
    });
    // Synchronous, JSON-only helpers. Budget reads use the host clock, so guest
    // Date/prototype replacement cannot reset a deadline or a counter.
    const budget = vm.newFunction('budget', () =>
      vm.newString(
        JSON.stringify({
          callsLeft: Math.max(0, L.calls - calls),
          msLeft: Math.max(0, start.deadline - Date.now()),
          resultBytesLeft: start.resultBytes - bytesIn,
          checkpointBytesLeft: L.checkpointBytes - checkpointBytes,
        }),
      ),
    );
    const checkpoint = vm.newFunction('checkpoint', (payload) => {
      if (++messages > L.messages) return messageLimit();
      const length = vm.getProp(payload, 'length');
      const chars = vm.getNumber(length);
      length.dispose();
      if (chars > L.checkpointBytes) return { error: vm.newError('Checkpoint exceeds 64KB') };
      const json = vm.getString(payload);
      try {
        checkpointValue(json);
      } catch {
        return { error: vm.newError('Checkpoint must fit 64KB and 64 levels') };
      }
      checkpointBytes = Buffer.byteLength(json);
      send({ type: 'checkpoint', json });
    });
    const log = vm.newFunction('log', (payload) => {
      // Check primitive string length in the host before copying guest memory.
      const length = vm.getProp(payload, 'length');
      const chars = vm.getNumber(length);
      length.dispose();
      if (logs.length >= L.logLines || chars > L.logBytes) {
        logsTruncated = true;
        return;
      }
      const line = vm.getString(payload);
      const size = Buffer.byteLength(JSON.stringify(line));
      if (logs.length >= L.logLines || logBytes + size > L.logBytes) logsTruncated = true;
      else {
        logs.push(line);
        logBytes += size;
      }
    });
    const resume = vm.newString(JSON.stringify(start.resume));
    const cutoff = vm.newString(start.cutoff);
    vm.setProp(vm.global, '__resume', resume);
    vm.setProp(vm.global, '__cutoff', cutoff);
    resume.dispose();
    cutoff.dispose();
    vm.setProp(vm.global, '__rpc', rpc);
    vm.setProp(vm.global, '__log', log);
    vm.setProp(vm.global, '__budget', budget);
    vm.setProp(vm.global, '__checkpoint', checkpoint);
    rpc.dispose();
    log.dispose();
    budget.dispose();
    checkpoint.dispose();
    // Capture intrinsics before guest code can replace them. JSON strings are the
    // entire bridge: a guest prototype or Function constructor is never a host one.
    const bootstrap = vm.unwrapResult(
      vm.evalCode(`(() => {
      const rpc = __rpc, log = __log, stringify = JSON.stringify, parse = JSON.parse;
      const budget = __budget, checkpoint = __checkpoint, resume = __resume, cutoff = __cutoff;
      delete globalThis.__resume; delete globalThis.__cutoff;
      const slice = Function.prototype.call.bind(String.prototype.slice);
      const push = Function.prototype.call.bind(Array.prototype.push);
      const pop = Function.prototype.call.bind(Array.prototype.pop);
      delete globalThis.__rpc; delete globalThis.__log;
      delete globalThis.__budget; delete globalThis.__checkpoint;
      let active = true;
      const request = async (op, name, args, pick, server) => {
        if (!active) return;
        if (typeof name !== 'string' || name.length > 256)
          return {error:{code:'USAGE',message:op + ' requires a string name of at most 256 characters'}};
        return parse(await rpc(stringify({op, name, args, pick, server})));
      };
      const serialize = value => {
        const ancestors = [];
        return stringify(value === undefined ? null : value, function(key, v) {
          if (v !== null && typeof v === 'object') {
            while (ancestors.length && ancestors[ancestors.length - 1] !== this) pop(ancestors);
            if (ancestors.length >= ${L.depth}) throw new Error('Return nesting exceeds ${L.depth}');
            push(ancestors, v);
          }
          return v;
        });
      };
      globalThis.ocmgr = Object.freeze({
        ${
          start.bindings === 'act'
            ? `
        gateway: async (server, tool, args = {}) => { const reply = await request('gateway', tool, args, undefined, server); return reply.error ? {ok:false,error:reply.error} : reply; },
        gatewaySearch: (query = '', options = {}) => request('gatewaySearch', query, undefined, undefined, options.server),
        gatewayHelp: (server, tool) => request('gatewayHelp', tool, undefined, undefined, server),
        `
            : ''
        }
        call: (name, args = {}, options = {}) => request('call', name, args, options.pick),
        search: (query = '') => request('search', query),
        help: (name) => request('help', name),
        budget: () => parse(budget()),
        resume: () => parse(resume),
        cutoff: () => cutoff,
        checkpoint: value => { if (active) checkpoint(serialize(value)); }
      });
      globalThis.console = Object.freeze({
        log: (...args) => { if (active) log(slice(stringify(args), 0, ${L.logBytes + 1})); }
      });
      // What the script threw, as one bounded line. Intrinsics are captured, and
      // a hostile getter only spends the script's own remaining time.
      const text = String, exec = Function.prototype.call.bind(RegExp.prototype.exec);
      const describe = thrown => {
        // Reading the error can run guest getters.
        active = false;
        const isError = thrown !== null && typeof thrown === 'object' && 'message' in thrown;
        const said = isError ? (thrown.name ? text(thrown.name) + ': ' : '') + text(thrown.message) : text(thrown);
        const at = isError ? exec(/explore\\.js:(\\d+)/, text(thrown.stack)) : null;
        // The wrapper adds one line above the script.
        return slice(said, 0, 300) + (at && at[1] > 1 ? ' (line ' + (at[1] - 1) + ')' : '');
      };
      return { serialize, parse, describe };
    })()`),
    );
    const serialize = vm.getProp(bootstrap, 'serialize');
    const describe = vm.getProp(bootstrap, 'describe');
    /** The failure an author can act on: a script that ran out of memory, stack or
     * time may be unable to describe itself, and then only the limits are named. */
    const thrown = (error: QuickJSHandle) => {
      let said = '';
      const described = vm.callFunction(describe, vm.undefined, error);
      if (described.error) described.error.dispose();
      else {
        if (vm.typeof(described.value) === 'string') said = vm.getString(described.value);
        described.value.dispose();
      }
      error.dispose();
      return failure(
        'SANDBOX',
        said && !/^InternalError: (out of memory|stack overflow|interrupted)/.test(said)
          ? `JavaScript failed: ${said}`
          : 'JavaScript failed or exceeded its memory limit, stack limit or CPU limit',
      );
    };
    const parse = vm.getProp(bootstrap, 'parse');
    const evaluated = vm.evalCode(`(async () => {\n${start.code}\n})()`, 'explore.js');
    if (evaluated.error) {
      send({ type: 'done', result: thrown(evaluated.error) });
      return;
    }
    const resultPromise = evaluated.value;
    const pump = () => {
      const jobs = runtime.executePendingJobs();
      if (jobs.error) {
        jobs.error.dispose();
        throw new Error('Sandbox jobs failed');
      }
    };
    receiveReply = (reply: { id: number; json: string; bytesIn: number }) => {
      const deferred = pending.get(reply.id);
      if (!deferred) return;
      pending.delete(reply.id);
      bytesIn = reply.bytesIn;
      const text = vm.newString(reply.json);
      deferred.resolve(text);
      text.dispose();
      deferred.dispose();
      try {
        pump();
      } catch {
        send({
          type: 'done',
          result: failure('SANDBOX', 'JavaScript exceeded its execution limit'),
        });
      }
    };
    const resolved = vm.resolvePromise(resultPromise);
    pump();
    const settled = await resolved;
    if (settled.error) {
      send({ type: 'done', result: { ...thrown(settled.error), logs, logsTruncated } });
    } else {
      const encoded = vm.callFunction(serialize, vm.undefined, settled.value);
      settled.value.dispose();
      // A function or a symbol has no JSON, and stringify answers undefined for it.
      if (encoded.error || vm.typeof(encoded.value) !== 'string') {
        (encoded.error ?? encoded.value).dispose();
        send({
          type: 'done',
          result: {
            ...failure(
              'SERIALIZATION',
              'Return value must be JSON serializable with nesting at most 64',
            ),
            logs,
            logsTruncated,
          },
        });
      } else {
        const json = vm.getString(encoded.value);
        encoded.value.dispose();
        send({
          type: 'done',
          result: { ...boundedValue(json, L.returnBytes), logs, logsTruncated },
        });
      }
    }
    // The parent kills/reaps this disposable process even with unawaited calls.
    // Dispose reachable handles; the process boundary reclaims pending guests.
    resultPromise.dispose();
    serialize.dispose();
    parse.dispose();
    describe.dispose();
    bootstrap.dispose();
  } catch {
    send({
      type: 'done',
      result: failure('SANDBOX', 'Sandbox failed or exceeded its resource limits'),
    });
  }
}
