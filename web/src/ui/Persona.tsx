import {bytesToHex} from "@noble/hashes/utils.js";
import { useEffect, useState, type CSSProperties } from "react";
import { createPersona } from "./animals/identity.mjs";
import { composeSvg, hallmarkSvg } from "./animals/art.mjs";
import { PALETTES } from "./animals/catalog.mjs";
import { createPortraitLoader } from "./animals/pack.mjs";
import {
  MOOD_EXPRESSION,
  moodPortraitIndex,
  shortName,
  type Mood,
} from "./animals/moods";
import packUrl from "../assets/animals-quality-v1.arkid?url";
const portrait = createPortraitLoader(packUrl);
type Face = {
  name: string;
  short: string;
  src: string;
  tint: string;
  expression: number;
};
const cache = new Map<string, Promise<Face>>();
const resolved = new Map<string, Face>();
const hallmarks = new Map<string, string>();
export const freshPersonaAppearance = () =>
  bytesToHex(crypto.getRandomValues(new Uint8Array(32)));
// One composed portrait per appearance and mood, so a face can change expression
// without a second pack download. The cache cap bounds it at three per persona.
function loadFace(key: string, mood?: Mood) {
  const cacheKey = mood ? `${key}#${mood}` : key;
  let pending = cache.get(cacheKey);
  if (!pending) {
    pending = createPersona(key).then(async (persona) => {
      const value: Face = {
        name: persona.name,
        short: shortName(persona.name),
        expression: persona.expressionIndex,
        tint: PALETTES[persona.paletteIndex].accent as string,
        src: `data:image/svg+xml;charset=utf-8,${encodeURIComponent(
          composeSvg(
            persona,
            await portrait(
              moodPortraitIndex(
                persona.portraitIndex,
                persona.expressionIndex,
                mood,
              ),
            ),
          ),
        )}`,
      };
      if (resolved.size >= 128) resolved.delete(resolved.keys().next().value!);
      resolved.set(cacheKey, value);
      return value;
    });
    if (cache.size >= 128) cache.delete(cache.keys().next().value!);
    cache.set(cacheKey, pending);
    void pending.catch(() => cache.delete(cacheKey));
  }
  return pending;
}

// Rasterize the same bundled artwork for system notification icons. Only the
// pixels cross the native bridge, never the persona key or an image URL.
export async function personaIcon(key: string) {
  const image = new Image();
  image.src = (await loadFace(key)).src;
  await image.decode();
  const canvas = document.createElement("canvas");
  canvas.width = canvas.height = 96;
  const context = canvas.getContext("2d");
  if (!context) return;
  context.drawImage(image, 0, 0, 96, 96);
  return canvas.toDataURL("image/png").split(",")[1];
}

export function Persona({
  publicKey,
  appearance,
  name = true,
  mood,
  tint = false,
  size,
}: {
  publicKey: string;
  appearance?: string;
  name?: boolean | "short";
  mood?: Mood;
  tint?: boolean;
  size?: number;
}) {
  const visual = appearance ?? publicKey;
  const cachedFace = resolved.get(visual);
  const [face, setFace] = useState<({ key: string } & Face) | undefined>(() =>
    cachedFace ? { key: visual, ...cachedFace } : undefined,
  );
  const current = cachedFace
    ? { key: visual, ...cachedFace }
    : face?.key === visual
      ? face
      : undefined;
  const needsMood = !!mood && !!current && current.expression !== MOOD_EXPRESSION[mood];
  const cachedMood = needsMood ? resolved.get(`${visual}#${mood}`) : undefined;
  const [moodFace, setMoodFace] = useState<{ key: string; mood: Mood; src: string }>();
  useEffect(() => {
    const existing = resolved.get(visual);
    if (existing) {
      setFace((old) => (old?.key === visual ? old : { key: visual, ...existing }));
      return;
    }
    let live = true;
    setFace(undefined);
    void loadFace(visual).then(
      (value) => live && setFace({ key: visual, ...value }),
      () => {},
    );
    return () => {
      live = false;
    };
  }, [visual]);
  // Only the mood the persona does not already wear costs a second portrait.
  useEffect(() => {
    if (!mood || !current || current.expression === MOOD_EXPRESSION[mood]) {
      setMoodFace(undefined);
      return;
    }
    const existing = resolved.get(`${visual}#${mood}`);
    if (existing) {
      setMoodFace((old) =>
        old?.key === visual && old.mood === mood ? old : { key: visual, mood, src: existing.src },
      );
      return;
    }
    let live = true;
    setMoodFace(undefined);
    void loadFace(visual, mood).then(
      (value) => live && setMoodFace({ key: visual, mood, src: value.src }),
      () => {},
    );
    return () => {
      live = false;
    };
  }, [visual, mood, current?.expression]);
  const shown =
    cachedMood?.src ??
    (needsMood && moodFace?.key === visual && moodFace.mood === mood ? moodFace.src : undefined);
  return (
    <span
      className={tint ? "identity is-tinted" : "identity"}
      style={{
          ...(current ? { "--persona-tint": current.tint } : undefined),
          ...(size ? { "--portrait-size": `${size}px` } : undefined),
        } as CSSProperties}
    >
      <span className="identity-portrait">
        {current && <img src={current.src} alt="" />}
        {shown && shown !== current?.src && (
          <img className="identity-mood" src={shown} alt="" />
        )}
      </span>
      {name && (
        <span className="identity-name" title={current?.name}>
          {current
            ? name === "short"
              ? current.short
              : current.name
            : "Loading name..."}
        </span>
      )}
    </span>
  );
}
// The fingerprint badge inside every portrait, shown alone as a settled seal.
// It is derived from the counterpart's own identity, so it cannot be reused.
export function PersonaHallmark({
  publicKey,
  label,
}: {
  publicKey: string;
  label: string;
}) {
  const cached = hallmarks.get(publicKey);
  const [value, setValue] = useState<{ key: string; svg: string } | undefined>(() =>
    cached ? { key: publicKey, svg: cached } : undefined,
  );
  useEffect(() => {
    const existing = hallmarks.get(publicKey);
    if (existing) {
      setValue((old) => (old?.key === publicKey ? old : { key: publicKey, svg: existing }));
      return;
    }
    let live = true;
    void createPersona(publicKey).then((persona) => {
      const svg = hallmarkSvg(persona, 40);
      if (hallmarks.size >= 128) hallmarks.delete(hallmarks.keys().next().value!);
      hallmarks.set(publicKey, svg);
      if (live) setValue({ key: publicKey, svg });
    }, () => {});
    return () => {
      live = false;
    };
  }, [publicKey]);
  return (
    <span
      className="persona-seal"
      role="img"
      aria-label={label}
      dangerouslySetInnerHTML={{
        __html: cached ?? (value?.key === publicKey ? value.svg : ""),
      }}
    />
  );
}
