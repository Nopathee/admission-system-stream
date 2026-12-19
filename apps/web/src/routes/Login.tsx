import { useRef, useState, type FormEvent } from 'react';
import { useNavigate } from 'react-router';
import { otpRequestSchema, otpVerifySchema } from '@adm/shared';
import { api } from '../api';
import { errorText } from '../text';
import { useSession } from '../components/Layout';
import { Turnstile, type TurnstileHandle } from '../components/Turnstile';
import { Field, Notice } from '../components/ui';

const SITE_KEY = import.meta.env.VITE_TURNSTILE_SITE_KEY as string | undefined;

export function LoginPage() {
  const [step, setStep] = useState<'email' | 'code'>('email');
  const [email, setEmail] = useState('');
  const [code, setCode] = useState('');
  const [token, setToken] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const turnstile = useRef<TurnstileHandle>(null);
  const navigate = useNavigate();
  const session = useSession();

  async function requestCode(e: FormEvent) {
    e.preventDefault();
    setError(null);
    const parsed = otpRequestSchema.safeParse({ email: email.trim(), turnstileToken: token ?? '' });
    if (!parsed.success) {
      setError(token ? 'กรุณากรอกอีเมลให้ถูกต้อง' : 'กรุณายืนยันว่าไม่ใช่บอท');
      return;
    }
    setBusy(true);
    try {
      await api.requestOtp(parsed.data.email, parsed.data.turnstileToken);
      setStep('code');
    } catch (err) {
      setError(errorText(err));
    } finally {
      // A Turnstile token is single-use: always get a fresh one for the next request.
      turnstile.current?.reset();
      setBusy(false);
    }
  }

  async function verify(e: FormEvent) {
    e.preventDefault();
    setError(null);
    const parsed = otpVerifySchema.safeParse({ email: email.trim(), code: code.trim() });
    if (!parsed.success) {
      setError('กรุณากรอกรหัส 6 หลัก');
      return;
    }
    setBusy(true);
    try {
      await api.verifyOtp(parsed.data.email, parsed.data.code);
      const me = await api.me();
      session.setEmail(me.email);
      navigate('/status', { replace: true });
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className="card narrow">
      <h1>เข้าสู่ระบบ</h1>
      {error && <Notice kind="error">{error}</Notice>}
      {step === 'email' ? (
        <form onSubmit={requestCode} noValidate>
          <p className="muted">กรอกอีเมลเพื่อรับรหัสผ่านครั้งเดียว (OTP)</p>
          <Field label="อีเมล">
            <input type="email" autoComplete="email" inputMode="email" value={email} onChange={(e) => setEmail(e.target.value)} required />
          </Field>
          {SITE_KEY ? (
            <Turnstile ref={turnstile} siteKey={SITE_KEY} onToken={setToken} />
          ) : (
            <Notice kind="error">ยังไม่ได้ตั้งค่าระบบยืนยันว่าไม่ใช่บอท</Notice>
          )}
          <div className="actions">
            <button type="submit" className="primary" disabled={busy || !token}>
              {busy ? 'กำลังส่ง…' : 'ขอรหัส OTP'}
            </button>
          </div>
        </form>
      ) : (
        <form onSubmit={verify} noValidate>
          <p className="muted">ส่งรหัส 6 หลักไปที่ {email.trim()} แล้ว</p>
          <Field label="รหัส OTP">
            <input
              className="otp"
              inputMode="numeric"
              autoComplete="one-time-code"
              maxLength={6}
              pattern="\d{6}"
              value={code}
              onChange={(e) => setCode(e.target.value.replace(/\D/g, ''))}
              autoFocus
            />
          </Field>
          <div className="actions">
            <button type="submit" className="primary" disabled={busy || code.length !== 6}>
              {busy ? 'กำลังตรวจสอบ…' : 'เข้าสู่ระบบ'}
            </button>
            <button
              type="button"
              onClick={() => {
                setStep('email');
                setCode('');
                setError(null);
              }}
            >
              ขอรหัสใหม่
            </button>
          </div>
        </form>
      )}
    </section>
  );
}
