import { useCallback, useEffect, useState } from "react";
import { api, ApiError } from "./api.ts";

/** GET a path; `reload` fetches again. `path` null waits. */
export function useApi<T>(path: string | null) {
  const [data, setData] = useState<T | null>(null);
  const [error, setError] = useState<ApiError | null>(null);
  const [n, setN] = useState(0);
  useEffect(() => {
    if (path === null) return;
    let live = true;
    api<T>(path).then(
      (d) => live && (setData(d), setError(null)),
      (e) => live && setError(e),
    );
    return () => {
      live = false;
    };
  }, [path, n]);
  const reload = useCallback(() => setN((x) => x + 1), []);
  return { data, error, reload, setData };
}

/** Run an action, with a busy flag and its error, for buttons. */
export function useAction() {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const run = async <T,>(f: () => Promise<T>): Promise<T | undefined> => {
    setBusy(true);
    setError(null);
    try {
      return await f();
    } catch (e) {
      const err = e as ApiError;
      setError([err.message, ...(err.details ?? [])].join("\n"));
    } finally {
      setBusy(false);
    }
  };
  return { busy, error, run };
}

export function Err({ error }: { error: { message: string } | string | null }) {
  if (!error) return null;
  return <p className="error">{typeof error === "string" ? error : error.message}</p>;
}
