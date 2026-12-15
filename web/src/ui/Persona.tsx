import { bytesToHex } from "@noble/hashes/utils.js";
import { useEffect, useState, type CSSProperties } from "react";
import { createPersona, type AnimalPersona } from "./animals/identity.mjs";
import { composeSvg, hallmarkSvg, portraitArt, svgLayer } from "./animals/art.mjs";
import { PALETTES, PORTRAIT_COUNT } from "./animals/catalog.mjs";
import { createPortraitLoader } from "./animals/pack.mjs";
import { moodPortraitIndex, pose, shortName, turn, type Facing, type Mood } from "./animals/moods";
import packUrl from "../assets/animals-quality-v1.arkid?url";

const portrait = createPortraitLoader(packUrl);
const svgSrc = (svg: string) => `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`;
const layer = (content: string) => `url("${svgSrc(svgLayer(content))}")`;

export const freshPersonaAppearance = () => bytesToHex(crypto.getRandomValues(new Uint8Array(32)));

// Only the two small SVG layers depend on the identity. Original animal
// images share the same 48 URLs across every trade, list and expression.
function faceArt(persona: AnimalPersona, from?: AnimalPersona) {
  const { frame, seal, angle, width } = portraitArt(persona, from);
  return {
    persona,
    style: {
      backgroundImage: layer(frame),
      "--persona-seal": layer(seal),
      "--pose": `rotate(${angle}deg) scale(${width / 100})`,
    } as CSSProperties,
  };
}
// Share in-flight work too, e.g. when a trade row and its room mount together.
function cached<K, V>(limit: number, load: (key: K) => Promise<V>) {
  type Entry = { pending: Promise<V>; value?: V };
  const entries = new Map<K, Entry>();
  return {
    peek: (key: K) => entries.get(key)?.value,
    get(key: K) {
      const found = entries.get(key);
      if (found) return found.pending;
      const entry: Entry = { pending: load(key) };
      if (entries.size >= limit) entries.delete(entries.keys().next().value!);
      entries.set(key, entry);
      entry.pending.then(
        (value) => {
          entry.value = value;
        },
        () => {
          if (entries.get(key) === entry) entries.delete(key);
        },
      );
      return entry.pending;
    },
  };
}
const faces = cached(128, (key: string) => createPersona(key).then(faceArt));

type Face = ReturnType<typeof faceArt>;

function useFace(key: string, preview = false) {
  const [{ current, previous }, setFace] = useState<{ current?: Face; previous?: Face }>(
    () => ({ current: faces.peek(key) }),
  );
  useEffect(() => {
    let live = true;
    void faces.get(key).then(
      (value) => {
        if (!live) return;
        const blend = preview && !matchMedia("(prefers-reduced-motion: reduce)").matches;
        setFace(old => old.current === value ? old : {
          current: value,
          previous: blend ? old.current : undefined,
        });
      },
      () => {},
    );
    return () => {
      live = false;
    };
  }, [key, preview]);
  const ready = current?.persona.identifier === key;
  return {
    face: ready ? current : preview ? undefined : faces.peek(key),
    previous: preview ? (ready ? previous : current) : undefined,
    finish: () => setFace({ current }),
  };
}

// Rasterize the same bundled artwork for system notification icons. Only the
// pixels cross the native bridge, never the persona key or an image URL.
export async function personaIcon(key: string) {
  const { persona } = await faces.get(key);
  const image = new Image();
  image.src = svgSrc(composeSvg(persona, await portrait(persona.portraitIndex)));
  await image.decode();
  const canvas = document.createElement("canvas");
  canvas.width = canvas.height = 96;
  const context = canvas.getContext("2d");
  if (!context) return;
  context.drawImage(image, 0, 0, 96, 96);
  return canvas.toDataURL("image/png").split(",")[1];
}

type Drawing = { index: number; src: string };
const drawings = cached(PORTRAIT_COUNT, async (index: number): Promise<Drawing> => {
  const image = new Image();
  image.src = `data:image/webp;base64,${await portrait(index)}`;
  await image.decode();
  return { index, src: image.src };
});

