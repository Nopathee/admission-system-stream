import { useRef, useState } from 'react';
import { Link, useParams } from 'react-router';
import { formatBaht } from '@adm/shared';
import { api, type ApplicationDetail, type DocumentKind, type Result, type ResultOutcome } from '../api';
import { ConfirmDialog } from '../components/ConfirmDialog';
import { Field, Loading, Notice, StatusBadge } from '../components/ui';
import { useLoad, useObjectUrl } from '../hooks';
import { DOC_LABEL, PAYMENT_STATUS_LABEL, RESULT_LABEL, errorText, formatDateTime, formatNumber } from '../text';

const PREVIEWABLE_IMAGE = new Set(['image/jpeg', 'image/png']);
const EXT: Record<string, string> = { 'image/jpeg': 'jpg', 'image/png': 'png', 'application/pdf': 'pdf' };

export function ApplicationDetailPage() {
  const { id = '' } = useParams();
  // Each detail GET writes a VIEW_PII audit row: share the in-flight request so StrictMode's double
  // effect (dev) does not fetch twice. A later reload() fetches afresh once the previous one settled.
  const inflight = useRef<{ id: string; p: Promise<ApplicationDetail> } | null>(null);
  const detail = useLoad(() => {
    const cur = inflight.current;
    if (cur && cur.id === id) return cur.p;
    const p: Promise<ApplicationDetail> = api.application(id).finally(() => {
      if (inflight.current?.p === p) inflight.current = null;
    });
    inflight.current = { id, p };
    return p;
  }, [id]);

  return (
    <>
      <p>
        <Link to="/applications">← กลับไปรายการใบสมัคร</Link>
      </p>
      {detail.error !== null && <Notice kind="error">{errorText(detail.error)}</Notice>}
      {detail.loading && !detail.data && <Loading />}
      {detail.data && <Detail app={detail.data} reload={detail.reload} />}
    </>
  );
}

function Detail({ app, reload }: { app: ApplicationDetail; reload: () => void }) {
  return (
    <>
      <div className="status-head">
        <h1>ใบสมัคร {app.code}</h1>
        <StatusBadge status={app.status} />
      </div>

      <section className="card">
        <h2>ข้อมูล</h2>
        <dl className="details">
          <dt>ชื่อ-นามสกุล</dt>
          <dd>
            {app.firstName} {app.lastName}
          </dd>
          <dt>เลขบัตรประชาชน</dt>
          <dd>{app.nationalId ?? '–'}</dd>
          <dt>อีเมล</dt>
          <dd>{app.email ?? '–'}</dd>
          <dt>เบอร์โทร</dt>
          <dd>{app.phone || '–'}</dd>
          <dt>สาขา</dt>
          <dd>{app.program ? `${app.program.name} (${app.program.faculty})` : '–'}</dd>
          <dt>ค่าสมัคร</dt>
          <dd>{formatBaht(app.fee)} บาท</dd>
          <dt>การชำระเงิน</dt>
          <dd>
            {app.latestPayment
              ? `${PAYMENT_STATUS_LABEL[app.latestPayment.status]} · ${formatBaht(app.latestPayment.amountSatang)} บาท · อ้างอิง ${app.latestPayment.ref}` +
                (app.latestPayment.paidAt ? ` · ${formatDateTime(app.latestPayment.paidAt)}` : '')
              : '–'}
          </dd>
          <dt>ส่งใบสมัครเมื่อ</dt>
          <dd>{formatDateTime(app.submittedAt)}</dd>
          <dt>ผลที่ใส่ไว้</dt>
          <dd>{app.result ? RESULT_LABEL[app.result] : '–'}</dd>
        </dl>
      </section>

      <section className="card">
        <h2>เอกสาร</h2>
        {app.documents.length === 0 ? (
          <p className="muted">ยังไม่มีเอกสาร</p>
        ) : (
          <ul className="docs">
            {app.documents.map((d) => (
              <DocumentPreview key={d.kind} appId={app.id} kind={d.kind} mime={d.mime} size={d.size} />
            ))}
          </ul>
        )}
      </section>

      {app.status === 'UNDER_REVIEW' && <ReviewActions app={app} onDone={reload} />}
      {app.status === 'VERIFIED' && <ResultEntry app={app} onDone={reload} />}

      <section className="card">
        <h2>ประวัติการตรวจ</h2>
        {app.reviews.length === 0 ? (
          <p className="muted">ยังไม่มี</p>
        ) : (
          <ul className="history">
            {app.reviews.map((r, i) => (
              <li key={i}>
                <strong>{r.action === 'VERIFY' ? 'ผ่าน' : 'ตีกลับ'}</strong> · {r.reviewerEmail} · {formatDateTime(r.createdAt)}
                {r.comment && <div className="pre">เหตุผล: {r.comment}</div>}
              </li>
            ))}
          </ul>
        )}
      </section>
    </>
  );
}

/**
 * Fetched only on click (each download is audited as VIEW_DOCUMENT). Images render inline from a blob:
 * URL (CSP img-src allows blob:). PDFs are download-only: a blob: document inherits this page's CSP
 * (object-src/frame-src 'none'), which blocks the browser's PDF viewer, so opening one in a tab would
 * render blank. Object URLs are revoked on unmount.
 */
