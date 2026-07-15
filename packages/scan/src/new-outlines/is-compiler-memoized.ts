import type { Fiber } from "bippy";

const MEMO_CACHE_SENTINEL = Symbol.for("react.memo_cache_sentinel");

interface MemoCacheUpdateQueue {
  memoCache?: unknown;
}

interface HookNode {
  memoizedState?: unknown;
}

// Mirrors React DevTools' own compiler-memoization check
// (react-devtools-shared getDisplayNameForFiber → the `Forget(...)` wrapper).
// The React Compiler seeds an auto-memoization cache with
// `react.memo_cache_sentinel`. React 19's native runtime stores it on
// `fiber.updateQueue.memoCache`; the userspace polyfill leaves a sentinel-tagged
// array on the component's first hook. Any of these = compiler-optimized.
export const isCompilerMemoized = (fiber: Fiber): boolean => {
  const updateQueue = fiber.updateQueue as MemoCacheUpdateQueue | null;
  if (updateQueue?.memoCache != null) {
    return true;
  }

  const firstHookState = (fiber.memoizedState as HookNode | null)?.memoizedState;
  if (
    Array.isArray(firstHookState) &&
    (firstHookState[0] as Record<symbol, unknown> | undefined)?.[MEMO_CACHE_SENTINEL]
  ) {
    return true;
  }
  if ((firstHookState as Record<symbol, unknown> | null | undefined)?.[MEMO_CACHE_SENTINEL]) {
    return true;
  }

  return false;
};
