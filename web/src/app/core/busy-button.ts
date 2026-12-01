// A loader on the button that started a slow job (print, PDF, a download): the job runs through tracked(), and the
// button clicked just before it spins and takes no second click until the job ends. Installed once by the app root,
// so no screen has to wire its own print buttons.
let lastBtn: HTMLElement | null = null;
let lastAt = 0;

export function installBusyButtons() {
  document.addEventListener('click', (e) => {
    const b = (e.target as Element | null)?.closest?.('button');
    if (b) { lastBtn = b as HTMLElement; lastAt = performance.now(); }
  }, true);
}

export async function tracked<T>(job: () => Promise<T>): Promise<T> {
  const b = lastBtn && lastBtn.isConnected && performance.now() - lastAt < 1500 ? lastBtn : null;
  lastBtn = null;
  b?.classList.add('is-busy'); b?.setAttribute('aria-busy', 'true');
  try { return await job(); }
  finally { b?.classList.remove('is-busy'); b?.removeAttribute('aria-busy'); }
}