function DocumentPreview({ appId, kind, mime, size }: { appId: string; kind: DocumentKind; mime: string; size: number }) {
  const [blob, setBlob] = useState<Blob | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const url = useObjectUrl(blob);

  async function load() {
    setBusy(true);
    setError(null);
    try {
      const b = await api.document(appId, kind);
      // Type the blob from the document record (JPEG/PNG/PDF only), never from anything else.
      setBlob(new Blob([b], { type: EXT[mime] ? mime : 'application/octet-stream' }));
    } catch (e) {
      setError(e);
    } finally {
      setBusy(false);
    }
  }

  const fileName = `${kind.toLowerCase()}.${EXT[mime] ?? 'bin'}`;
  return (
    <li className="doc doc-preview">
      <div className="doc-head">
        <span>
          <strong>{DOC_LABEL[kind]}</strong> <span className="muted small">({mime}, {formatNumber(Math.ceil(size / 1024))} KB)</span>
        </span>
        {!url && (
          <button type="button" onClick={load} disabled={busy}>
            {busy ? 'กำลังโหลด…' : 'ดูเอกสาร'}
          </button>
        )}
      </div>
      {error !== null && <Notice kind="error">{errorText(error)}</Notice>}
      {url && (
        <>
          {PREVIEWABLE_IMAGE.has(mime) && <img className="doc-image" src={url} alt={DOC_LABEL[kind]} />}
          <div className="actions">
            <a className="button primary" href={url} download={fileName}>
              {mime === 'application/pdf' ? 'ดาวน์โหลด PDF' : 'ดาวน์โหลด'}
            </a>
          </div>
        </>
      )}
    </li>
  );
}

function ReviewActions({ app, onDone }: { app: ApplicationDetail; onDone: () => void }) {
  const [returning, setReturning] = useState(false);
  const [reason, setReason] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);

  async function act(action: 'VERIFY' | 'RETURN') {
    setBusy(true);
    setError(null);
    try {
      await api.review(app.id, action, action === 'RETURN' ? reason.trim() : undefined);
      setReturning(false);
      setReason('');
      onDone();
    } catch (e) {
      setError(e);
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className="card">
      <h2>ตรวจเอกสาร</h2>
      {error !== null && !returning && <Notice kind="error">{errorText(error)}</Notice>}
      <div className="actions">
        <button type="button" className="primary" onClick={() => act('VERIFY')} disabled={busy}>
          ผ่าน
        </button>
        <button type="button" className="danger" onClick={() => setReturning(true)} disabled={busy}>
          ตีกลับ
        </button>
      </div>
      {returning && (
        <ConfirmDialog
          title={`ตีกลับใบสมัคร ${app.code}`}
          okLabel="ตีกลับ"
          danger
          busy={busy}
          okDisabled={reason.trim().length === 0}
          onConfirm={() => act('RETURN')}
          onCancel={() => {
            setReturning(false);
            setError(null);
          }}
        >
          <p>ผู้สมัครจะได้รับอีเมลพร้อมเหตุผลนี้ และต้องแก้ไขแล้วส่งใหม่</p>
          <Field label="เหตุผล" hint="จำเป็นต้องกรอก">
            <textarea value={reason} onChange={(e) => setReason(e.target.value)} maxLength={1000} rows={4} required />
          </Field>
          {error !== null && <Notice kind="error">{errorText(error)}</Notice>}
        </ConfirmDialog>
      )}
    </section>
  );
}

/** Over-capacity is a warning only: the api never blocks it, neither does the UI. */
function ResultEntry({ app, onDone }: { app: ApplicationDetail; onDone: () => void }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const [outcome, setOutcome] = useState<ResultOutcome | null>(null);

  async function set(result: Result) {
    setBusy(true);
    setError(null);
    try {
      setOutcome(await api.setResult(app.id, result));
      onDone();
    } catch (e) {
      setError(e);
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className="card">
      <h2>ใส่ผล</h2>
      <p className="muted small">ใส่ได้เมื่อรอบอยู่ในช่วงตรวจเอกสาร ผู้สมัครจะเห็นผลหลังประกาศผล</p>
      {error !== null && <Notice kind="error">{errorText(error)}</Notice>}
      <div className="actions">
        {(['ADMIT', 'REJECT'] as const).map((r) => (
          <button key={r} type="button" className={app.result === r ? 'primary' : ''} aria-pressed={app.result === r} onClick={() => set(r)} disabled={busy}>
            {RESULT_LABEL[r]}
          </button>
        ))}
      </div>
      {outcome && (
        <Notice kind={outcome.overCapacity ? 'warn' : 'success'}>
          บันทึกผล “{RESULT_LABEL[outcome.result]}” แล้ว · รับแล้ว {formatNumber(outcome.admittedCount)} / {formatNumber(outcome.seats)} ที่นั่ง
          {outcome.overCapacity && <> — เกินจำนวนที่นั่งแล้ว (ยังบันทึกได้ กรุณาตรวจสอบ)</>}
        </Notice>
      )}
    </section>
  );
}
