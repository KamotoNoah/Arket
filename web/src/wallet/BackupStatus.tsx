import { useEffect, useId, useRef, useState } from "react";
import { Check, Cloud, CloudUpload } from "lucide-react";
import { Button, Disclosure, positionPopover } from "../ui/controls";
import { backupPresentation, type BackupStatus as Status } from "./backup-status";

export function BackupDetails({
  status,
  admitted = true,
  onRetry,
  onDetails,
}: {
  status?: Status;
  admitted?: boolean;
  onRetry: () => void;
  onDetails?: () => void;
}) {
  const view = backupPresentation(status, admitted);
  return (
    <div className="backup-details" data-phase={status?.phase}>
      <h3>{!onDetails&&view.complete&&<Check aria-hidden="true"/>}{onDetails ? "Recovery backups" : view.label}</h3>
      <p>
        {status?.pending
          ? `${status.pending === 1 ? "1 record needs" : status.pending + " records need"} more copies. Arket retries in the background.`
          : status?.phase === "empty"
            ? admitted
              ? "No background recovery records are waiting."
              : "No local backup records found. Account recovery is checked separately."
            : status?.phase === "complete"
              ? "All queued copies are saved."
              : status?.phase === "idle"
                ? "No background copies are queued. This status does not certify stored history."
                : "Backup coverage has not been established."}
      </p>
      {!!status?.batch && (
        <>
          <p className="caption">
            Last checked batch: {status.batch} record{status.batch === 1 ? "" : "s"}. Counts below apply only to this batch.
          </p>
          <dl className="value-list">
            {status.destinations.map((route) => (
              <div key={route.url}>
                <dt>{destinationName(route.url)}</dt>
                <dd>
                  {route.copied} of {status.batch} copied
                  {route.checkedAt && (
                    <small>
                      Latest check{" "}
                      {new Date(route.checkedAt).toLocaleTimeString([], {
                        hour: "2-digit",
                        minute: "2-digit",
                      })}
                    </small>
                  )}
                </dd>
              </div>
            ))}
          </dl>
        </>
      )}
      {!!status?.destinations.length && (
        <Disclosure title="Service addresses">
          {status.destinations.map((route) => (
            <p className="backup-address" key={route.url}>
              {route.url}
            </p>
          ))}
        </Disclosure>
      )}
      <div className="action-row">
        {!!status?.pending && (
          <Button variant="quiet" onClick={onRetry}>
            Retry pending copies
          </Button>
        )}
        {onDetails && (
          <Button variant="quiet" onClick={onDetails}>
            View backup details
          </Button>
        )}
      </div>
    </div>
  );
}

function destinationName(url: string) {
  try {
    const host = new URL(url).hostname;
    if(host.endsWith(".onion"))return `Tor relay · ${host.slice(0,6)}…`;
    return host === "relay.primal.net"
      ? "Primal"
      : host === "relay.ditto.pub"
        ? "Ditto"
        : /^(127\.0\.0\.1|localhost)$/.test(host)
          ? "Arket backup"
          : host;
  } catch {
    return "Backup service";
  }
}

export function BackupIndicator({
  status,
  admitted,
  tradePending = false,
  onRetry,
  onDetails,
}: {
  status?: Status;
  admitted?: boolean;
  tradePending?: boolean;
  onRetry: () => void;
  onDetails: () => void;
}) {
  const view = backupPresentation(status, admitted);
  const [display, setDisplay] = useState<"hidden" | "cloud" | "check">("hidden");
  const [open, setOpen] = useState(false);
  const [focused, setFocused] = useState(false);
  const trigger = useRef<HTMLButtonElement>(null);
  const content = useRef<HTMLDivElement>(null);
  const id = useId();
  useEffect(() => {
    if (view.visible) {
      if (display === "cloud") return;
      if (display === "check") {
        setDisplay("cloud");
        return;
      }
      const timer = setTimeout(() => setDisplay("cloud"), 250);
      return () => clearTimeout(timer);
    }
    if (!view.complete) {
      setDisplay("hidden");
      return;
    }
    if (display === "hidden") return;
    if (tradePending) {
      setDisplay("cloud");
      return;
    }
    // A publish can drain the outbox between its signed stages.
    const timer =
      display === "cloud"
        ? setTimeout(() => setDisplay("check"), 750)
        : setTimeout(() => setDisplay("hidden"), 1800);
    return () => clearTimeout(timer);
  }, [view.visible, view.complete, tradePending, display]);
  useEffect(() => {
    if (!open) return;
    const position = () => positionPopover(trigger.current, content.current);
    position();
    window.addEventListener("resize", position);
    return () => window.removeEventListener("resize", position);
  }, [open, status]);
  const visible = display !== "hidden" || focused || open;
  const complete = view.complete && !tradePending && display !== "cloud";
  const betweenBatches = view.complete && !complete;
  const Icon = complete ? Check : view.active || betweenBatches ? CloudUpload : Cloud;
  const label = betweenBatches ? "Recovery backups" : view.label;
  return (
    <div
      className="backup-indicator"
      data-visible={visible}
      data-active={view.active && visible}
      onFocus={() => setFocused(true)}
      onBlur={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget)) setFocused(false);
      }}
    >
      <Button
        ref={trigger}
        variant="quiet"
        className="icon-button"
        tabIndex={visible ? 0 : -1}
        aria-hidden={!visible}
        aria-label={label}
        aria-expanded={open}
        aria-controls={id}
        aria-haspopup="dialog"
        popoverTarget={id}
      >
        <Icon aria-hidden="true" />
      </Button>
      <div
        ref={content}
        id={id}
        popover="auto"
        role="dialog"
        aria-label="Backup sync details"
        className="backup-popover"
        onToggle={(event) => {
          const next = event.newState === "open";
          setOpen(next);
          if (!next && content.current?.contains(document.activeElement))
            trigger.current?.focus();
        }}
      >
        {open && (
          <BackupDetails
            status={status}
            admitted={admitted}
            onRetry={onRetry}
            onDetails={() => {
              content.current?.hidePopover();
              onDetails();
            }}
          />
        )}
      </div>
      <span className="sr-only" role="status" aria-live="polite">
        {visible ? label : ""}
      </span>
    </div>
  );
}
