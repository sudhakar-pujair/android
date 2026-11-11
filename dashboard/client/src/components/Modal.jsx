import React, { useEffect, useRef } from 'react';

// A small dialog. Esc, a click on the dimmed backdrop, or the red ✕ closes it.
//
// The header is one row: the title on the left, then any `actions` (for example
// a Refresh button), then the ✕ at the far right.
//
// `wide` is the large size used for log files: nearly the whole screen.
//
// `keepMounted` keeps the children in the page (just hidden) while closed. The
// Settings panel needs that: its fields hold values that other code reads, so
// they must exist even before the dialog is first opened.
export default function Modal({
  open,
  title,
  onClose,
  children,
  wide = false,
  keepMounted = false,
  actions = null,
}) {
  const dialogRef = useRef(null);

  useEffect(() => {
    if (!open) return undefined;
    const onKey = (e) => {
      if (e.key === 'Escape') onClose();
    };
    document.addEventListener('keydown', onKey);
    // Move focus into the dialog so keyboard users land inside it.
    if (dialogRef.current) dialogRef.current.focus();
    return () => document.removeEventListener('keydown', onKey);
  }, [open, onClose]);

  if (!open && !keepMounted) return null;

  return (
    <div
      className={'modal-backdrop' + (wide ? ' wide' : '')}
      hidden={!open}
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div
        className={'modal' + (wide ? ' wide' : '')}
        role="dialog"
        aria-modal="true"
        aria-label={title}
        tabIndex={-1}
        ref={dialogRef}
      >
        <div className="modal-head">
          <h2 className="card-title" title={title}>
            {title}
          </h2>
          {actions}
          <button
            type="button"
            className="btn-mini modal-x"
            onClick={onClose}
            aria-label={'Close ' + title}
            title="Close"
          >
            ✕
          </button>
        </div>
        {children}
      </div>
    </div>
  );
}
