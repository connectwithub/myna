/** Thrown by parts of the public API that are declared but not built yet. */
export function notImplemented(what: string): never {
  throw new Error(`${what} is not implemented yet`);
}
