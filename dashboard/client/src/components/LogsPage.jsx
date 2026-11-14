import React, { useCallback, useState } from 'react';
import RecentRuns from './RecentRuns.jsx';
import LogFilesPanel from './LogFilesPanel.jsx';
import LogFileView from './LogFileView.jsx';
import ClearLogsButton from './ClearLogsButton.jsx';
import CopyButton from './CopyButton.jsx';
import Modal from './Modal.jsx';
import { useRecentRuns } from '../hooks/useRunSummary.js';
import { useLogFiles } from '../hooks/useLogFiles.js';

// The Logs page: six panels in the same style, Server logs first. Recent runs (booking logs, with
// each run's outcome), Debug logs, the Payment log, Payment API logs,
// Srivani logs and the dashboard's Server logs. "View log" on any row
// opens that file in a popup.
export default function LogsPage({ running }) {
  const { runs, loading: runsLoading, refresh: refreshRuns } = useRecentRuns(running);
  const { files, loading: filesLoading, error, refresh: refreshFiles } = useLogFiles(running);
  const [open, setOpen] = useState(null); // { kind, name } while a popup is open
  const [refreshTick, setRefreshTick] = useState(0); // bumped by the popup's Refresh
  const [logText, setLogText] = useState(''); // the text shown in the popup, for Copy

  const view = useCallback((kind) => (name) => {
    setRefreshTick(0);
    setOpen({ kind, name });
  }, []);
  const close = useCallback(() => setOpen(null), []);
  const reloadAll = useCallback(async () => {
    await Promise.all([refreshRuns(), refreshFiles()]);
  }, [refreshRuns, refreshFiles]);
  const nothing =
    runs.length === 0 && Object.values(files).every((list) => list.every((f) => f.size === 0)); // emptied server logs stay listed

  return (
    <main className="home logs-page" id="logs-page">
      <div className="logs-toolbar">
        <ClearLogsButton
          kind="all"
          label="logs in every panel"
          text="Clear all"
          disabled={running || nothing}
          onCleared={reloadAll}
        />
      </div>
      <LogFilesPanel
        id="server-logs"
        title="Server logs"
        files={files.server}
        loading={filesLoading}
        error={error}
        onRefresh={refreshFiles}
        onViewLog={view('server')}
        emptyText="No server logs yet."
      />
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

      <LogFilesPanel
        id="payapi-logs"
        title="Payment API logs"
        files={files.payapi}
        loading={filesLoading}
        error={error}
        onRefresh={refreshFiles}
        onViewLog={view('payapi')}
        emptyText="No payment API logs yet. One is saved when a payment starts."
      />
      <LogFilesPanel
        id="srivani-logs"
        title="Srivani logs"
        files={files.srivani}
        loading={filesLoading}
        error={error}
        onRefresh={refreshFiles}
        onViewLog={view('srivani')}
        emptyText="No Srivani logs yet. A record is saved for every booking attempt."
      />
      {/* Only mounted while open, so each popup reads its file fresh. */}
      <Modal
        open={!!open}
        title={open ? open.name : 'Log'}
        onClose={close}
        wide
        actions={
          <>
            <button type="button" className="btn-mini" onClick={() => setRefreshTick((t) => t + 1)}>
              Refresh
            </button>
            <CopyButton text={logText} />
          </>
        }
      >
        {open ? (
          <LogFileView
            key={`${open.kind}/${open.name}`}
            kind={open.kind}
            name={open.name}
            refreshToken={refreshTick}
            onTextChange={setLogText}
          />
        ) : null}
      </Modal>
    </main>
  );
}
