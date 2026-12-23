import { useState, type FormEvent } from 'react';
import { formatBaht, nextPhase, programInputSchema, roundInputSchema, type ProgramInput, type RoundInput } from '@adm/shared';
import { api, type AnnounceOutcome, type Program, type ResetOutcome, type Round } from '../api';
import { ConfirmDialog } from '../components/ConfirmDialog';
import { useMe } from '../components/Layout';
import { Field, Loading, Notice } from '../components/ui';
import { useLoad } from '../hooks';
import { PHASE_LABEL, bahtToSatang, errorText, formatDateTime, formatNumber } from '../text';

/* ---------- time helpers: the form edits Bangkok wall-clock time, the api stores ISO instants ---------- */

const BKK_OFFSET_MS = 7 * 60 * 60_000;
/** ISO instant → `YYYY-MM-DDTHH:mm` in Bangkok time (for <input type="datetime-local">). */
const toBkkInput = (iso: string) => new Date(Date.parse(iso) + BKK_OFFSET_MS).toISOString().slice(0, 16);
/** `YYYY-MM-DDTHH:mm` read as Bangkok time → ISO instant; '' when empty/invalid. */
function fromBkkInput(v: string): string {
  const t = Date.parse(`${v}:00+07:00`);
  return Number.isNaN(t) ? '' : new Date(t).toISOString();
}

export function RoundsPage() {
  const me = useMe();
  const rounds = useLoad(() => api.rounds(), []);
  const programs = useLoad(() => api.programs(), []);

  return (
    <>
      <h1>รอบและสาขา</h1>
      <RoundsSection rounds={rounds.data} error={rounds.error} reload={rounds.reload} demoMode={me.demoMode} />
      {me.demoMode && <DemoSection onDone={rounds.reload} />}
      <ProgramsSection programs={programs.data} error={programs.error} reload={programs.reload} />
    </>
  );
}

/* ---------------------------------------------- rounds ---------------------------------------------- */

type RoundAction = { kind: 'announce' | 'advance'; round: Round };

