import React from 'react';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import Login from '../src/components/Login.jsx';

describe('Login', () => {
  let assignMock;
  let originalLocation;

  beforeEach(() => {
    localStorage.clear();
    // jsdom's window.location.assign is not configurable, so replace the whole
    // location object with a stub carrying a search string and an assign spy.
    originalLocation = window.location;
    assignMock = vi.fn();
    delete window.location;
    window.location = { search: '', assign: assignMock };
  });

  afterEach(() => {
    window.location = originalLocation;
    vi.restoreAllMocks();
  });

  it('renders the username/password fields and the Sign in button', () => {
    render(<Login />);
    expect(screen.getByLabelText('Username')).toBeInTheDocument();
    expect(screen.getByLabelText('Password')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Sign in' })).toBeInTheDocument();
    expect(screen.getByText('Sign in to continue')).toBeInTheDocument();
  });

  it('submits credentials and redirects on success', async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({ ok: true, redirect: '/' }),
    });
    vi.stubGlobal('fetch', fetchMock);

    render(<Login />);
    fireEvent.change(screen.getByLabelText('Username'), { target: { value: 'admin' } });
    fireEvent.change(screen.getByLabelText('Password'), { target: { value: 'password' } });
    fireEvent.click(screen.getByRole('button', { name: 'Sign in' }));

    await waitFor(() => expect(fetchMock).toHaveBeenCalled());
    const [url, opts] = fetchMock.mock.calls[0];
    expect(url).toBe('/login');
    expect(opts.method).toBe('POST');
    expect(opts.headers.Accept).toBe('application/json');
    await waitFor(() => expect(assignMock).toHaveBeenCalledWith('/'));

    vi.unstubAllGlobals();
  });

  it('shows an inline error on a 401 response', async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: false,
      status: 401,
      json: async () => ({ ok: false, error: 'Invalid username or password.' }),
    });
    vi.stubGlobal('fetch', fetchMock);

    render(<Login />);
    fireEvent.change(screen.getByLabelText('Username'), { target: { value: 'nope' } });
    fireEvent.change(screen.getByLabelText('Password'), { target: { value: 'bad' } });
    fireEvent.click(screen.getByRole('button', { name: 'Sign in' }));

    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent('Invalid username or password.');
    expect(assignMock).not.toHaveBeenCalled();

    vi.unstubAllGlobals();
  });
});
