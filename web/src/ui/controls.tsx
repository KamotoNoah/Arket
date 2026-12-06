import {
  cloneElement,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type ButtonHTMLAttributes,
  type ReactNode,
  type ReactElement,
  type Ref,
} from "react";
import { ChevronDown, CircleHelp, X } from "lucide-react";

export function positionPopover(button:HTMLElement|null,content:HTMLElement|null,above=false){
 if(!button||!content?.matches(":popover-open"))return;
 const anchor=button.getBoundingClientRect(),box=content.getBoundingClientRect();
 content.style.left=`${Math.max(16,Math.min(innerWidth-box.width-16,(above?anchor.left+(anchor.width-box.width)/2:anchor.right-box.width)))}px`;
 content.style.top=`${Math.max(16,above&&anchor.top>=box.height+16?anchor.top-box.height:Math.min(innerHeight-box.height-16,anchor.bottom+8))}px`;
}

// Native popovers escape dialog/scroll clipping and own outside-click dismissal.
// Help contains text only: decisions and actions stay in the surrounding screen.
export function HelpTip({ label, children, triggerText }: { label: string; children: ReactNode; triggerText?: string }) {
  const id = useId(), trigger = useRef<HTMLButtonElement>(null),
    content = useRef<HTMLSpanElement>(null), pinned = useRef(false);
  const [open, setOpen] = useState(false);
  function close() {
    pinned.current = false;
    content.current?.hidePopover();
  }
  function position() {
    const button = trigger.current, tip = content.current;
    if (!button || !tip?.matches(":popover-open")) return;
    if (!button.getClientRects().length) { close(); return; }
    const anchor=button.getBoundingClientRect();
    if(anchor.bottom<0||anchor.top>innerHeight){close();return;}
    positionPopover(button,tip,true);
  }
  function show() {
    content.current?.showPopover();
    position();
  }
  useLayoutEffect(() => {
    if (!open) return;
    position();
    window.addEventListener("resize", position);
    window.addEventListener("scroll", position, true);
    return () => {
      window.removeEventListener("resize", position);
      window.removeEventListener("scroll", position, true);
    };
  }, [open]);
  useLayoutEffect(() => {
    if (open && !trigger.current?.getClientRects().length) close();
  });
  return <span className="help-tip" onPointerLeave={event => {
    if (!(event.relatedTarget instanceof Node && event.currentTarget.contains(event.relatedTarget)) && !pinned.current && document.activeElement !== trigger.current) close();
  }}>
    <button ref={trigger} type="button" className="help-trigger" aria-label={triggerText?`${triggerText}. About ${label}`:`About ${label}`}
      aria-describedby={open ? id : undefined} aria-expanded={open}
      onPointerEnter={event => { if (event.pointerType === "mouse") show(); }}
      onFocus={show} onBlur={close}
      onClick={() => { if (pinned.current) close(); else { pinned.current = true; show(); } }}
      onKeyDown={event => { if (event.key === "Escape" && content.current?.matches(":popover-open")) { event.preventDefault(); event.stopPropagation(); close(); } }}>
      {triggerText && <span>{triggerText}</span>}
      <CircleHelp aria-hidden="true" />
    </button>
    <span ref={content} id={id} className="help-content" popover="auto" role="tooltip"
      onToggle={event => { const visible = event.newState === "open"; setOpen(visible); if (!visible) pinned.current = false; }}>
      {children}
    </span>
  </span>;
}

export function Button({
  variant = "secondary",
  className = "",
  ...props
}: ButtonHTMLAttributes<HTMLButtonElement> & {
  variant?: "primary" | "secondary" | "quiet" | "danger";
  ref?: Ref<HTMLButtonElement>;
}) {
  return (
    <button
      type="button"
      {...props}
      className={`button button-${variant} ${className}`}
    />
  );
}

export function Field({
  label,
  hint,
  help,
  children,
}: {
  label: string;
  hint?: ReactNode;
  help?: string;
  children: ReactElement<{ id?: string; "aria-describedby"?: string }>;
}) {
  const generatedID = useId(), hintID = useId();
  const controlID = children.props.id ?? generatedID;
  return (
    <div className="form-field">
      <div className="field-label"><label htmlFor={controlID}>{label}</label>{help && <HelpTip label={label}>{help}</HelpTip>}</div>
      {cloneElement(children, {
        id: controlID,
        ...(hint ? {
          "aria-describedby": [children.props["aria-describedby"], hintID].filter(Boolean).join(" "),
        } : {}),
      })}
      {hint && <small id={hintID}>{hint}</small>}
    </div>
  );
}

export function Notice({
  children,
  tone = "neutral",
  title,
  role,
}: {
  children: ReactNode;
  tone?: "neutral" | "positive" | "caution" | "danger";
  title?: string;
  role?: "status" | "alert";
}) {
  return (
    <div
      className={`feedback feedback-${tone}`}
      role={role ?? (tone === "danger" ? "alert" : "status")}
    >
      {title && <strong>{title}</strong>}
      <div>{children}</div>
    </div>
  );
}

