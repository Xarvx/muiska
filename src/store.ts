// localStorage lleno o bloqueado no debe cortar lo que se estaba haciendo: se pierde ese dato y ya.

/** Guarda `value` (o borra la clave con `null`). `false` si no se pudo. */
export function put(key: string, value: string | null): boolean {
  try {
    if (value === null) localStorage.removeItem(key);
    else localStorage.setItem(key, value);
    return true;
  } catch {
    return false;
  }
}

/** Llama a todos aunque alguno falle; el fallo llega igualmente al registro. */
export function tellAll<A extends unknown[]>(fns: Iterable<(...a: A) => void>, ...args: A) {
  for (const f of [...fns]) {
    try {
      f(...args);
    } catch (e) {
      queueMicrotask(() => {
        throw e;
      });
    }
  }
}
