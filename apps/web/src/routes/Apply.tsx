import { useEffect, useState, type ChangeEvent } from 'react';
import { Link, Navigate, useNavigate } from 'react-router';
import { applicationInputSchema, formatBaht, type ApplicationInput } from '@adm/shared';
import { api, isEditable, type Application, type DocumentKind, type Program, type Round } from '../api';
import { errorText } from '../text';
import { Field, Loading, Notice } from '../components/ui';
import { editableApplication, programLocked } from '../logic';

const STEPS = ['ข้อมูลส่วนตัว', 'เลือกสาขา', 'แนบเอกสาร'] as const;

const MAX_FILE_BYTES = 5 * 1024 * 1024;
const DOCS: { kind: DocumentKind; label: string; accept: string; types: string[]; typesText: string }[] = [
  { kind: 'PHOTO', label: 'รูปถ่าย', accept: 'image/jpeg,image/png', types: ['image/jpeg', 'image/png'], typesText: 'JPG หรือ PNG' },
  {
    kind: 'TRANSCRIPT',
    label: 'ใบแสดงผลการเรียน',
    accept: 'image/jpeg,image/png,application/pdf',
    types: ['image/jpeg', 'image/png', 'application/pdf'],
    typesText: 'JPG, PNG หรือ PDF',
  },
];

type Form = { firstName: string; lastName: string; nationalId: string; phone: string; programId: string };
type FieldErrors = Partial<Record<keyof Form, string>>;

const FIELD_ERROR: Record<keyof Form, string> = {
  firstName: 'กรุณากรอกชื่อ',
  lastName: 'กรุณากรอกนามสกุล',
  nationalId: 'เลขบัตรประชาชนไม่ถูกต้อง',
  phone: 'เบอร์โทรศัพท์ต้องเป็นตัวเลข 10 หลัก ขึ้นต้นด้วย 0',
  programId: 'กรุณาเลือกสาขา',
};

function fromApp(app: Application | null): Form {
  return {
    firstName: app?.firstName ?? '',
    lastName: app?.lastName ?? '',
    nationalId: '', // never returned in full; blank = keep the stored one
    phone: app?.phone ?? '',
    programId: app?.program?.id ?? '',
  };
}

/** Validates the given fields with the shared schema. nationalId may be blank when a draft already stores one. */
function validate(form: Form, fields: (keyof Form)[], hasStoredId: boolean): FieldErrors {
  const errors: FieldErrors = {};
  const shape = applicationInputSchema.shape;
  for (const f of fields) {
    const v = f === 'nationalId' ? form.nationalId.replace(/[\s-]/g, '') : form[f].trim();
    if (f === 'nationalId' && v === '' && hasStoredId) continue;
    if (!shape[f].safeParse(v).success) errors[f] = FIELD_ERROR[f];
  }
  return errors;
}