function expressionStyle(index: number, facing?: Facing, other?: Drawing) {
  const eye = pose(index, facing);
  const rest = {
    transformOrigin: `${eye.x}% ${eye.y}%`,
    "--facing": eye.flip ? `translateX(${100 - 2 * eye.x}%) scaleX(-1)` : "translateX(0) scaleX(1)",
  };
  if (!other) return rest as CSSProperties;
  const move = turn(eye, pose(other.index, facing));
  return {
    ...rest,
    "--turn": `translate(${move.x}%, ${move.y}%) rotate(${move.roll}deg) scale(.95)`,
  } as CSSProperties;
}

// The parent keys this by appearance. Never animate one trader into another.
// Finish an in-flight turn before reading the latest mood, so bursts of
// updates cannot leave a stack of half-visible faces.
function Expression({ index, facing }: { index: number; facing?: Facing }) {
  const [current, setCurrent] = useState(() => drawings.peek(index));
  const [previous, setPrevious] = useState<Drawing>();
  useEffect(() => {
    if (current?.index === index || previous) return;
    let live = true;
    void drawings.get(index).then(
      (next) => {
        if (!live) return;
        if (current && !matchMedia("(prefers-reduced-motion: reduce)").matches) setPrevious(current);
        setCurrent(next);
      },
      () => {},
    );
    return () => {
      live = false;
    };
  }, [index, current, previous]);
  return (
    <span className="identity-expression">
      {previous && current && (
        <img
          key={previous.index}
          className="is-leaving"
          src={previous.src}
          alt=""
          style={expressionStyle(previous.index, facing, current)}
        />
      )}
      {current && (
        <img
          key={current.index}
          className={previous ? "is-arriving" : undefined}
          src={current.src}
          alt=""
          style={expressionStyle(current.index, facing, previous)}
          onAnimationEnd={previous ? () => setPrevious(undefined) : undefined}
        />
      )}
    </span>
  );
}

export function Persona({
  publicKey,
  appearance,
  preview,
  name = true,
  mood,
  tint = false,
  size,
  facing,
}: {
  publicKey: string;
  appearance?: string;
  preview?: boolean;
  name?: boolean | "short";
  mood?: Mood;
  tint?: boolean;
  size?: number;
  facing?: Facing;
}) {
  const visual = appearance ?? publicKey;
  // A regeneration belongs to one editable preview. Actual trade and
  // list identities never blend, even when React reuses the row.
  const { face, previous, finish } = useFace(visual, preview);
  const prior = previous?.persona;
  const priorDrawing = prior && drawings.peek(moodPortraitIndex(prior.portraitIndex, prior.expressionIndex, mood));
  const person = face?.persona;
  const style = person && priorDrawing ? faceArt(person, prior).style : (face ?? previous)?.style;
  return (
    <span
      className={tint ? "identity is-tinted" : "identity"}
      style={
        {
          ...(person ? { "--persona-tint": PALETTES[person.paletteIndex].accent } : undefined),
          ...(size ? { "--portrait-size": `${size}px` } : undefined),
        } as CSSProperties
      }
    >
      <span className="identity-portrait" style={style} aria-hidden="true">
        {priorDrawing && previous && (
          <span key={"from-" + visual} className={person ? "persona-impression is-fading" : "persona-impression"}
            onAnimationEnd={finish}
            style={{ ...previous.style, ...expressionStyle(priorDrawing.index, facing), backgroundImage: `url("${priorDrawing.src}")` }}/>
        )}
        {person && (
          <Expression
            key={visual}
            facing={facing}
            index={moodPortraitIndex(person.portraitIndex, person.expressionIndex, mood)}
          />
        )}
      </span>
      {name && (
        <span className="identity-name" title={person?.name}>
          {person ? (name === "short" ? shortName(person.name) : person.name) : "Loading name..."}
        </span>
      )}
    </span>
  );
}

// The same identifier-derived print, presented on its own as a receipt seal.
export function PersonaHallmark({ publicKey, label }: { publicKey: string; label: string }) {
  const { face } = useFace(publicKey);
  return (
    <span
      className="persona-seal"
      role="img"
      aria-label={label}
      dangerouslySetInnerHTML={{ __html: face ? hallmarkSvg(face.persona, 40) : "" }}
    />
  );
}
