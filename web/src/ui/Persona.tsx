import { useEffect, useState, type CSSProperties } from "react";
import { createPersona, type AnimalPersona } from "./animals/identity.mjs";
import { composeSvg, portraitArt, svgLayer } from "./animals/art.mjs";
import { PALETTES } from "./animals/catalog.mjs";
import { createPortraitLoader } from "./animals/pack.mjs";
import { moodPortraitIndex, pose, shortName, turn, type Facing, type Mood } from "./animals/moods";
import packUrl from "../assets/animals-quality-v1.arkid?url";

const portrait = createPortraitLoader(packUrl);
const svgSrc = (svg: string) => `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`;
const layer = (content: string) => `url("${svgSrc(svgLayer(content))}")`;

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

type Face = ReturnType<typeof faceArt>;
const faces = new Map<string, Face>();

function faceFor(key: string) {
  const cached = faces.get(key);
  if (cached) return cached;
  const face = faceArt(createPersona(key));
  if (faces.size >= 128) faces.delete(faces.keys().next().value!);
  faces.set(key, face);
  return face;
}

// Rasterize the same bundled artwork for system notification icons. Only the
// pixels cross the native bridge, never the persona key or an image URL.
export async function personaIcon(key: string) {
  const { persona } = faceFor(key);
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
// Only the pack's 48 portraits need async loading. Share decoding work
// when a list and a trade room display the same animal at once.
const drawings = new Map<number, Drawing>();
const decoding = new Map<number, Promise<Drawing>>();
function drawing(index: number): Promise<Drawing> {
  const ready = drawings.get(index);
  if (ready) return Promise.resolve(ready);
  const pending = decoding.get(index);
  if (pending) return pending;
  const load = portrait(index).then(async data => {
    const image = new Image();
    image.src = `data:image/webp;base64,${data}`;
    await image.decode();
    const result = { index, src: image.src };
    drawings.set(index, result);
    return result;
  }).finally(() => decoding.delete(index));
  decoding.set(index, load);
  return load;
}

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
  const [current, setCurrent] = useState(() => drawings.get(index));
  const [previous, setPrevious] = useState<Drawing>();
  useEffect(() => {
    if (current?.index === index || previous) return;
    let live = true;
    void drawing(index).then(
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

// Reuse the identity without mounting (and decoding) an animal for each
// message in a conversation.
export function PersonaName({publicKey,appearance,short}:{
  publicKey:string;appearance?:string;short?:boolean;
}){
  const {name}=faceFor(appearance??publicKey).persona;
  return <span className="identity-name" title={name}>{short?shortName(name):name}</span>;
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
  const [{ face, previous }, setFace] = useState<{ face: Face; previous?: Face }>(
    () => ({ face: faceFor(visual) }),
  );
  if (face.persona.identifier !== visual) {
    const blend = preview && !matchMedia("(prefers-reduced-motion: reduce)").matches;
    setFace({ face: faceFor(visual), previous: blend ? face : undefined });
  }
  const prior = preview ? previous?.persona : undefined;
  const priorDrawing = prior && drawings.get(moodPortraitIndex(prior.portraitIndex, prior.expressionIndex, mood));
  const person = face.persona;
  const style = priorDrawing ? faceArt(person, prior).style : face.style;
  return (
    <span
      className={tint ? "identity is-tinted" : "identity"}
      style={
        {
          "--persona-tint": PALETTES[person.paletteIndex].accent,
          ...(size ? { "--portrait-size": `${size}px` } : undefined),
        } as CSSProperties
      }
    >
      <span className="identity-portrait" style={style} aria-hidden="true">
        {priorDrawing && previous && (
          <span key={"from-" + visual} className="persona-impression"
            onAnimationEnd={() => setFace({ face })}
            style={{ ...previous.style, ...expressionStyle(priorDrawing.index, facing), backgroundImage: `url("${priorDrawing.src}")` }}/>
        )}
        <Expression
          key={visual}
          facing={facing}
          index={moodPortraitIndex(person.portraitIndex, person.expressionIndex, mood)}
        />
      </span>
      {name && <PersonaName publicKey={publicKey} appearance={appearance} short={name === "short"} />}
    </span>
  );
}
