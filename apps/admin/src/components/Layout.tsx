import { createContext, useContext, useEffect, useState, type ReactNode } from 'react';
import { NavLink, Outlet } from 'react-router';
import { api, ApiError, type Me } from '../api';
import { ACCESS_REQUIRED, NO_STAFF_ACCESS, ROLE_LABEL, errorText } from '../text';
import { Loading, Notice } from './ui';

const MeContext = createContext<Me | null>(null);
/** The signed-in staff member (always set inside the layout's outlet). */
export const useMe = () => useContext(MeContext)!;

type State = { kind: 'loading' } | { kind: 'ok'; me: Me } | { kind: 'error'; error: unknown };

/**
 * Shell for every page. Identity comes from GET /api/admin/me (Cloudflare Access in front of the Worker
 * supplies the JWT): 401 → sign in through Access, 403 → not a staff account. Admin-only nav items are
 * hidden for reviewers (the api enforces the roles regardless).
 */
export function Layout() {
  const [state, setState] = useState<State>({ kind: 'loading' });

  useEffect(() => {
    let live = true;
    api.me().then(
      (me) => live && setState({ kind: 'ok', me }),
      (error: unknown) => live && setState({ kind: 'error', error }),
    );
    return () => {
      live = false;
    };
  }, []);

  const me = state.kind === 'ok' ? state.me : null;

  return (
    <MeContext.Provider value={me}>
      <header className="topbar">
        <div className="topbar-inner">
          <span className="brand">ระบบรับสมัคร · เจ้าหน้าที่</span>
          {me && (
            <nav className="nav">
              <NavLink to="/" end>
                ภาพรวม
              </NavLink>
              <NavLink to="/applications">ใบสมัคร</NavLink>
              {me.role === 'admin' && (
                <>
                  <NavLink to="/rounds">รอบและสาขา</NavLink>
                  <NavLink to="/inbox">กล่องจดหมายจำลอง</NavLink>
                  <NavLink to="/audit">บันทึกการใช้งาน</NavLink>
                </>
              )}
              <span className="who" title={me.email}>
                {me.email} ({ROLE_LABEL[me.role]})
              </span>
            </nav>
          )}
        </div>
      </header>
      <main className="container">
        {state.kind === 'loading' && <Loading />}
        {state.kind === 'error' && <AuthProblem error={state.error} />}
        {me && <Outlet />}
      </main>
    </MeContext.Provider>
  );
}

function AuthProblem({ error }: { error: unknown }) {
  const status = error instanceof ApiError ? error.status : 0;
  return (
    <div className="card narrow center">
      {status === 401 ? (
        <Notice kind="error">{ACCESS_REQUIRED}</Notice>
      ) : status === 403 ? (
        <Notice kind="error">{NO_STAFF_ACCESS}</Notice>
      ) : (
        <Notice kind="error">{errorText(error)}</Notice>
      )}
      <div className="actions">
        <button type="button" className="primary" onClick={() => window.location.reload()}>
          โหลดหน้าใหม่
        </button>
      </div>
    </div>
  );
}

/** Wraps admin-only pages: reviewers who reach the URL directly get a notice instead of api 403s. */
export function AdminOnly({ children }: { children: ReactNode }) {
  const me = useMe();
  if (me.role !== 'admin') return <Notice kind="error">หน้านี้สำหรับผู้ดูแลระบบเท่านั้น</Notice>;
  return <>{children}</>;
}
