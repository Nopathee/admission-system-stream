import { useState, type FormEvent } from 'react';
import { api } from '../api';
import { Loading, Notice, Pager } from '../components/ui';
import { useLoad } from '../hooks';
import { errorText, formatDateTime, formatNumber } from '../text';

const show = (v: unknown) => (v === null || v === undefined ? '' : JSON.stringify(v, null, 1));

export function AuditPage() {
  const [draft, setDraft] = useState('');
  const [entityId, setEntityId] = useState('');
  const [page, setPage] = useState(1);
  const audit = useLoad(() => api.audit({ entityId, page }), [entityId, page]);

  function filter(e: FormEvent) {
    e.preventDefault();
    setEntityId(draft.trim());
    setPage(1);
  }

  return (
    <>
      <div className="page-head">
        <h1>บันทึกการใช้งาน</h1>
        <button type="button" onClick={audit.reload} disabled={audit.loading}>
          รีเฟรช
        </button>
      </div>
      <form className="filters" onSubmit={filter}>
        <label className="field grow">
          <span className="field-label">รหัสรายการ</span>
          <input value={draft} onChange={(e) => setDraft(e.target.value)} placeholder="เช่น รหัสใบสมัครหรือรหัสรอบ (เว้นว่างเพื่อดูทั้งหมด)" />
        </label>
        <div className="actions">
          <button type="submit">กรอง</button>
        </div>
      </form>
      {audit.error !== null && <Notice kind="error">{errorText(audit.error)}</Notice>}
      {!audit.data && audit.error === null && <Loading />}
      {audit.data && (
        <>
          <p className="muted small">ทั้งหมด {formatNumber(audit.data.total)} รายการ</p>
          {audit.data.items.length === 0 ? (
            <p className="muted">ไม่มีรายการ</p>
          ) : (
            <div className="table-wrap">
              <table className="table audit">
                <thead>
                  <tr>
                    <th>เวลา</th>
                    <th>ผู้ทำ</th>
                    <th>การกระทำ</th>
                    <th>รายการ</th>
                    <th>ก่อน</th>
                    <th>หลัง</th>
                  </tr>
                </thead>
                <tbody>
                  {audit.data.items.map((a) => (
                    <tr key={a.id}>
                      <td>{formatDateTime(a.createdAt)}</td>
                      <td>{a.actor}</td>
                      <td>
                        <code>{a.action}</code>
                      </td>
                      <td>
                        {a.entity}
                        <div className="muted small mono">{a.entityId}</div>
                      </td>
                      <td>
                        <pre className="json">{show(a.before)}</pre>
                      </td>
                      <td>
                        <pre className="json">{show(a.after)}</pre>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
          <Pager page={audit.data.page} pageSize={audit.data.pageSize} total={audit.data.total} onPage={setPage} />
        </>
      )}
    </>
  );
}
