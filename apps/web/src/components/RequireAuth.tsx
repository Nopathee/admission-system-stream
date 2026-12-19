import { useEffect, useState } from 'react';
import { Navigate, Outlet, useLocation } from 'react-router';
import { api, ApiError } from '../api';
import { errorText } from '../text';
import { useSession } from './Layout';
import { Loading, Notice } from './ui';

/** Gate for signed-in pages: GET /api/me, 401 → /login. */
export function RequireAuth() {
  const { email, setEmail } = useSession();
  const [state, setState] = useState<'checking' | 'ok' | 'anon' | 'error'>(email ? 'ok' : 'checking');
  const [error, setError] = useState<unknown>(null);
  const location = useLocation();

  useEffect(() => {
    if (email) return;
    let live = true;
    api
      .me()
      .then((me) => {
        if (!live) return;
        setEmail(me.email);
        setState('ok');
      })
      .catch((e: unknown) => {
        if (!live) return;
        if (e instanceof ApiError && e.status === 401) setState('anon');
        else {
          setError(e);
          setState('error');
        }
      });
    return () => {
      live = false;
    };
  }, [email, setEmail]);

  if (email || state === 'ok') return <Outlet />;
  if (state === 'anon') return <Navigate to="/login" replace state={{ from: location.pathname }} />;
  if (state === 'error') return <Notice kind="error">{errorText(error)}</Notice>;
  return <Loading />;
}
