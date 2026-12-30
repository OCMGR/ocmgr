import { hashKey } from '@tanstack/react-query';
import { useState } from 'react';

function same(a: unknown, b: unknown) {
  return (
    Object.is(a, b) ||
    (a !== null &&
      b !== null &&
      typeof a === 'object' &&
      typeof b === 'object' &&
      hashKey([a]) === hashKey([b]))
  );
}

type Options<T> = {
  pending?: boolean;
  equal?: { [K in keyof T]?: (a: T[K], b: T[K]) => boolean };
  merge?: {
    [K in keyof T]?: (latest: T[K], base: T[K], draft: T[K]) => { value: T[K]; conflict?: boolean };
  };
};

type Change<V> = V | ((current: V) => V);

// Draft fields are data. A function always describes an update.
function isUpdater<V>(change: Change<V>): change is (current: V) => V {
  return typeof change === 'function';
}

type Edits<T> = {
  [K in keyof T]?: { base: T[K]; value: T[K]; revision: symbol; conflict?: boolean };
};

/** The caller supplies the latest read (including successful writes) and owns the request. */
export function useEditForm<T extends object>(id: string, saved: T, options: Options<T> = {}) {
  const [state, setState] = useState<{ id: string; edits: Edits<T> }>({ id, edits: {} });
  const { edits } = state;
  const patch: Partial<T> = {};
  const expected: Partial<T> = {};
  const values = { ...saved };
  const conflicts: (keyof T)[] = [];
  const next = { ...edits };
  let rebased = false;

  function read<K extends keyof T>(key: K) {
    const edit = edits[key];
    if (!edit) return;
    const equal = options.equal?.[key] ?? same;
    const current = saved[key];
    let { value } = edit;
    if (!equal(current, edit.base)) {
      // A trailing space or an empty builder group matters while typing,
      // but doesn't override a new server value.
      if (equal(value, edit.base) || equal(value, current)) {
        delete next[key];
        rebased = true;
        return;
      }
      const merge = options.merge?.[key];
      if (merge) {
        const result = merge(current, edit.base, value);
        value = result.value;
        if (equal(value, current)) delete next[key];
        else
          next[key] = {
            ...edit,
            base: current,
            value,
            conflict: !!(edit.conflict || result.conflict),
          };
        rebased = true;
        return;
      }
      conflicts.push(key);
    } else if (edit.conflict && !equal(value, current)) conflicts.push(key);
    values[key] = value;
    if (!equal(value, current)) {
      patch[key] = value;
      expected[key] = edit.base;
    }
  }

  // Reconcile before committing a submit handler, especially for revoked grants.
  if (state.id !== id) setState({ id, edits: {} });
  else {
    for (const key of Object.keys(edits) as (keyof T)[]) read(key);
    if (rebased) setState({ id, edits: next });
  }

  function change<K extends keyof T>(key: K, update: Change<T[K]>) {
    if (options.pending) return;
    const revision = Symbol();
    setState((prev) => {
      if (prev.id !== id) return prev;
      const updated = { ...prev.edits };
      const prior = updated[key];
      const value = isUpdater(update) ? update(prior ? prior.value : saved[key]) : update;
      if (same(value, saved[key])) delete updated[key];
      else {
        updated[key] = {
          ...prior,
          base: prior ? prior.base : saved[key],
          value,
          revision,
        };
      }
      return { id, edits: updated };
    });
  }

  // Capture this render's edits. A refresh preserves revisions, typing changes them.
  function clear(keys: (keyof T)[]) {
    setState((prev) => {
      const updated = { ...prev.edits };
      for (const key of keys) {
        if (updated[key]?.revision === edits[key]?.revision) delete updated[key];
      }
      return { ...prev, edits: updated };
    });
  }
  const dirty = Object.keys(patch).length > 0;
  return {
    values,
    patch,
    expected: dirty ? expected : undefined,
    dirty,
    conflicts,
    change,
    field<K extends keyof T>(key: K) {
      return {
        value: values[key],
        setValue: (value: Change<T[K]>) => change(key, value),
        dirty: Object.hasOwn(patch, key),
        conflict: conflicts.includes(key),
      };
    },
    reset: () => {
      if (!options.pending) setState({ id, edits: {} });
    },
    resetConflicts: () => {
      if (!options.pending) clear(conflicts);
    },
    clearSubmitted: () => clear(Object.keys(edits) as (keyof T)[]),
    clearField: (key: keyof T) => clear([key]),
  };
}

export function missingChoice(value: string, choices: readonly string[]) {
  return value !== '' && !choices.includes(value);
}