export function ApplyPage() {
  const [loaded, setLoaded] = useState<{ round: Round | null; programs: Program[] } | null>(null);
  const [app, setApp] = useState<Application | null>(null);
  const [form, setForm] = useState<Form>(fromApp(null));
  const [step, setStep] = useState(0);
  const [errors, setErrors] = useState<FieldErrors>({});
  const [message, setMessage] = useState<{ kind: 'error' | 'success'; text: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const [uploading, setUploading] = useState<DocumentKind | null>(null);
  const [loadError, setLoadError] = useState<unknown>(null);
  const navigate = useNavigate();

  useEffect(() => {
    let live = true;
    Promise.all([api.currentRound(), api.programs(), api.myApplication()])
      .then(([round, programs, mine]) => {
        if (!live) return;
        const current = editableApplication(mine, round);
        setLoaded({ round, programs });
        setApp(current);
        setForm(fromApp(current));
      })
      .catch((e: unknown) => live && setLoadError(e));
    return () => {
      live = false;
    };
  }, []);

  if (loadError) return <Notice kind="error">{errorText(loadError)}</Notice>;
  if (!loaded) return <Loading />;
  if (app && !isEditable(app.status)) return <Navigate to="/status" replace />;
  if (!app && loaded.round?.phase !== 'OPEN') {
    return (
      <section className="card">
        <h1>ใบสมัคร</h1>
        <Notice>ขณะนี้ไม่เปิดรับสมัคร</Notice>
      </section>
    );
  }

  const hasStoredId = !!app?.nationalIdMasked;
  const locked = programLocked(app);
  const set = (k: keyof Form) => (e: ChangeEvent<HTMLInputElement>) => setForm((f) => ({ ...f, [k]: e.target.value }));

  /** Creates the draft (POST) or saves changes (PATCH). Returns the saved application, or null on failure. */
  async function saveDraft(): Promise<Application | null> {
    setMessage(null);
    const fields: (keyof Form)[] = ['firstName', 'lastName', 'nationalId', 'phone', 'programId'];
    const errs = validate(form, fields, hasStoredId);
    setErrors(errs);
    if (Object.keys(errs).length > 0) {
      if (errs.firstName || errs.lastName || errs.nationalId || errs.phone) setStep(0);
      else setStep(1);
      setMessage({ kind: 'error', text: 'กรุณากรอกข้อมูลให้ครบถ้วนก่อนบันทึก' });
      return null;
    }
    const nationalId = form.nationalId.replace(/[\s-]/g, '');
    const person = { firstName: form.firstName.trim(), lastName: form.lastName.trim(), phone: form.phone.trim() };
    setBusy(true);
    try {
      let saved: Application;
      if (app) {
        // The program is fixed after the first submit (api: PROGRAM_LOCKED): don't send it back then.
        const fields: Partial<ApplicationInput> = locked ? person : { ...person, programId: form.programId };
        const patch: Partial<ApplicationInput> = nationalId ? { ...fields, nationalId } : fields;
        saved = await api.updateApplication(app.id, patch);
      } else {
        saved = await api.createApplication({ ...person, programId: form.programId, nationalId });
      }
      setApp(saved);
      setForm(fromApp(saved));
      setMessage({ kind: 'success', text: 'บันทึกร่างแล้ว' });
      return saved;
    } catch (e) {
      setMessage({ kind: 'error', text: errorText(e) });
      return null;
    } finally {
      setBusy(false);
    }
  }

  function next() {
    setMessage(null);
    if (step === 0) {
      const errs = validate(form, ['firstName', 'lastName', 'nationalId', 'phone'], hasStoredId);
      setErrors(errs);
      if (Object.keys(errs).length === 0) setStep(1);
    } else if (step === 1) {
      void saveDraft().then((saved) => saved && setStep(2));
    }
  }

  async function upload(kind: DocumentKind, e: ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file || !app) return;
    setMessage(null);
    const spec = DOCS.find((d) => d.kind === kind)!;
    if (!spec.types.includes(file.type)) {
      setMessage({ kind: 'error', text: `${spec.label}: รองรับเฉพาะไฟล์ ${spec.typesText}` });
      return;
    }
    if (file.size > MAX_FILE_BYTES) {
      setMessage({ kind: 'error', text: `${spec.label}: ไฟล์ใหญ่เกิน 5 MB` });
      return;
    }
    setUploading(kind);
    try {
      const doc = await api.uploadDocument(app.id, kind, file);
      setApp((a) => (a ? { ...a, documents: [...a.documents.filter((d) => d.kind !== kind), doc] } : a));
      setMessage({ kind: 'success', text: `อัปโหลด${spec.label}แล้ว` });
    } catch (err) {
      setMessage({ kind: 'error', text: `${spec.label}: ${errorText(err)}` });
    } finally {
      setUploading(null);
    }
  }

  async function submit() {
    if (!app) return;
    setMessage(null);
    setBusy(true);
    try {
      const updated = await api.submit(app.id);
      navigate(updated.status === 'PENDING_PAYMENT' ? '/pay' : '/status');
    } catch (e) {
      setMessage({ kind: 'error', text: errorText(e) });
    } finally {
      setBusy(false);
    }
  }

  const docsComplete = DOCS.every((d) => app?.documents.some((x) => x.kind === d.kind));
  const selectedProgram = loaded.programs.find((p) => p.id === form.programId);

  return (
    <section className="card">
      <h1>ใบสมัคร</h1>
      {loaded.round && <p className="muted">{loaded.round.name}</p>}
      {app?.status === 'RETURNED' && (
        <Notice kind="warn">
          <strong>เจ้าหน้าที่ส่งใบสมัครกลับให้แก้ไข</strong>
          {app.returnComment && <p className="pre">{app.returnComment}</p>}
        </Notice>
      )}

      <ol className="stepper" aria-label="ขั้นตอน">
        {STEPS.map((label, i) => (
          <li key={label} className={i === step ? 'current' : i < step ? 'done' : ''} aria-current={i === step ? 'step' : undefined}>
            <span className="num">{i + 1}</span>
            <span>{label}</span>
          </li>
        ))}
      </ol>

      {message && <Notice kind={message.kind}>{message.text}</Notice>}

      {step === 0 && (
        <div className="grid">
          <Field label="ชื่อ" error={errors.firstName}>
            <input autoComplete="given-name" value={form.firstName} onChange={set('firstName')} maxLength={100} />
          </Field>
          <Field label="นามสกุล" error={errors.lastName}>
            <input autoComplete="family-name" value={form.lastName} onChange={set('lastName')} maxLength={100} />
          </Field>
          <Field
            label="เลขบัตรประชาชน"
            error={errors.nationalId}
            hint={hasStoredId ? `บันทึกไว้แล้ว: ${app?.nationalIdMasked} (เว้นว่างไว้หากไม่ต้องการเปลี่ยน)` : '13 หลัก'}
          >
            <input inputMode="numeric" autoComplete="off" value={form.nationalId} onChange={set('nationalId')} maxLength={17} />
          </Field>
          <Field label="เบอร์โทรศัพท์" error={errors.phone} hint="ตัวเลข 10 หลัก เช่น 08xxxxxxxx">
            <input type="tel" inputMode="numeric" autoComplete="tel" value={form.phone} onChange={set('phone')} maxLength={10} />
          </Field>
        </div>
      )}

      {step === 1 && (
        <fieldset className="programs" disabled={locked}>
          <legend>เลือกสาขาที่ต้องการสมัคร</legend>
          {locked && <Notice>เปลี่ยนสาขาไม่ได้หลังส่งใบสมัครแล้ว</Notice>}
          {errors.programId && <span className="field-error">{errors.programId}</span>}
          {loaded.programs.length === 0 && <p className="muted">ยังไม่มีสาขาที่เปิดรับสมัคร</p>}
          {locked && app?.program && !selectedProgram && (
            <p>
              {app.program.name} <span className="muted">{app.program.faculty}</span>
            </p>
          )}
          {loaded.programs.map((p) => (
            <label key={p.id} className={`program ${form.programId === p.id ? 'selected' : ''}`}>
              <input
                type="radio"
                name="program"
                value={p.id}
                checked={form.programId === p.id}
                disabled={locked}
                onChange={() => setForm((f) => ({ ...f, programId: p.id }))}
              />
              <span className="program-body">
                <span className="program-name">{p.name}</span>
                <span className="muted">{p.faculty}</span>
              </span>
              <span className="fee">ค่าสมัคร {formatBaht(p.feeSatang)} บาท</span>
            </label>
          ))}
        </fieldset>
      )}

      {step === 2 && app && (
        <div>
          <p className="muted">
            ไฟล์ละไม่เกิน 5 MB · สาขา: {app.program?.name ?? '-'}
            {selectedProgram && ` · ค่าสมัคร ${formatBaht(selectedProgram.feeSatang)} บาท`}
          </p>
          <ul className="docs">
            {DOCS.map((d) => {
              const doc = app.documents.find((x) => x.kind === d.kind);
              return (
                <li key={d.kind} className="doc">
                  <div>
                    <strong>{d.label}</strong>
                    <div className="muted">{d.typesText}</div>
                    <div className={doc ? 'ok' : 'muted'}>{doc ? 'แนบแล้ว' : 'ยังไม่ได้แนบ'}</div>
                  </div>
                  <label className="button">
                    {uploading === d.kind ? 'กำลังอัปโหลด…' : doc ? 'เปลี่ยนไฟล์' : 'เลือกไฟล์'}
                    <input type="file" accept={d.accept} hidden disabled={uploading !== null} onChange={(e) => void upload(d.kind, e)} />
                  </label>
                </li>
              );
            })}
          </ul>
        </div>
      )}

      <div className="actions">
        {step > 0 && (
          <button type="button" onClick={() => setStep(step - 1)} disabled={busy}>
            ย้อนกลับ
          </button>
        )}
        {step < 2 && (
          <button type="button" onClick={() => void saveDraft()} disabled={busy}>
            บันทึกร่าง
          </button>
        )}
        {step < 2 && (
          <button type="button" className="primary" onClick={next} disabled={busy}>
            ถัดไป
          </button>
        )}
        {step === 2 && (
          <button type="button" className="primary" onClick={() => void submit()} disabled={busy || uploading !== null || !docsComplete}>
            {busy ? 'กำลังส่ง…' : app?.status === 'RETURNED' ? 'ส่งใบสมัครอีกครั้ง' : 'ส่งใบสมัคร'}
          </button>
        )}
      </div>
      {step === 2 && !docsComplete && <p className="muted">แนบเอกสารให้ครบก่อนส่งใบสมัคร</p>}
      {app && (
        <p className="muted small">
          เลขที่ใบสมัคร {app.code} · <Link to="/status">ดูสถานะใบสมัคร</Link>
        </p>
      )}
    </section>
  );
}
