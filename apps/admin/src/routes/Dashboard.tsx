import { useState } from 'react';
import { formatBaht, type ApplicationStatus } from '@adm/shared';
import { api, type Live, type Trends } from '../api';
import { BarChart, LineChart } from '../components/charts';
import { Loading, Notice } from '../components/ui';
import { useLoad } from '../hooks';
import { STATUS_LABEL, errorText, formatDateTime, formatNumber, formatTime } from '../text';

const LIVE_POLL_MS = 30_000;
const TRENDS_POLL_MS = 60_000;
const RANGES = [
  { minutes: 60, label: '1 ชั่วโมง' },
  { minutes: 360, label: '6 ชั่วโมง' },
  { minutes: 1440, label: '24 ชั่วโมง' },
] as const;

const STATUS_TONE: Partial<Record<ApplicationStatus, string>> = {
  PENDING_PAYMENT: 'warn',
  RETURNED: 'warn',
  REJECTED: 'bad',
  FORFEITED: 'bad',
  ADMITTED: 'ok',
  CONFIRMED: 'ok',
  VERIFIED: 'ok',
};

export function DashboardPage() {
  const live = useLoad(() => api.live(), [], LIVE_POLL_MS);
  const [minutes, setMinutes] = useState<number>(60);
  const trends = useLoad(() => api.trends(minutes), [minutes], TRENDS_POLL_MS);

  return (
    <>
      <div className="page-head">
        <h1>ภาพรวม</h1>
        <button type="button" onClick={live.reload} disabled={live.loading}>
          รีเฟรช
        </button>
      </div>
      {live.error !== null && <Notice kind="error">{errorText(live.error)}</Notice>}
      {live.data ? <LiveSection live={live.data} /> : live.error === null && <Loading />}

      <section className="card">
        <div className="page-head">
          <h2>แนวโน้ม</h2>
          <div className="segmented" role="group" aria-label="ช่วงเวลา">
            {RANGES.map((r) => (
              <button key={r.minutes} type="button" aria-pressed={minutes === r.minutes} onClick={() => setMinutes(r.minutes)}>
                {r.label}
              </button>
            ))}
          </div>
        </div>
        <p className="muted small">ข้อมูลช้าได้ไม่กี่นาที</p>
        {trends.error !== null && <Notice kind="error">{errorText(trends.error)}</Notice>}
        {trends.data ? <TrendsSection trends={trends.data} /> : trends.error === null && <Loading />}
      </section>
    </>
  );
}

function LiveSection({ live }: { live: Live }) {
  const total = Object.values(live.byStatus).reduce((a, b) => a + b, 0);
  const revenue = live.revenueByProgram.reduce((a, p) => a + p.satang, 0);
  const statuses = Object.keys(STATUS_LABEL) as ApplicationStatus[];
  return (
    <>
      {live.openAlerts.length > 0 && (
        <div className="alert-banner" role="alert">
          <strong>การแจ้งเตือนที่ยังไม่ปิด ({formatNumber(live.openAlerts.length)})</strong>
          <ul>
            {live.openAlerts.map((a) => (
              <li key={a.id}>
                <span className="muted-on-bad">{formatDateTime(a.createdAt)}</span> {a.message}
              </li>
            ))}
          </ul>
        </div>
      )}

      <div className="cards">
        <Stat label="ใบสมัครทั้งหมด" value={formatNumber(total)} />
        <Stat label="รายได้ (ชำระแล้ว)" value={`${formatBaht(revenue)} บาท`} />
        <Stat label="ชำระเงินแล้ว" value={formatNumber(live.payments.paid)} />
        <Stat label="รอชำระ" value={formatNumber(live.payments.pending)} />
        <Stat label="ชำระซ้ำ (ต้องคืนเงิน)" value={formatNumber(live.payments.duplicate)} tone={live.payments.duplicate > 0 ? 'bad' : undefined} />
        <Stat label="ข้อความค้างใน DLQ" value={formatNumber(live.deadLetters)} tone={live.deadLetters > 0 ? 'bad' : undefined} />
      </div>

      <section className="card">
        <h2>ใบสมัครตามสถานะ</h2>
        <BarChart
          title="ใบสมัครตามสถานะ"
          bars={statuses.map((s) => ({ key: s, label: STATUS_LABEL[s], value: live.byStatus[s] ?? 0, tone: STATUS_TONE[s] }))}
        />
      </section>

      <section className="card">
        <h2>รายได้ตามสาขา</h2>
        {live.revenueByProgram.length === 0 ? (
          <p className="muted">ยังไม่มีสาขา</p>
        ) : (
          <BarChart
            title="รายได้ตามสาขา (บาท)"
            bars={live.revenueByProgram.map((p) => ({ key: p.programId, label: p.name, value: p.satang, valueLabel: `${formatBaht(p.satang)} ฿` }))}
          />
        )}
      </section>
    </>
  );
}

function Stat({ label, value, tone }: { label: string; value: string; tone?: 'bad' }) {
  return (
    <div className={`stat ${tone ? `stat-${tone}` : ''}`}>
      <div className="stat-label">{label}</div>
      <div className="stat-value">{value}</div>
    </div>
  );
}

function TrendsSection({ trends }: { trends: Trends }) {
  if (!trends.available) return <Notice kind="info">ยังดูแนวโน้มไม่ได้ เพราะยังไม่ได้ตั้งค่า Analytics Engine หรือดึงข้อมูลไม่สำเร็จ</Notice>;
  const xs = trends.buckets.map((b) => formatTime(b.t));
  return (
    <>
      <h3>คำขอและข้อผิดพลาด (ต่อ 5 นาที)</h3>
      <LineChart
        title="คำขอและข้อผิดพลาด"
        xLabels={xs}
        series={[
          { key: 'req', label: 'คำขอทั้งหมด', tone: 'brand', values: trends.buckets.map((b) => b.requests) },
          { key: 'err', label: 'ข้อผิดพลาด 5xx', tone: 'bad', values: trends.buckets.map((b) => b.errors) },
        ]}
      />
      <h3>เวลาตอบสนอง p95</h3>
      <LineChart title="เวลาตอบสนอง p95 (มิลลิวินาที)" unit=" ms" xLabels={xs} series={[{ key: 'p95', label: 'p95 (ms)', tone: 'warn', values: trends.buckets.map((b) => b.p95Ms) }]} />
      <h3>ช่องทางการสมัคร</h3>
      <div className="cards">
        <Stat label="ขอรหัส OTP" value={formatNumber(trends.funnel.otp_requested)} />
        <Stat label="ส่งใบสมัคร" value={formatNumber(trends.funnel.application_submitted)} />
        <Stat label="ชำระเงินสำเร็จ" value={formatNumber(trends.funnel.payment_paid)} />
      </div>
    </>
  );
}
