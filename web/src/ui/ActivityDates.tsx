import { Fragment, useMemo, type ReactNode } from "react";
import { useNow } from "./time";

const dayFormat = new Intl.DateTimeFormat(undefined, { month: "short", day: "numeric", year: "numeric" });
const timeFormat = new Intl.DateTimeFormat(undefined, { hour: "numeric", minute: "2-digit" });

export function ActivityTime({ at }: { at?: number }) {
  if (at === undefined || !Number.isFinite(at)) return null;
  const date = new Date(at);
  const full = date.toLocaleString();
  return <time className="activity-time" dateTime={date.toISOString()} title={full} aria-label={full}>
    {timeFormat.format(date)}
  </time>;
}

// Insert day headings in display order without regrouping or reparenting any
// existing row. A refresh can change its date while a receipt has focus.
export function ActivityDays<T extends { id: string }>({
  items, timestamp, children,
}: {
  items: T[];
  timestamp: (entry: T) => number | undefined;
  children: (entry: T) => ReactNode;
}) {
  const midnight = new Date().setHours(24, 0, 0, 0);
  const now = useNow(items.length ? 25 * 3600000 : 0, midnight);
  const headings = useMemo(() => {
    const today = new Date(now).toDateString();
    const yesterday = new Date(now);
    yesterday.setDate(yesterday.getDate() - 1);
    const previousDay = yesterday.toDateString();
    let previous: string | undefined;
    return items.map(item => {
      const value = timestamp(item);
      const date = value !== undefined && Number.isFinite(value) ? new Date(value) : undefined;
      const key = date?.toDateString() ?? "";
      if (key === previous) return;
      previous = key;
      if (!date) return "Date unavailable";
      return key === today ? "Today" : key === previousDay ? "Yesterday" : dayFormat.format(date);
    });
  }, [items, timestamp, now]);
  return items.map((item, i) => <Fragment key={item.id}>
    {headings[i] && <h2 className="activity-day">{headings[i]}</h2>}
    {children(item)}
  </Fragment>);
}
