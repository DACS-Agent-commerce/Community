/** Share a running check and back off briefly on failure. Never serve on a past success. */
export function rigRequestCheck(check: () => Promise<void>, now = () => performance.now()) {
  let pending: Promise<void> | undefined;
  let retryAt = 0;
  let failure: unknown;
  return (): Promise<void> => {
    if (pending) return pending;
    if (now() < retryAt) return Promise.reject(failure);
    pending = check().then(() => {
      pending = undefined;
    }, (error: unknown) => {
      pending = undefined;
      failure = error;
      retryAt = now() + 1_000;
      throw error;
    });
    return pending;
  };
}