function RoundsSection({ rounds, error, reload, demoMode }: { rounds: Round[] | null; error: unknown; reload: () => void; demoMode: boolean }) {
  const [editing, setEditing] = useState<Round | 'new' | null>(null);
  const [action, setAction] = useState<RoundAction | null>(null);
  const [busy, setBusy] = useState(false);
  const [actionError, setActionError] = useState<unknown>(null);
  const [announced, setAnnounced] = useState<AnnounceOutcome | null>(null);
  const [advanced, setAdvanced] = useState<Round | null>(null);

  async function run() {
    if (!action) return;
    setBusy(true);
    setActionError(null);
    try {
      if (action.kind === 'announce') {
        setAnnounced(await api.announce(action.round.id));
        setAdvanced(null);
      } else {
        setAdvanced(await api.advance(action.round.id));
        setAnnounced(null);
      }
      setAction(null);
      reload();
    } catch (e) {
      setActionError(e);
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className="card">
      <div className="page-head">
        <h2>รอบรับสมัคร</h2>
        <button type="button" onClick={() => setEditing('new')}>
          เพิ่มรอบ
        </button>
      </div>
      {error !== null && <Notice kind="error">{errorText(error)}</Notice>}
      {!rounds && error === null && <Loading />}

      {announced && (
        <Notice kind={announced.verifiedWithoutResult > 0 || announced.emailsFailed > 0 ? 'warn' : 'success'}>
          ประกาศผลรอบ “{announced.round.name}” แล้ว · ผ่าน {formatNumber(announced.admitted)} คน · ไม่ผ่าน {formatNumber(announced.rejected)} คน
          {announced.verifiedWithoutResult > 0 && (
            <div>มีใบที่ตรวจแล้วแต่ยังไม่ได้ใส่ผล {formatNumber(announced.verifiedWithoutResult)} ใบ ซึ่งถูกนับเป็นไม่ผ่าน</div>
          )}
          {announced.emailsFailed > 0 && <div>ส่งอีเมลแจ้งไม่สำเร็จ {formatNumber(announced.emailsFailed)} ฉบับ</div>}
        </Notice>
      )}
      {advanced && (
        <Notice kind="success">
          รอบ “{advanced.name}” อยู่ในเฟส {PHASE_LABEL[advanced.phase]} แล้ว
        </Notice>
      )}

      {rounds && rounds.length === 0 && <p className="muted">ยังไม่มีรอบ</p>}
      {rounds && rounds.length > 0 && (
        <div className="table-wrap">
          <table className="table">
            <thead>
              <tr>
                <th>ชื่อรอบ</th>
                <th>เฟส</th>
                <th>เปิดรับ</th>
                <th>ปิดรับ</th>
                <th>ประกาศผล</th>
                <th>ยืนยันสิทธิ์ภายใน</th>
                <th />
              </tr>
            </thead>
            <tbody>
              {rounds.map((r) => (
                <tr key={r.id}>
                  <td>{r.name}</td>
                  <td>
                    <span className={`badge phase-${r.phase.toLowerCase()}`}>{PHASE_LABEL[r.phase]}</span>
                  </td>
                  <td>{formatDateTime(r.opensAt)}</td>
                  <td>{formatDateTime(r.closesAt)}</td>
                  <td>{formatDateTime(r.announceAt)}</td>
                  <td>{formatDateTime(r.confirmDeadline)}</td>
                  <td>
                    <div className="row-actions">
                      <button type="button" onClick={() => setEditing(r)}>
                        แก้ไข
                      </button>
                      {r.phase === 'REVIEW' && (
                        <button type="button" className="primary" onClick={() => setAction({ kind: 'announce', round: r })}>
                          ประกาศผล
                        </button>
                      )}
                      {demoMode && r.phase !== 'CLOSED' && (
                        <button type="button" onClick={() => setAction({ kind: 'advance', round: r })}>
                          ไปเฟสถัดไป
                        </button>
                      )}
                    </div>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      {editing && (
        <RoundForm
          round={editing === 'new' ? null : editing}
          onCancel={() => setEditing(null)}
          onSaved={() => {
            setEditing(null);
            reload();
          }}
        />
      )}

      {action && (
        <ConfirmDialog
          title={action.kind === 'announce' ? `ประกาศผลรอบ “${action.round.name}”` : `ไปเฟสถัดไป: “${action.round.name}”`}
          okLabel={action.kind === 'announce' ? 'ประกาศผล' : 'ไปเฟสถัดไป'}
          danger
          busy={busy}
          onConfirm={run}
          onCancel={() => {
            setAction(null);
            setActionError(null);
          }}
        >
          {action.kind === 'announce' ? (
            <p>
              ใบที่ตรวจเอกสารแล้วและได้ผล “รับ” จะผ่านการคัดเลือก ใบอื่นที่ส่งแล้วทั้งหมดจะไม่ผ่าน และผู้สมัครทุกคนจะได้รับอีเมลแจ้ง
              ทำแล้วย้อนกลับไม่ได้
            </p>
          ) : (
            <AdvanceText round={action.round} />
          )}
          {actionError !== null && <Notice kind="error">{errorText(actionError)}</Notice>}
        </ConfirmDialog>
      )}
    </section>
  );
}

function AdvanceText({ round }: { round: Round }) {
  if (round.phase === 'CLOSED') return null;
  const to = nextPhase(round.phase);
  return (
    <>
      <p>
        เลื่อนรอบจาก “{PHASE_LABEL[round.phase]}” เป็น “{PHASE_LABEL[to]}” ทันที โดยไม่รอเวลาจริง (โหมดสาธิต) ทำแล้วย้อนกลับไม่ได้
      </p>
      {round.phase === 'REVIEW' && <p>ขั้นนี้คือการประกาศผล: ผู้สมัครทุกคนจะได้รับอีเมลแจ้ง</p>}
      {round.phase === 'ANNOUNCED' && <p>ผู้ที่ผ่านการคัดเลือกแต่ยังไม่ยืนยันสิทธิ์ จะถูกสละสิทธิ์อัตโนมัติทันที</p>}
    </>
  );
}

function RoundForm({ round, onCancel, onSaved }: { round: Round | null; onCancel: () => void; onSaved: () => void }) {
  const [name, setName] = useState(round?.name ?? '');
  const [dates, setDates] = useState({
    opensAt: round ? toBkkInput(round.opensAt) : '',
    closesAt: round ? toBkkInput(round.closesAt) : '',
    announceAt: round ? toBkkInput(round.announceAt) : '',
    confirmDeadline: round ? toBkkInput(round.confirmDeadline) : '',
  });
  const [invalid, setInvalid] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);

  async function submit(e: FormEvent) {
    e.preventDefault();
    const input: RoundInput = {
      name: name.trim(),
      opensAt: fromBkkInput(dates.opensAt),
      closesAt: fromBkkInput(dates.closesAt),
      announceAt: fromBkkInput(dates.announceAt),
      confirmDeadline: fromBkkInput(dates.confirmDeadline),
    };
    if (!roundInputSchema.safeParse(input).success) {
      setInvalid('กรุณากรอกให้ครบ และเรียงเวลา: เปิดรับ < ปิดรับ ≤ ประกาศผล < ยืนยันสิทธิ์ภายใน');
      return;
    }
    setInvalid(null);
    setBusy(true);
    setError(null);
    try {
      if (round) await api.updateRound(round.id, input);
      else await api.createRound(input);
      onSaved();
    } catch (err) {
      setError(err);
    } finally {
      setBusy(false);
    }
  }

  const dateField = (key: keyof typeof dates, label: string) => (
    <Field label={label}>
      <input type="datetime-local" value={dates[key]} onChange={(e) => setDates({ ...dates, [key]: e.target.value })} required />
    </Field>
  );

  return (
    <form className="subform" onSubmit={submit}>
      <h3>{round ? `แก้ไขรอบ “${round.name}”` : 'เพิ่มรอบ'}</h3>
      {!round && <p className="muted small">รอบใหม่จะเริ่มที่เฟส “เปิดรับสมัคร” และเปิดได้เมื่อไม่มีรอบอื่นที่ยังไม่ปิด</p>}
      <Field label="ชื่อรอบ">
        <input value={name} onChange={(e) => setName(e.target.value)} maxLength={200} required />
      </Field>
      <p className="muted small">เวลาประเทศไทย</p>
      <div className="grid">
        {dateField('opensAt', 'เปิดรับ')}
        {dateField('closesAt', 'ปิดรับ')}
        {dateField('announceAt', 'ประกาศผล')}
        {dateField('confirmDeadline', 'ยืนยันสิทธิ์ภายใน')}
      </div>
      {invalid && <Notice kind="error">{invalid}</Notice>}
      {error !== null && <Notice kind="error">{errorText(error)}</Notice>}
      <div className="actions">
        <button type="button" onClick={onCancel} disabled={busy}>
          ยกเลิก
        </button>
        <button type="submit" className="primary" disabled={busy}>
          {busy ? 'กำลังบันทึก…' : 'บันทึก'}
        </button>
      </div>
    </form>
  );
}

/* ----------------------------------------------- demo ----------------------------------------------- */

function DemoSection({ onDone }: { onDone: () => void }) {
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const [outcome, setOutcome] = useState<ResetOutcome | null>(null);

  async function reset() {
    setBusy(true);
    setError(null);
    try {
      setOutcome(await api.demoReset());
      setConfirming(false);
      onDone();
    } catch (e) {
      setError(e);
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className="card demo">
      <h2>โหมดสาธิต</h2>
      <p className="muted small">ปุ่ม “ไปเฟสถัดไป” อยู่ในตารางรอบด้านบน</p>
      {outcome && (
        <Notice kind={outcome.filesRemaining ? 'warn' : 'success'}>
          รีเซ็ตแล้ว เปิดรอบ “{outcome.round.name}” ใหม่ · ลบไฟล์ {formatNumber(outcome.filesDeleted)} ไฟล์
          {outcome.filesRemaining && <div>ยังมีไฟล์เหลืออยู่ กรุณากดรีเซ็ตอีกครั้ง</div>}
        </Notice>
      )}
      <div className="actions">
        <button type="button" className="danger" onClick={() => setConfirming(true)}>
          รีเซ็ตข้อมูล demo
        </button>
      </div>
      {confirming && (
        <ConfirmDialog
          title="รีเซ็ตข้อมูล demo"
          okLabel="รีเซ็ตข้อมูล demo"
          danger
          busy={busy}
          onConfirm={reset}
          onCancel={() => {
            setConfirming(false);
            setError(null);
          }}
        >
          <p>
            ลบผู้สมัคร ใบสมัคร เอกสาร การชำระเงิน อีเมลในกล่องจดหมายจำลอง และการแจ้งเตือนทั้งหมด ปิดรอบที่ยังเปิดอยู่ แล้วเปิดรอบทดสอบใหม่
            ทำแล้วย้อนกลับไม่ได้
          </p>
          {error !== null && <Notice kind="error">{errorText(error)}</Notice>}
        </ConfirmDialog>
      )}
    </section>
  );
}

/* --------------------------------------------- programs --------------------------------------------- */

function ProgramsSection({ programs, error, reload }: { programs: Program[] | null; error: unknown; reload: () => void }) {
  const [editing, setEditing] = useState<Program | 'new' | null>(null);
  return (
    <section className="card">
      <div className="page-head">
        <h2>สาขา</h2>
        <button type="button" onClick={() => setEditing('new')}>
          เพิ่มสาขา
        </button>
      </div>
      {error !== null && <Notice kind="error">{errorText(error)}</Notice>}
      {!programs && error === null && <Loading />}
      {programs && programs.length === 0 && <p className="muted">ยังไม่มีสาขา</p>}
      {programs && programs.length > 0 && (
        <div className="table-wrap">
          <table className="table">
            <thead>
              <tr>
                <th>คณะ</th>
                <th>สาขา</th>
                <th className="num">ค่าสมัคร (บาท)</th>
                <th className="num">ที่นั่ง</th>
                <th>เปิดรับ</th>
                <th />
              </tr>
            </thead>
            <tbody>
              {programs.map((p) => (
                <tr key={p.id}>
                  <td>{p.faculty}</td>
                  <td>{p.name}</td>
                  <td className="num">{formatBaht(p.feeSatang)}</td>
                  <td className="num">{formatNumber(p.seats)}</td>
                  <td>{p.active ? 'เปิด' : 'ปิด'}</td>
                  <td>
                    <button type="button" onClick={() => setEditing(p)}>
                      แก้ไข
                    </button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      {editing && (
        <ProgramForm
          program={editing === 'new' ? null : editing}
          onCancel={() => setEditing(null)}
          onSaved={() => {
            setEditing(null);
            reload();
          }}
        />
      )}
    </section>
  );
}

function ProgramForm({ program, onCancel, onSaved }: { program: Program | null; onCancel: () => void; onSaved: () => void }) {
  const [faculty, setFaculty] = useState(program?.faculty ?? '');
  const [name, setName] = useState(program?.name ?? '');
  const [fee, setFee] = useState(program ? formatBaht(program.feeSatang) : '');
  const [seats, setSeats] = useState(program ? String(program.seats) : '');
  const [active, setActive] = useState(program?.active ?? true);
  const [invalid, setInvalid] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);

  async function submit(e: FormEvent) {
    e.preventDefault();
    const feeSatang = bahtToSatang(fee);
    const input: ProgramInput = { faculty: faculty.trim(), name: name.trim(), feeSatang: feeSatang ?? -1, seats: /^\d+$/.test(seats) ? Number(seats) : -1, active };
    if (feeSatang === null || !programInputSchema.safeParse(input).success) {
      setInvalid('กรุณากรอกให้ครบ ค่าสมัครเป็นบาท (ทศนิยมไม่เกิน 2 ตำแหน่ง) และจำนวนที่นั่งเป็นจำนวนเต็ม');
      return;
    }
    setInvalid(null);
    setBusy(true);
    setError(null);
    try {
      if (program) await api.updateProgram(program.id, input);
      else await api.createProgram(input);
      onSaved();
    } catch (err) {
      setError(err);
    } finally {
      setBusy(false);
    }
  }

  return (
    <form className="subform" onSubmit={submit}>
      <h3>{program ? `แก้ไขสาขา “${program.name}”` : 'เพิ่มสาขา'}</h3>
      <div className="grid">
        <Field label="คณะ">
          <input value={faculty} onChange={(e) => setFaculty(e.target.value)} maxLength={200} required />
        </Field>
        <Field label="สาขา">
          <input value={name} onChange={(e) => setName(e.target.value)} maxLength={200} required />
        </Field>
        <Field label="ค่าสมัคร (บาท)">
          <input value={fee} onChange={(e) => setFee(e.target.value)} inputMode="decimal" required />
        </Field>
        <Field label="จำนวนที่นั่ง">
          <input value={seats} onChange={(e) => setSeats(e.target.value)} inputMode="numeric" required />
        </Field>
      </div>
      <label className="check">
        <input type="checkbox" checked={active} onChange={(e) => setActive(e.target.checked)} /> เปิดรับสมัคร
      </label>
      {invalid && <Notice kind="error">{invalid}</Notice>}
      {error !== null && <Notice kind="error">{errorText(error)}</Notice>}
      <div className="actions">
        <button type="button" onClick={onCancel} disabled={busy}>
          ยกเลิก
        </button>
        <button type="submit" className="primary" disabled={busy}>
          {busy ? 'กำลังบันทึก…' : 'บันทึก'}
        </button>
      </div>
    </form>
  );
}
