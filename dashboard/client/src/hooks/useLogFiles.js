import { useCallback, useEffect, useRef, useState } from 'react';
import { getJson } from '../api.js';

const EMPTY = { booking: [], debug: [], payment: [], payapi: [], srivani: [], server: [] };

// The saved log files of each kind (GET /api/logs), newest first. Reloads when
// `trigger` changes, e.g. when a run starts or ends and files appear.
export function useLogFiles(trigger) {
  const [files, setFiles] = useState(EMPTY);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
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
      const { ok, data } = await getJson('/api/logs');
      if (!aliveRef.current) return;
      if (ok && data) {
        setFiles({
          booking: data.booking || [],
          debug: data.debug || [],
          payment: data.payment || [],
          payapi: data.payapi || [],
          srivani: data.srivani || [],
          server: data.server || [],
        });
        setError('');
      } else {
        setError((data && data.error) || 'Could not load the log list.');
      }
    } catch {
      if (aliveRef.current) setError('Could not load the log list.');
    } finally {
      if (aliveRef.current) setLoading(false);
    }
  }, []);

  useEffect(() => {
    refresh();
  }, [trigger, refresh]);

  return { files, loading, error, refresh };
}
