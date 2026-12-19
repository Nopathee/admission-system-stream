import { useEffect, useState } from 'react';
import { Link } from 'react-router';
import { api, type Application, type Round } from '../api';
import { STATUS_LABEL, errorText, formatDateTime } from '../text';
import { ConfirmDialog } from '../components/ConfirmDialog';
import { Loading, Notice } from '../components/ui';

type Action = 'confirm' | 'forfeit';

const DIALOG: Record<Action, { title: string; body: string; ok: string; danger: boolean }> = {
  confirm: {
    title: 'ยืนยันสิทธิ์เข้าศึกษา',
    body: 'เมื่อยืนยันสิทธิ์แล้วจะเปลี่ยนแปลงไม่ได้ ต้องการยืนยันสิทธิ์หรือไม่',
    ok: 'ยืนยันสิทธิ์',
    danger: false,
  },
  forfeit: {
    title: 'สละสิทธิ์เข้าศึกษา',
    body: 'เมื่อสละสิทธิ์แล้วจะยกเลิกไม่ได้ ต้องการสละสิทธิ์หรือไม่',
    ok: 'สละสิทธิ์',
    danger: true,
  },
};

export function ResultPage() {
  const [data, setData] = useState<{ app: Application | null; round: Round | null } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [pending, setPending] = useState<Action | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    let live = true;
    Promise.all([api.myApplication(), api.currentRound()])
      .then(([app, round]) => live && setData({ app, round }))
      .catch((e: unknown) => live && setError(errorText(e)));
    return () => {
      live = false;
    };
  }, []);

  async function run(action: Action) {
    if (!data?.app) return;
    setBusy(true);
    setError(null);
    try {
      const app = action === 'confirm' ? await api.confirm(data.app.id) : await api.forfeit(data.app.id);
      setData({ ...data, app });
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(false);
      setPending(null);
    }
  }

  if (!data) return error ? <Notice kind="error">{error}</Notice> : <Loading />;
  const { app, round } = data;

  return (
    <section className="card narrow center">
      <h1>ผลการคัดเลือก</h1>
      {error && <Notice kind="error">{error}</Notice>}
      {!app && <Notice>คุณยังไม่มีใบสมัครในรอบนี้</Notice>}
      {app && !app.result && (
        <>
          <Notice>ยังไม่ประกาศผล{round ? ` (กำหนดประกาศผล ${formatDateTime(round.announceAt)})` : ''}</Notice>
          <div className="actions">
            <Link className="button" to="/status">ดูสถานะใบสมัคร</Link>
          </div>
        </>
      )}
      {app?.result && (
        <>
          <p className="muted">
            เลขที่ใบสมัคร {app.code}
            {app.program && ` · ${app.program.name}`}
          </p>
          <p className={`result ${app.result === 'ADMIT' ? 'result-admit' : 'result-reject'}`}>
            {app.result === 'ADMIT' ? 'ผ่านการคัดเลือก' : 'ไม่ผ่านการคัดเลือก'}
          </p>
          {app.status !== 'ADMITTED' && app.status !== 'REJECTED' && <p>สถานะ: {STATUS_LABEL[app.status]}</p>}
          {app.status === 'ADMITTED' && (
            <>
              {round && <p>กรุณายืนยันหรือสละสิทธิ์ภายใน {formatDateTime(round.confirmDeadline)}</p>}
              <div className="actions">
                <button type="button" className="primary" disabled={busy} onClick={() => setPending('confirm')}>
                  ยืนยันสิทธิ์
                </button>
                <button type="button" className="danger" disabled={busy} onClick={() => setPending('forfeit')}>
                  สละสิทธิ์
                </button>
              </div>
            </>
          )}
        </>
      )}
      {pending && (
        <ConfirmDialog
          title={DIALOG[pending].title}
          okLabel={DIALOG[pending].ok}
          danger={DIALOG[pending].danger}
          busy={busy}
          onCancel={() => setPending(null)}
          onConfirm={() => void run(pending)}
        >
          {DIALOG[pending].body}
        </ConfirmDialog>
      )}
    </section>
  );
}
