import { useEffect, useState } from 'react';
import { Link } from 'react-router';
import { formatBaht, type ApplicationStatus } from '@adm/shared';
import { api, type Application, type Round } from '../api';
import { PAYMENT_STATUS_LABEL, STATUS_LABEL, errorText, formatDateTime } from '../text';
import { Loading, Notice } from '../components/ui';

const TIMELINE = ['กรอกใบสมัคร', 'ชำระค่าสมัคร', 'ตรวจเอกสาร', 'ประกาศผล', 'ยืนยันสิทธิ์'] as const;

/** Where each status sits on the timeline; `problem` marks a step that ended badly or needs the applicant. */
const POSITION: Record<ApplicationStatus, { step: number; state: 'current' | 'problem' | 'done' }> = {
  DRAFT: { step: 0, state: 'current' },
  PENDING_PAYMENT: { step: 1, state: 'current' },
  PAID: { step: 2, state: 'current' },
  UNDER_REVIEW: { step: 2, state: 'current' },
  RETURNED: { step: 2, state: 'problem' },
  VERIFIED: { step: 3, state: 'current' },
  ADMITTED: { step: 4, state: 'current' },
  REJECTED: { step: 3, state: 'problem' },
  CONFIRMED: { step: 4, state: 'done' },
  FORFEITED: { step: 4, state: 'problem' },
};

const HINT: Record<ApplicationStatus, string> = {
  DRAFT: 'กรอกข้อมูลและแนบเอกสารให้ครบ แล้วส่งใบสมัคร',
  PENDING_PAYMENT: 'ชำระค่าสมัครผ่าน QR พร้อมเพย์',
  PAID: 'ได้รับค่าสมัครแล้ว รอเจ้าหน้าที่ตรวจเอกสาร',
  UNDER_REVIEW: 'เจ้าหน้าที่กำลังตรวจเอกสาร',
  RETURNED: 'เจ้าหน้าที่ส่งใบสมัครกลับให้แก้ไข กรุณาแก้ไขแล้วส่งอีกครั้ง',
  VERIFIED: 'เอกสารครบถ้วน รอประกาศผล',
  ADMITTED: 'ผ่านการคัดเลือก กรุณายืนยันหรือสละสิทธิ์ภายในกำหนด',
  REJECTED: 'ไม่ผ่านการคัดเลือก',
  CONFIRMED: 'ยืนยันสิทธิ์เรียบร้อยแล้ว',
  FORFEITED: 'สละสิทธิ์แล้ว',
};

function Timeline({ status }: { status: ApplicationStatus }) {
  const pos = POSITION[status];
  return (
    <ol className="timeline">
      {TIMELINE.map((label, i) => {
        const cls = i < pos.step ? 'done' : i === pos.step ? pos.state : 'todo';
        return (
          <li key={label} className={cls} aria-current={i === pos.step ? 'step' : undefined}>
            <span className="dot" aria-hidden="true" />
            <div>
              <div className="tl-label">{label}</div>
              {i === pos.step && <div className="tl-sub">{STATUS_LABEL[status]} — {HINT[status]}</div>}
            </div>
          </li>
        );
      })}
    </ol>
  );
}

function NextAction({ app }: { app: Application }) {
  switch (app.status) {
    case 'DRAFT':
      return <Link className="button primary" to="/apply">กรอกใบสมัครต่อ</Link>;
    case 'RETURNED':
      return <Link className="button primary" to="/apply">แก้ไขใบสมัคร</Link>;
    case 'PENDING_PAYMENT':
      return <Link className="button primary" to="/pay">ชำระค่าสมัคร</Link>;
    case 'ADMITTED':
    case 'REJECTED':
    case 'CONFIRMED':
    case 'FORFEITED':
      return <Link className="button primary" to="/result">ดูผลการคัดเลือก</Link>;
    default:
      return null;
  }
}

export function StatusPage() {
  const [data, setData] = useState<{ app: Application | null; round: Round | null } | null>(null);
  const [error, setError] = useState<unknown>(null);

  useEffect(() => {
    let live = true;
    Promise.all([api.myApplication(), api.currentRound()])
      .then(([app, round]) => live && setData({ app, round }))
      .catch((e: unknown) => live && setError(e));
    return () => {
      live = false;
    };
  }, []);

  if (error) return <Notice kind="error">{errorText(error)}</Notice>;
  if (!data) return <Loading />;
  const { app, round } = data;

  if (!app) {
    return (
      <section className="card">
        <h1>สถานะใบสมัคร</h1>
        {round && <p className="muted">{round.name}</p>}
        <p>คุณยังไม่มีใบสมัครในรอบนี้</p>
        {round?.phase === 'OPEN' ? (
          <>
            <p className="muted">ปิดรับสมัคร {formatDateTime(round.closesAt)}</p>
            <div className="actions">
              <Link className="button primary" to="/apply">เริ่มกรอกใบสมัคร</Link>
            </div>
          </>
        ) : (
          <Notice>ขณะนี้ไม่เปิดรับสมัคร</Notice>
        )}
      </section>
    );
  }

  return (
    <section className="card">
      <h1>สถานะใบสมัคร</h1>
      {round && <p className="muted">{round.name}</p>}
      <div className="status-head">
        <span className={`badge badge-${app.status.toLowerCase()}`}>{STATUS_LABEL[app.status]}</span>
        <span className="muted">เลขที่ใบสมัคร {app.code}</span>
      </div>
      {app.status === 'RETURNED' && app.returnComment && (
        <Notice kind="warn">
          <strong>ความเห็นจากเจ้าหน้าที่</strong>
          <p className="pre">{app.returnComment}</p>
        </Notice>
      )}
      <Timeline status={app.status} />
      <div className="actions">
        <NextAction app={app} />
      </div>

      <h2>ข้อมูลใบสมัคร</h2>
      <dl className="details">
        <dt>ชื่อ-นามสกุล</dt>
        <dd>
          {app.firstName} {app.lastName}
        </dd>
        <dt>เลขบัตรประชาชน</dt>
        <dd>{app.nationalIdMasked ?? '-'}</dd>
        <dt>เบอร์โทรศัพท์</dt>
        <dd>{app.phone}</dd>
        <dt>สาขา</dt>
        <dd>{app.program ? `${app.program.name} (${app.program.faculty})` : '-'}</dd>
        <dt>ค่าสมัคร</dt>
        <dd>{formatBaht(app.fee)} บาท</dd>
        <dt>เอกสาร</dt>
        <dd>
          {app.documents.length === 0
            ? 'ยังไม่ได้แนบ'
            : app.documents.map((d) => (d.kind === 'PHOTO' ? 'รูปถ่าย' : 'ใบแสดงผลการเรียน')).join(', ')}
        </dd>
        {app.latestPayment && (
          <>
            <dt>การชำระเงินล่าสุด</dt>
            <dd>
              {PAYMENT_STATUS_LABEL[app.latestPayment.status]} · {formatBaht(app.latestPayment.amountSatang)} บาท
              {app.latestPayment.paidAt && ` · ${formatDateTime(app.latestPayment.paidAt)}`}
            </dd>
          </>
        )}
        {round && (
          <>
            <dt>ประกาศผล</dt>
            <dd>{formatDateTime(round.announceAt)}</dd>
          </>
        )}
      </dl>
    </section>
  );
}
