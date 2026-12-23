import { useEffect, useRef, type ReactNode } from 'react';

/** Modal confirm dialog on the native <dialog> element (focus trap and Esc handled by the browser). */
export function ConfirmDialog(props: {
  title: string;
  okLabel: string;
  danger?: boolean;
  busy?: boolean;
  /** Disables the confirm button (e.g. a required reason is still empty). */
  okDisabled?: boolean;
  onConfirm: () => void;
  onCancel: () => void;
  children: ReactNode;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  const onCancel = useRef(props.onCancel);
  onCancel.current = props.onCancel;

  useEffect(() => {
    const d = ref.current;
    if (!d) return;
    if (!d.open) d.showModal();
    const cancel = (e: Event) => {
      e.preventDefault();
      onCancel.current();
    };
    d.addEventListener('cancel', cancel);
    return () => {
      d.removeEventListener('cancel', cancel);
      if (d.open) d.close();
    };
  }, []);

  return (
    <dialog ref={ref} className="dialog" aria-labelledby="dialog-title">
      <h2 id="dialog-title">{props.title}</h2>
      <div>{props.children}</div>
      <div className="actions">
        <button type="button" onClick={props.onCancel} disabled={props.busy}>
          ยกเลิก
        </button>
        <button
          type="button"
          className={props.danger ? 'danger' : 'primary'}
          onClick={props.onConfirm}
          disabled={props.busy || props.okDisabled}
        >
          {props.busy ? 'กำลังดำเนินการ…' : props.okLabel}
        </button>
      </div>
    </dialog>
  );
}