export function Section({
  title,
  description,
  children,
  actions,
  label,
  help,
}: {
  title: string;
  description?: ReactNode;
  children: ReactNode;
  actions?: ReactNode;
  label?: string;
  help?: string;
}) {
  return (
    <section className="settings-section" aria-label={label ?? title}>
      <header>
        <div>
          <div className="help-label"><h2>{title}</h2>{help && <HelpTip label={title}>{help}</HelpTip>}</div>
          {description && <p>{description}</p>}
        </div>
        {actions}
      </header>
      <div className="section-fields">{children}</div>
    </section>
  );
}

// Native details owns expansion and keyboard behavior. Keep layout changes
// immediate so a growing panel cannot push a newly focused control out of view.
export function Disclosure({
  title,
  children,
}: {
  title: ReactNode;
  children: ReactNode;
}) {
  return (
    <details className="disclosure">
      <summary>
        {title}
        <ChevronDown aria-hidden="true" />
      </summary>
      <div className="disclosure-content">{children}</div>
    </details>
  );
}

// Animate the complete surface, not its contents inside a stationary border.
// Native close/unmount is immediate: no exit animation retains secret DOM.
export function Dialog({
  open,
  onClose,
  title,
  description,
  children,
  focusSelector,
  footer,
}: {
  open: boolean;
  onClose: () => void;
  title: string;
  description?: ReactNode;
  children: ReactNode;
  focusSelector?: string;
  footer?: ReactNode;
}) {
  const element = useRef<HTMLDialogElement>(null),
    origin = useRef<HTMLElement>(null),
    id = useId();
  function closeDialog(){
    const dialog=element.current;
    if(!dialog?.open)return;
    dialog.close();
    const opener=origin.current;
    const target=opener?.isConnected&&opener.getClientRects().length>0&&!opener.matches(":disabled")?
      opener:document.querySelector<HTMLElement>("main");
    target?.focus({preventScroll:true});
  }
  useLayoutEffect(() => {
    const dialog = element.current;
    if (!dialog) return;
    if (open && !dialog.open) {
      origin.current =
        document.activeElement instanceof HTMLElement
          ? document.activeElement
          : null;
      dialog.showModal();
      const target = focusSelector
        ? dialog.querySelector<HTMLElement>(focusSelector)
        : [
            ...dialog.querySelectorAll<HTMLElement>(
              "input:not([disabled]),select:not([disabled]),textarea:not([disabled])",
            ),
          ].find((control) => control.getClientRects().length > 0);
      (
        target ?? dialog.querySelector<HTMLElement>("[data-dialog-heading]")
      )?.focus({ preventScroll: true });
    } else if (!open && dialog.open) {
      // An in-flight command may disable/remove the opener. Restore a useful
      // location now rather than stealing focus when that command later ends.
      closeDialog();
    }
  }, [open, focusSelector]);
  useLayoutEffect(
    () => () => {
      closeDialog();
    },
    [],
  );
  return (
    <dialog
      ref={element}
      className="dialog"
      aria-labelledby={id}
      aria-describedby={description ? `${id}-description` : undefined}
      onCancel={(event) => {
        event.preventDefault();
        event.stopPropagation();
        onClose();
      }}
      onClick={(event) => {
        if (event.target === element.current) onClose();
      }}
    >
      <div className="dialog-heading">
        <div>
          <h2 id={id} tabIndex={-1} data-dialog-heading>
            {title}
          </h2>
          {description && <p id={`${id}-description`}>{description}</p>}
        </div>
        <Button
          variant="quiet"
          className="icon-button"
          aria-label={`Close ${title}`}
          onClick={onClose}
        >
          <X aria-hidden="true" />
        </Button>
      </div>
      <div className="dialog-body">{open ? children : null}</div>
      {open && footer && <div className="dialog-footer">{footer}</div>}
    </dialog>
  );
}

export function Tabs<T extends string>({
  label,
  value,
  items,
  onChange,
}: {
  label: string;
  value: T;
  items: readonly { value: T; label: string }[];
  onChange: (value: T) => void;
}) {
  return (
    <div
      className="tabs"
      role="tablist"
      aria-label={label}
      onKeyDown={(event) => {
        const delta =
          event.key === "ArrowRight" ? 1 : event.key === "ArrowLeft" ? -1 : 0;
        if (!delta) return;
        event.preventDefault();
        const next =
          items[
            (items.findIndex((item) => item.value === value) +
              delta +
              items.length) %
              items.length
          ];
        onChange(next.value);
        event.currentTarget
          .querySelectorAll<HTMLButtonElement>("button")
          [items.indexOf(next)]?.focus();
      }}
    >
      <span aria-hidden="true" className="tab-selection" style={{
        width: `${100 / items.length}%`,
        transform: `translateX(${items.findIndex((item) => item.value === value) * 100}%)`,
      }} />
      {items.map((item) => (
        <button
          type="button"
          role="tab"
          key={item.value}
          aria-selected={value === item.value}
          tabIndex={value === item.value ? 0 : -1}
          onClick={() => onChange(item.value)}
        >
          <span>{item.label}</span>
        </button>
      ))}
    </div>
  );
}

export function Empty({
  title,
  children,
  action,
}: {
  title: string;
  children: ReactNode;
  action?: ReactNode;
}) {
  return (
    <div className="empty-state">
      <h2>{title}</h2>
      <p>{children}</p>
      {action}
    </div>
  );
}
