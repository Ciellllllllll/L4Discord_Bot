// 二段階投票: 同じフローの処理を順番に実行し、終了時に実行中の処理を待つ。
export function createTwoStagePollTasks() {
  const flowTaskQueues = new Map<string, Promise<void>>();
  const inFlightOperations = new Set<Promise<void>>();
  let closed = false;

  // 同じフローの前の処理が終わってから、次の処理を実行する。
  const enqueueFlowTask = (flowId: string, task: () => Promise<void>): Promise<void> => {
    const prior = flowTaskQueues.get(flowId) ?? Promise.resolve();
    const queued = prior.catch(() => undefined).then(task);
    flowTaskQueues.set(flowId, queued);
    void queued.finally(() => {
      if (flowTaskQueues.get(flowId) === queued) flowTaskQueues.delete(flowId);
    }).catch(() => undefined);
    return queued;
  };

  const runTransition = (flowId: string, transition: () => Promise<void>): void => {
    if (closed) return;
    void enqueueFlowTask(flowId, transition);
  };

  // 外から呼ばれる操作を記録する。終了した後の操作は行わず、代わりの値を返す。
  const runPublicOperation = <T>(fallback: T, operation: () => Promise<T>): Promise<T> => {
    if (closed) return Promise.resolve(fallback);
    const running = operation();
    const completion = running.then(() => undefined, () => undefined);
    inFlightOperations.add(completion);
    void completion.finally(() => inFlightOperations.delete(completion));
    return running;
  };

  return {
    enqueueFlowTask,
    runTransition,
    runPublicOperation,
    isClosed: () => closed,
    close: (): void => {
      closed = true;
    },
    async waitForRunning(): Promise<void> {
      await Promise.allSettled(inFlightOperations);
      await Promise.allSettled([...flowTaskQueues.values()]);
    },
  };
}

export type TwoStagePollTasks = ReturnType<typeof createTwoStagePollTasks>;
