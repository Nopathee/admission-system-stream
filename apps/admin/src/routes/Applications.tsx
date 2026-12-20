import { Link, useSearchParams } from 'react-router';
import type { ApplicationStatus } from '@adm/shared';
import { api } from '../api';
import { useMe } from '../components/Layout';
import { Field, Loading, Notice, Pager, StatusBadge } from '../components/ui';
import { useLoad } from '../hooks';
import { PHASE_LABEL, RESULT_LABEL, STATUS_LABEL, errorText, formatDateTime, formatNumber } from '../text';

/** Program id → name. Reviewers cannot list /programs (admin-only), so names come from the dashboard counts, which list every program. */
async function programNames(): Promise<Map<string, string>> {
  const live = await api.live();
  return new Map(live.revenueByProgram.map((p) => [p.programId, p.name]));
}

export function ApplicationsPage() {
  const me = useMe();
  const [params, setParams] = useSearchParams();
  const status = params.get('status') ?? '';
  const programId = params.get('programId') ?? '';
  const roundId = params.get('roundId') ?? '';
  const page = Math.max(1, Number(params.get('page')) || 1);

  const list = useLoad(() => api.applications({ status, programId, roundId, page }), [status, programId, roundId, page]);
  const programs = useLoad(programNames, []);
  const rounds = useLoad(() => (me.role === 'admin' ? api.rounds() : Promise.resolve([])), [me.role]);

  function setFilter(key: string, value: string) {
    const next = new URLSearchParams(params);
    if (value) next.set(key, value);
    else next.delete(key);
    next.delete('page');
    setParams(next);
  }
  function setPage(p: number) {
    const next = new URLSearchParams(params);
    next.set('page', String(p));
    setParams(next);
  }

  const names = programs.data ?? new Map<string, string>();

  return (
    <>
      <h1>ใบสมัคร</h1>
      <div className="filters">
        <Field label="สถานะ">
          <select value={status} onChange={(e) => setFilter('status', e.target.value)}>
            <option value="">ทั้งหมด</option>
            {(Object.keys(STATUS_LABEL) as ApplicationStatus[]).map((s) => (
              <option key={s} value={s}>
                {STATUS_LABEL[s]}
              </option>
            ))}
          </select>
        </Field>
        <Field label="สาขา">
          <select value={programId} onChange={(e) => setFilter('programId', e.target.value)}>
            <option value="">ทั้งหมด</option>
            {[...names].map(([id, name]) => (
              <option key={id} value={id}>
                {name}
              </option>
            ))}
          </select>
        </Field>
        {me.role === 'admin' && (
          <Field label="รอบ">
            <select value={roundId} onChange={(e) => setFilter('roundId', e.target.value)}>
              <option value="">ทั้งหมด</option>
              {(rounds.data ?? []).map((r) => (
                <option key={r.id} value={r.id}>
                  {r.name} ({PHASE_LABEL[r.phase]})
                </option>
              ))}
            </select>
          </Field>
        )}
      </div>

      {list.error !== null && <Notice kind="error">{errorText(list.error)}</Notice>}
      {list.loading && !list.data && <Loading />}
      {list.data && (
        <>
          <p className="muted small">ทั้งหมด {formatNumber(list.data.total)} ใบ</p>
          {list.data.items.length === 0 ? (
            <p className="muted">ไม่พบใบสมัคร</p>
          ) : (
            <div className="table-wrap">
              <table className="table">
                <thead>
                  <tr>
                    <th>เลขที่ใบสมัคร</th>
                    <th>ชื่อ-นามสกุล</th>
                    <th>สาขา</th>
                    <th>สถานะ</th>
                    <th>ผล</th>
                    <th>ส่งใบสมัครเมื่อ</th>
                  </tr>
                </thead>
                <tbody>
                  {list.data.items.map((a) => (
                    <tr key={a.id}>
                      <td>
                        <Link to={`/applications/${encodeURIComponent(a.id)}`}>{a.code}</Link>
                      </td>
                      <td>
                        {a.firstName} {a.lastName}
                      </td>
                      <td>{names.get(a.programId) ?? '–'}</td>
                      <td>
                        <StatusBadge status={a.status} />
                      </td>
                      <td>{a.result ? RESULT_LABEL[a.result] : '–'}</td>
                      <td>{formatDateTime(a.submittedAt)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
          <Pager page={list.data.page} pageSize={list.data.pageSize} total={list.data.total} onPage={setPage} />
        </>
      )}
    </>
  );
}
