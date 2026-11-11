import React from 'react';
import { navigate } from '../router.js';

// A real link (so it can be opened in a new tab or bookmarked) that switches
// pages in place on a plain click.
export default function NavLink({ to, current = false, className = 'btn-mini', children, ...rest }) {
  const onClick = (e) => {
    // Let the browser handle modified clicks (new tab / window).
    if (e.defaultPrevented || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) {
      return;
    }
    e.preventDefault();
    navigate(to);
  };
  return (
    <a
      href={to}
      className={className + (current ? ' active' : '')}
      aria-current={current ? 'page' : undefined}
      onClick={onClick}
      {...rest}
    >
      {children}
    </a>
  );
}
