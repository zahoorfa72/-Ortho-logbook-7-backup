/**
 * Unique temporary file/entry names. Kept at module level (not inside a
 * component) on purpose: Date.now()/Math.random() are impure, and calling
 * them during render would make the render non-deterministic. Every caller
 * here is an async event handler that needs a fresh, collision-free name.
 */
export function uniqueTempName(prefix: string, extension: string): string {
  return (
    prefix +
    Date.now() +
    "-" +
    Math.random().toString(36).slice(2, 8) +
    "." +
    extension.replace(/[^a-z0-9]/g, "")
  );
}

export function uniqueId(prefix: string): string {
  return prefix + Date.now() + "-" + Math.random().toString(36).slice(2, 8);
}
