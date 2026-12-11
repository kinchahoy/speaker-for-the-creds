/** Share a token refresh or mint among concurrent requests for the same credential. */
export function singleFlight<T>() {
  const running = new Map<string, Promise<T>>()
  return (key: string, run: () => Promise<T>) => {
    const current = running.get(key)
    if (current) return current
    const pending = run().finally(() => running.delete(key))
    running.set(key, pending)
    return pending
  }
}
