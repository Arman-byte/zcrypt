// Loads an ESM-only package (`hpke`, `ohttp-ts`) from this CommonJS codebase.

import { pathToFileURL } from "url";

const nativeImport = new Function("specifier", "return import(specifier)") as (specifier: string) => Promise<unknown>;
const loaded = new Map<string, Promise<unknown>>();

export function importEsm<T>(packageName: string): Promise<T> {
  let module = loaded.get(packageName);
  if (!module) {
    // Resolved from this file, not from the process's working directory.
    module = nativeImport(pathToFileURL(require.resolve(packageName)).href);
    module.catch(() => loaded.delete(packageName));
    loaded.set(packageName, module);
  }
  return module as Promise<T>;
}
