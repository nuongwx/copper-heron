export async function runParallel<T>(n: number, fn: (i: number) => Promise<T>): Promise<T[]> {
  const barrier = Promise.withResolvers<undefined>();
  const runs = Array.from({ length: n }, async (_, i) => {
    await barrier.promise;
    return fn(i);
  });
  barrier.resolve(undefined);
  return Promise.all(runs);
}
