import { useState, type FormEvent, type ReactNode } from 'react';
import { api } from '../api';
import { Loading, Notice, Pager } from '../components/ui';
import { useLoad } from '../hooks';
import { errorText, formatDateTime, formatNumber } from '../text';

const POLL_MS = 3_000;
/** A 6-digit run not touching other digits (an OTP code). */
const OTP = /(?<!\d)\d{6}(?!\d)/g;

/** Splits text into strings and <mark> nodes for OTP codes — React escapes all of it (no raw HTML). */
export function highlightOtp(text: string): ReactNode[] {
  const out: ReactNode[] = [];
  let last = 0;
  for (const m of text.matchAll(OTP)) {
    const i = m.index ?? 0;
    if (i > last) out.push(text.slice(last, i));
    out.push(
      <mark key={i} className="otp">
        {m[0]}
      </mark>,
    );
    last = i + m[0].length;
  }
  if (last < text.length) out.push(text.slice(last));
  return out;
}

/** Simulated mailbox: every email the system "sends". Refreshes every 3 s while the tab is visible. */
export function InboxPage() {
  const [draft, setDraft] = useState('');
  const [to, setTo] = useState('');
  const [page, setPage] = useState(1);
  const inbox = useLoad(() => api.inbox({ to, page }), [to, page], POLL_MS);

  function filter(e: FormEvent) {
    e.preventDefault();
    setTo(draft.trim());
    setPage(1);
  }

  return (
    <>
      <h1>กล่องจดหมายจำลอง</h1>
      <p className="muted small">ทุกอีเมลที่ระบบส่งจะมาอยู่ที่นี่ รีเฟรชอัตโนมัติทุก 3 วินาที</p>
      <form className="filters" onSubmit={filter}>
        <label className="field grow">
          <span className="field-label">ผู้รับ</span>
          <input type="email" value={draft} onChange={(e) => setDraft(e.target.value)} placeholder="อีเมลผู้รับ (เว้นว่างเพื่อดูทั้งหมด)" />
        </label>
        <div className="actions">
          <button type="submit">กรอง</button>
        </div>
      </form>
      {inbox.error !== null && <Notice kind="error">{errorText(inbox.error)}</Notice>}
      {!inbox.data && inbox.error === null && <Loading />}
      {inbox.data && (
        <>
          <p className="muted small">ทั้งหมด {formatNumber(inbox.data.total)} ฉบับ</p>
          {inbox.data.items.length === 0 && <p className="muted">ยังไม่มีอีเมล</p>}
          <ul className="mails">
            {inbox.data.items.map((m) => (
              <li key={m.id} className="card mail">
                <div className="mail-head">
                  <strong>{m.subject}</strong>
                  <span className="muted small">{formatDateTime(m.createdAt)}</span>
                </div>
                <div className="muted small">ถึง {m.to}</div>
                <div className="pre mail-body">{highlightOtp(m.body)}</div>
              </li>
            ))}
          </ul>
          <Pager page={inbox.data.page} pageSize={inbox.data.pageSize} total={inbox.data.total} onPage={setPage} />
        </>
      )}
    </>
  );
}
