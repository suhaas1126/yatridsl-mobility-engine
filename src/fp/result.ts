/**
 * Pure Functional Programming primitives: Result, Option, pipe, and exhaustive ADT matching.
 * Domain logic avoids throwing exceptions and models failures explicitly in the type system.
 */

export type Result<T, E> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly error: E };

export type Option<T> =
  | { readonly tag: "Some"; readonly value: T }
  | { readonly tag: "None" };

export const ok = <T, E = never>(value: T): Result<T, E> => ({
  ok: true,
  value,
});

export const err = <E, T = never>(error: E): Result<T, E> => ({
  ok: false,
  error,
});

export const some = <T>(value: T): Option<T> => ({
  tag: "Some",
  value,
});

export const none = <T = never>(): Option<T> => ({
  tag: "None",
});

export const fromNullable = <T>(value: T | null | undefined): Option<T> =>
  value === null || value === undefined ? none() : some(value);

export const mapResult = <T, U, E>(
  res: Result<T, E>,
  fn: (val: T) => U,
): Result<U, E> => (res.ok ? ok(fn(res.value)) : res);

export const flatMapResult = <T, U, E>(
  res: Result<T, E>,
  fn: (val: T) => Result<U, E>,
): Result<U, E> => (res.ok ? fn(res.value) : res);

export const mapError = <T, E, F>(
  res: Result<T, E>,
  fn: (error: E) => F,
): Result<T, F> => (res.ok ? res : err(fn(res.error)));

export const foldResult = <T, E, R>(
  res: Result<T, E>,
  onOk: (val: T) => R,
  onErr: (error: E) => R,
): R => (res.ok ? onOk(res.value) : onErr(res.error));

export const sequenceResults = <T, E>(
  items: readonly Result<T, E>[],
): Result<readonly T[], E> => {
  const acc: T[] = [];
  for (const item of items) {
    if (!item.ok) return item;
    acc.push(item.value);
  }
  return ok(acc);
};

export function pipe<A>(a: A): A;
export function pipe<A, B>(a: A, ab: (a: A) => B): B;
export function pipe<A, B, C>(a: A, ab: (a: A) => B, bc: (b: B) => C): C;
export function pipe<A, B, C, D>(
  a: A,
  ab: (a: A) => B,
  bc: (b: B) => C,
  cd: (c: C) => D,
): D;
export function pipe<A, B, C, D, E>(
  a: A,
  ab: (a: A) => B,
  bc: (b: B) => C,
  cd: (c: C) => D,
  de: (d: D) => E,
): E;
export function pipe(initial: unknown, ...fns: ReadonlyArray<(x: never) => unknown>): unknown {
  return fns.reduce((acc, fn) => fn(acc as never), initial);
}

export const assertNever = (value: never, context = "Unhandled ADT variant"): never => {
  throw new Error(`${context}: ${JSON.stringify(value)}`);
};
