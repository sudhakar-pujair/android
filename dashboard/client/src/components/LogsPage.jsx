import React, { useCallback, useState } from 'react';
import RecentRuns from './RecentRuns.jsx';
import LogFilesPanel from './LogFilesPanel.jsx';
import LogFileView from './LogFileView.jsx';
import Modal from './Modal.jsx';
import { useRecentRuns } from '../hooks/useRunSummary.js';
import { useLogFiles } from '../hooks/useLogFiles.js';

// The Logs page: three panels in the same style. Recent runs (booking logs, with
// each run's outcome), Debug logs and the Payment log. "View log" on any row
// opens that file in a popup.
export default function LogsPage({ running }) {
  const { runs, loading: runsLoading, refresh: refreshRuns } = useRecentRuns(running);
  const { files, loading: filesLoading, error, refresh: refreshFiles } = useLogFiles(running);
  const [open, setOpen] = useState(null); // { kind, name } while a popup is open
  const [refreshTick, setRefreshTick] = useState(0); // bumped by the popup's Refresh

  const view = useCallback((kind) => (name) => {
    setRefreshTick(0);
    setOpen({ kind, name });
  }, []);
  const close = useCallback(() => setOpen(null), []);

  return (
    <main className="home logs-page" id="logs-page">
      <RecentRuns runs={runs} loading={runsLoading} onRefresh={refreshRuns} onViewLog={view('booking')} />

      <LogFilesPanel
        id="debug-logs"
        title="Debug logs"
        files={files.debug}
        loading={filesLoading}
        error={error}
        onRefresh={refreshFiles}
        onViewLog={view('debug')}
        emptyText="No debug logs yet. One is saved for every run."
      />

      <LogFilesPanel
        id="payment-logs"
        title="Payment log"
        files={files.payment}
        loading={filesLoading}
        error={error}
        onRefresh={refreshFiles}
        onViewLog={view('payment')}
        emptyText="No payment record yet. It appears once a payment starts."
      />

      {/* Only mounted while open, so each popup reads its file fresh. */}
      <Modal
        open={!!open}
        title={open ? open.name : 'Log'}
        onClose={close}
        wide
        actions={
          <button type="button" className="btn-mini" onClick={() => setRefreshTick((t) => t + 1)}>
            Refresh
          </button>
        }
      >
        {open ? (
          <LogFileView
            key={`${open.kind}/${open.name}`}
            kind={open.kind}
            name={open.name}
            refreshToken={refreshTick}
          />
        ) : null}
      </Modal>
    </main>
  );
}
