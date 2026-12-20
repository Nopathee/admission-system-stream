import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { BrowserRouter, Navigate, Route, Routes } from 'react-router';
import './styles.css';
import { AdminOnly, Layout } from './components/Layout';
import { DashboardPage } from './routes/Dashboard';
import { ApplicationsPage } from './routes/Applications';
import { ApplicationDetailPage } from './routes/ApplicationDetail';
import { RoundsPage } from './routes/Rounds';
import { InboxPage } from './routes/Inbox';
import { AuditPage } from './routes/Audit';

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <BrowserRouter>
      <Routes>
        <Route element={<Layout />}>
          <Route index element={<DashboardPage />} />
          <Route path="/applications" element={<ApplicationsPage />} />
          <Route path="/applications/:id" element={<ApplicationDetailPage />} />
          <Route path="/rounds" element={<AdminOnly><RoundsPage /></AdminOnly>} />
          <Route path="/inbox" element={<AdminOnly><InboxPage /></AdminOnly>} />
          <Route path="/audit" element={<AdminOnly><AuditPage /></AdminOnly>} />
          <Route path="*" element={<Navigate to="/" replace />} />
        </Route>
      </Routes>
    </BrowserRouter>
  </StrictMode>,
);
