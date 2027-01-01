export function createSerialQueue(onIdle?: () => void) {
  let tail = Promise.resolve();
  let pending = 0;
  const release = () => {
    if (--pending === 0) onIdle?.();
  };
  return function serialized<T>(work: () => Promise<T>) {
    pending++;
    const result = tail.then(work);
    tail = result.then(release, release);
    return result;
  };
}

export function createKeyedSerialQueue<Key>() {
  const queues = new Map<Key, ReturnType<typeof createSerialQueue>>();
  return (key: Key) => <T>(work: () => Promise<T>) => {
    const queue = queues.get(key) ?? createSerialQueue(() => queues.delete(key));
    queues.set(key, queue);
    return queue(work);
  };
}
