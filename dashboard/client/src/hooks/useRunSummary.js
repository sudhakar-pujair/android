import { useCallback, useEffect, useRef, useState } from 'react';
import { getJson } from '../api.js';

// Keeps the structured view of the current run (steps, quota, result) from
// GET /api/run. It loads once on mount (so a page reload mid-run picks the run
// back up), polls once a second while a run is active, and loads once more when
// the run ends to pick up the final result. A run that already finished before
// the page loaded is NOT shown: reloading the page clears Run status, and it
// fills in again from the next run.
export function useRunSummary(running) {
  const [run, setRun] = useState(null);
  const aliveRef = useRef(true);
  const firstLoadRef = useRef(true);

  useEffect(() => {
    aliveRef.current = true;
    return () => {
      aliveRef.current = false;
    };
  }, []);

  const refresh = useCallback(async () => {
    try {
      const { ok, data } = await getJson('/api/run');
      const first = firstLoadRef.current;
      firstLoadRef.current = false;
      // First load after a page (re)load: only pick up a run still in progress.
      if (first && data && !data.running) return ok ? data : null;
      if (ok && data && aliveRef.current) setRun(data);
      return ok ? data : null;
    } catch {
      return null; // a missed poll is harmless; the next one catches up
    }
  }, []);

  useEffect(() => {
    refresh();
    if (!running) return undefined;
    const timer = setInterval(refresh, 1000);
    return () => clearInterval(timer);
  }, [running, refresh]);

  return { run, refresh };
}

// Recent runs for the history table (GET /api/runs). Reloads when `trigger`
// changes, e.g. when a run finishes and a new log file exists.
export function useRecentRuns(trigger) {
  const [runs, setRuns] = useState([]);
  const [loading, setLoading] = useState(true);
  const aliveRef = useRef(true);

  useEffect(() => {
    aliveRef.current = true;
    return () => {
      aliveRef.current = false;
    };
  }, []);

  const refresh = useCallback(async () => {
    setLoading(true);
    try {
      const { ok, data } = await getJson('/api/runs');
      if (aliveRef.current && ok && data && Array.isArray(data.runs)) setRuns(data.runs);
    } catch {
      /* keep the previous list */
    } finally {
      if (aliveRef.current) setLoading(false);
    }
  }, []);

  useEffect(() => {
    refresh();
  }, [trigger, refresh]);

  return { runs, loading, refresh };
}
