import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { BrowserRouter, Navigate, Route, Routes } from 'react-router';
import './styles.css';
import { Layout } from './components/Layout';
import { RequireAuth } from './components/RequireAuth';
import { LoginPage } from './routes/Login';
import { ApplyPage } from './routes/Apply';
import { StatusPage } from './routes/Status';
import { PayPage } from './routes/Pay';
import { ResultPage } from './routes/Result';

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <BrowserRouter>
      <Routes>
        <Route element={<Layout />}>
          <Route path="/login" element={<LoginPage />} />
          <Route element={<RequireAuth />}>
            <Route path="/apply" element={<ApplyPage />} />
            <Route path="/status" element={<StatusPage />} />
            <Route path="/pay" element={<PayPage />} />
            <Route path="/result" element={<ResultPage />} />
          </Route>
          <Route path="*" element={<Navigate to="/status" replace />} />
        </Route>
      </Routes>
    </BrowserRouter>
  </StrictMode>,
);
