/* Last-action log + global JS error capture, shown as a small status
 * line in App so a screenshot reveals where a crash happened. */
let last = 'app start';
let lastError = '';
const listeners = new Set<() => void>();
function emit() { listeners.forEach(l => { try { l(); } catch {} }); }
export function logAction(a: string): void {
  last = `${new Date().toLocaleTimeString()} ${a}`;
  emit();
}
export function getDiag(): string {
  return lastError ? `⚠ ${lastError} | last: ${last}` : `last: ${last}`;
}
export function subscribeDiag(l: () => void): () => void {
  listeners.add(l);
  return () => { listeners.delete(l); };
}
export function installGlobalErrorHandler(): void {
  const g = globalThis as any;
  const prev = g.ErrorUtils?.getGlobalHandler?.();
  g.ErrorUtils?.setGlobalHandler?.((e: any, isFatal?: boolean) => {
    lastError = `${isFatal ? 'FATAL ' : ''}${e?.message ?? String(e)}`.slice(0, 160);
    emit();
    // Do not rethrow fatal JS errors: keep app open showing the error.
    if (!isFatal && prev) { try { prev(e, isFatal); } catch {} }
  });
}
