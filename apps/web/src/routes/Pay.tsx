import { useCallback, useEffect, useRef, useState } from 'react';
import { Link, useNavigate } from 'react-router';
import QRCode from 'qrcode';
import { formatBaht } from '@adm/shared';
import { api, ApiError, type Application, type CreatedPayment } from '../api';
import { errorText, formatDateTime } from '../text';
import { Loading, Notice } from '../components/ui';
import { isUnauthenticated, settledPayView } from '../logic';

const POLL_MS = 3000;
const MOCK_BANK_URL = (import.meta.env.VITE_MOCK_BANK_URL as string | undefined)?.replace(/\/+$/, '');

type View =
  | { kind: 'loading' }
  /** Re-fetching the application before deciding paid / expired / not payable (no timers run meanwhile). */
  | { kind: 'checking' }
  | { kind: 'not-payable'; app: Application | null }
  | { kind: 'qr'; app: Application; qr: CreatedPayment; image: string }
  | { kind: 'expired'; app: Application; reason: 'expired' | 'failed' }
  | { kind: 'paid'; app: Application };

function remaining(expiresAt: string, now: number): number {
  return Math.max(0, Math.floor((Date.parse(expiresAt) - now) / 1000));
}

function mmss(sec: number): string {
  return `${Math.floor(sec / 60)}:${String(sec % 60).padStart(2, '0')}`;
}

export function PayPage() {
  const [view, setView] = useState<View>({ kind: 'loading' });
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [now, setNow] = useState(() => Date.now());
  const navigate = useNavigate();
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  const showQr = useCallback(async (app: Application) => {
    const qr = await api.createPayment(app.id);
    const image = await QRCode.toDataURL(qr.qrPayload, { width: 280, margin: 2, errorCorrectionLevel: 'M' });
    setNow(Date.now());
    setView({ kind: 'qr', app, qr, image });
  }, []);

  /**
   * Re-fetches the application once and settles the view: moved past payment → paid; still
   * PENDING_PAYMENT → the expired/failed notice (or not payable without a reason); 401 → /login.
   */
  const settle = useCallback(
    async (reason: 'expired' | 'failed' | null) => {
      setView({ kind: 'checking' });
      try {
        const fresh = await api.myApplication();
        if (mounted.current) setView(settledPayView(fresh, reason));
      } catch (e) {
        if (!mounted.current) return;
        if (isUnauthenticated(e)) navigate('/login', { replace: true });
        else {
          setError(errorText(e));
          setView({ kind: 'loading' }); // only the error notice shows
        }
      }
    },
    [navigate],
  );

  // Initial load: an open QR is created or reused (the api reuses a PENDING one with > 30 s left);
  // an expired/failed one waits for the applicant to ask for a new QR.
  useEffect(() => {
    let live = true;
    (async () => {
      const app = await api.myApplication();
      if (!live) return;
      if (!app || app.status !== 'PENDING_PAYMENT') {
        setView({ kind: 'not-payable', app });
        return;
      }
      const latest = app.latestPayment;
      if (latest && (latest.status === 'EXPIRED' || latest.status === 'FAILED')) {
        setView({ kind: 'expired', app, reason: latest.status === 'FAILED' ? 'failed' : 'expired' });
        return;
      }
      await showQr(app);
    })().catch((e: unknown) => live && setError(errorText(e)));
    return () => {
      live = false;
    };
  }, [showQr]);

  // Countdown tick.
  useEffect(() => {
    if (view.kind !== 'qr') return;
    const t = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(t);
  }, [view.kind]);

  // Poll payment status every 3 s while a QR is shown. Leaving the 'qr' view (paid, checking, …) clears it.
  useEffect(() => {
    if (view.kind !== 'qr') return;
    const { app, qr } = view;
    let live = true;
    const t = setInterval(() => {
      api
        .latestPayment(app.id)
        .then((p) => {
          if (!live) return;
          if (p.status === 'PAID') setView({ kind: 'paid', app });
          // Our QR ended: the application may still have been paid another way (e.g. the reconcile cron).
          else if (p.expiresAt === qr.expiresAt && (p.status === 'FAILED' || p.status === 'EXPIRED')) {
            void settle(p.status === 'FAILED' ? 'failed' : 'expired');
          }
        })
        .catch((e: unknown) => {
          if (!live) return;
          if (isUnauthenticated(e)) {
            live = false;
            clearInterval(t);
            navigate('/login', { replace: true });
          }
          /* anything else is transient: keep polling */
        });
    }, POLL_MS);
    return () => {
      live = false;
      clearInterval(t);
    };
  }, [view, settle, navigate]);

  // Local countdown reached 0: check once with the server before showing "expired" (it may have been paid).
  const secondsLeft = view.kind === 'qr' ? remaining(view.qr.expiresAt, now) : 0;
  useEffect(() => {
    if (view.kind === 'qr' && secondsLeft === 0) void settle('expired');
  }, [view, secondsLeft, settle]);

  async function newQr(app: Application) {
    setError(null);
    setBusy(true);
    try {
      await showQr(app);
    } catch (e) {
      if (e instanceof ApiError && e.code === 'NOT_PAYABLE') {
        await settle(null);
      } else setError(errorText(e));
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className="card narrow center">
      <h1>ชำระค่าสมัคร</h1>
      {error && <Notice kind="error">{error}</Notice>}
      {(view.kind === 'loading' || view.kind === 'checking') && !error && <Loading />}

      {view.kind === 'not-payable' && (
        <>
          <Notice>{view.app ? 'ใบสมัครนี้ไม่อยู่ในขั้นชำระเงิน' : 'คุณยังไม่มีใบสมัครในรอบนี้'}</Notice>
          <div className="actions">
            <Link className="button" to="/status">ดูสถานะใบสมัคร</Link>
          </div>
        </>
      )}

      {view.kind === 'qr' && (
        <>
          <p className="muted">เลขที่ใบสมัคร {view.app.code}</p>
          <p className="amount">{formatBaht(view.qr.amountSatang)} บาท</p>
          <img className="qr" src={view.image} alt="QR พร้อมเพย์สำหรับชำระค่าสมัคร" width={280} height={280} />
          <p className={secondsLeft <= 60 ? 'countdown warn' : 'countdown'} aria-live="polite">
            QR หมดอายุใน {mmss(secondsLeft)} นาที
          </p>
          <p className="muted small">หมดอายุ {formatDateTime(view.qr.expiresAt)} · ระบบจะตรวจสอบการชำระเงินให้อัตโนมัติ</p>
          {MOCK_BANK_URL && (
            <div className="actions">
              <a
                className="button"
                href={`${MOCK_BANK_URL}/pay?payload=${encodeURIComponent(view.qr.qrPayload)}`}
                target="_blank"
                rel="noopener noreferrer"
              >
                เปิดธนาคารจำลอง
              </a>
            </div>
          )}
        </>
      )}

      {view.kind === 'expired' && (
        <>
          <Notice kind="warn">{view.reason === 'failed' ? 'การชำระเงินไม่สำเร็จ' : 'QR หมดอายุแล้ว'}</Notice>
          <div className="actions">
            <button type="button" className="primary" disabled={busy} onClick={() => void newQr(view.app)}>
              {busy ? 'กำลังสร้าง…' : 'สร้าง QR ใหม่'}
            </button>
          </div>
        </>
      )}

      {view.kind === 'paid' && (
        <>
          <Notice kind="success">ชำระเงินเรียบร้อยแล้ว</Notice>
          <div className="actions">
            <Link className="button primary" to="/status">ดูสถานะใบสมัคร</Link>
          </div>
        </>
      )}
    </section>
  );
}
