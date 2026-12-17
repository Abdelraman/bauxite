import { useCallback, useState } from "react";

/** Wraps a reload for a Refresh button: `refreshing` stays on for at least
 *  `minMs`, so a fast reload still shows that something happened. */
export function useRefresh(load: () => Promise<unknown>, minMs = 600) {
  const [refreshing, setRefreshing] = useState(false);
  const refresh = useCallback(async () => {
    setRefreshing(true);
    try {
      await Promise.all([load(), new Promise((r) => setTimeout(r, minMs))]);
    } finally {
      setRefreshing(false);
    }
  }, [load, minMs]);
  return [refreshing, refresh] as const;
}
