import { createContext, useContext, useState } from 'react';
import { NavLink, Outlet, useNavigate } from 'react-router';
import { api } from '../api';

type Session = { email: string | null; setEmail: (e: string | null) => void };
const SessionContext = createContext<Session>({ email: null, setEmail: () => {} });
export const useSession = () => useContext(SessionContext);

export function Layout() {
  const [email, setEmail] = useState<string | null>(null);
  const navigate = useNavigate();

  async function logout() {
    try {
      await api.logout();
    } finally {
      setEmail(null);
      navigate('/login', { replace: true });
    }
  }

  return (
    <SessionContext.Provider value={{ email, setEmail }}>
      <header className="topbar">
        <div className="topbar-inner">
          <span className="brand">ระบบรับสมัครนักศึกษา</span>
          {email && (
            <nav className="nav">
              <NavLink to="/status">สถานะใบสมัคร</NavLink>
              <NavLink to="/apply">ใบสมัคร</NavLink>
              <NavLink to="/pay">ชำระเงิน</NavLink>
              <NavLink to="/result">ผลการคัดเลือก</NavLink>
              <button type="button" className="link" onClick={logout}>
                ออกจากระบบ
              </button>
            </nav>
          )}
        </div>
      </header>
      <main className="container">
        <Outlet />
      </main>
    </SessionContext.Provider>
  );
}
