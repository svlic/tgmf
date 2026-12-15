"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { fetchJson } from "@/lib/client-json";

type UsePollJsonOptions<T> = {
  url: string;
  intervalMs: number;
  initialData: T;
  mutateEventName?: string;
  /** When set, interval polling runs only while this returns true. Mutate events always trigger one fetch. */
  shouldPoll?: (data: T) => boolean;
};

export function usePollJson<T>({
  url,
  intervalMs,
  initialData,
  mutateEventName,
  shouldPoll,
}: UsePollJsonOptions<T>) {
  const [data, setData] = useState<T>(initialData);
  const [fetchError, setFetchError] = useState<string | null>(null);
  const inFlightRef = useRef<Promise<void> | null>(null);

  const fetchOnce = useCallback(async () => {
    if (document.visibilityState === "hidden") {
      return;
    }

    if (inFlightRef.current) {
      return inFlightRef.current;
    }

    const run = async () => {
      try {
        const body = await fetchJson<T>(url, { credentials: "same-origin", cache: "no-store" });

        if (!body.ok) {
          setFetchError(body.error);
          return;
        }

        setFetchError(null);
        setData(body.data);
      } catch (error) {
        setFetchError(error instanceof Error ? error.message : "Failed to refresh");
      }
    };

    const promise = run().finally(() => {
      if (inFlightRef.current === promise) {
        inFlightRef.current = null;
      }
    });
    inFlightRef.current = promise;
    return promise;
  }, [url]);

  const polling = shouldPoll ? shouldPoll(data) : true;

  useEffect(() => {
    if (!polling) {
      return;
    }

    const intervalId = window.setInterval(() => {
      void fetchOnce();
    }, intervalMs);

    return () => {
      window.clearInterval(intervalId);
    };
  }, [polling, fetchOnce, intervalMs]);

  useEffect(() => {
    if (!mutateEventName) {
      return;
    }

    const onMutated = () => {
      void fetchOnce();
    };

    window.addEventListener(mutateEventName, onMutated);
    return () => {
      window.removeEventListener(mutateEventName, onMutated);
    };
  }, [fetchOnce, mutateEventName]);

  return { data, fetchError, refresh: fetchOnce };
}
