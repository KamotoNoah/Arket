import { useEffect, useState } from "react";

// A deadline is only useful as "how long do I have". The absolute time stays
// beside it; nothing here invents a duration for a missing timestamp.
export function useNow(intervalMs = 30_000, nextChangeAt?: number): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if(intervalMs<=0)return;
    setNow(Date.now());
    let timer: ReturnType<typeof setTimeout> | undefined;
    const schedule = () => {
      if (document.visibilityState === "hidden") return;
      const remaining = (nextChangeAt ?? 0) - Date.now();
      timer = setTimeout(() => {
        setNow(Date.now());
        schedule();
      }, remaining > 0 ? Math.min(intervalMs, remaining) : intervalMs);
    };
    const refresh = () => {
      clearTimeout(timer);
      if (document.visibilityState !== "visible") return;
      setNow(Date.now());
      schedule();
    };
    schedule();
    document.addEventListener("visibilitychange", refresh);
    return () => {
      clearTimeout(timer);
      document.removeEventListener("visibilitychange", refresh);
    };
  }, [intervalMs, nextChangeAt]);
  return now;
}

export function timeLeft(epochSeconds: number | undefined, now: number): string | undefined {
  if (!epochSeconds) return undefined;
  const seconds = Math.round(epochSeconds - now / 1000);
  const magnitude = Math.abs(seconds);
  if (magnitude < 45) return seconds < 0 ? "just overdue" : "any moment";
  const minutes = Math.round(magnitude / 60);
  if (minutes < 60) return seconds < 0 ? `${minutes} min overdue` : `in ${minutes} min`;
  const hours = Math.round(minutes / 60);
  if (hours < 24) return seconds < 0 ? `${hours} h overdue` : `in ${hours} h`;
  const days = Math.round(hours / 24);
  return seconds < 0 ? `${days} ${days===1?"day":"days"} overdue` : `in ${days} ${days===1?"day":"days"}`;
}

export function formatWindow(seconds:number):string {
 const hours=Math.floor(seconds/3600),minutes=Math.round(seconds%3600/60);
 return hours?`${hours}h${minutes?` ${minutes}m`:""}`:`${minutes}m`;
}
