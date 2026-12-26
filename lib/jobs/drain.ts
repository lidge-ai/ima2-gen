const active = new Set<string>();
let draining = false;
const listeners = new Set<() => void>();

export function isDraining() { return draining; }
export function trackLocal(id: string) { active.add(id); }
export function forgetLocal(id: string) {
  active.delete(id);
  if (!active.size) for (const notify of listeners) notify();
}

export function beginGenerationDrain() { draining = true; }

export async function waitForGenerationDrain(timeout: number) {
  if (!active.size) return true;
  return new Promise<boolean>(resolve => {
    const done = () => {
      clearTimeout(timer);
      listeners.delete(done);
      resolve(!active.size);
    };
    const timer = setTimeout(done, timeout);
    listeners.add(done);
  });
}

export function resetDrainForTests() {
  draining = false;
  active.clear();
}
