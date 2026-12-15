import { useId, useLayoutEffect, useRef, useState } from "react";
import { Eye, EyeOff } from "lucide-react";
import { validateMnemonic } from "@scure/bip39";
import { wordlist } from "@scure/bip39/wordlists/english.js";
import { Button, Notice } from "../ui/controls";
import { copyPrivate, installed } from "../installed";

const lengths = [12, 15, 18, 21, 24];
const dictionary = new Set(wordlist);
type Problem = { message: string; index?: number };

// Check only the format here. The wallet worker still validates the complete
// phrase before deriving keys. Never interpolate a secret into an error.
function problem(words: string[]): Problem | undefined {
  for (const [index, word] of words.entries()) {
    if (!word) return { message: `Enter word ${index + 1}.`, index };
    if (!dictionary.has(word)) return { message: `Word ${index + 1} isn’t in the word list. Check its spelling.`, index };
  }
  if (!validateMnemonic(words.join(" "), wordlist))
    return { message: "The words are recognized, but the phrase doesn’t pass its checksum. Check the words and their order." };
}

export function RestorePhrase({ initial, shown, onShow, onContinue }: {
  initial: string;
  shown: boolean;
  onShow: (shown: boolean) => void;
  onContinue: (phrase: string) => void;
}) {
  const [words, setWords] = useState<string[]>(() => initial ? initial.split(" ") : Array(12).fill(""));
  const [error, setError] = useState<Problem>();
  const fields = useRef<(HTMLInputElement | null)[]>([]);
  const message = useId(), instructions = useId(), grid = useId();
  // A pasted phrase can create more fields in the same render as its error.
  useLayoutEffect(() => {
    if (error?.index !== undefined) fields.current[error.index]?.focus();
    else if (error) document.getElementById(message)?.scrollIntoView({block:"nearest"});
  }, [error, message]);

  function resize(length: number) {
    if (words.slice(length).some(Boolean)) {
      setError({ message: `Clear the words after position ${length} before shortening the phrase.` });
      return;
    }
    setError(undefined);
    setWords(Array.from({ length }, (_, index) => words[index] ?? ""));
  }

  function update(index: number, input: string) {
    // A complete pasted phrase sets its own length. A partial paste replaces
    // only those positions. Never silently drop extra words.
    const parts = input.normalize("NFKD").trim().toLowerCase().split(/\s+/);
    const complete = index === 0 && lengths.includes(parts.length);
    if (!complete && index + parts.length > words.length) {
      setError({ message: "Too many words for the selected phrase length. Check the length and try again." });
      return;
    }
    const next = complete ? parts : [...words];
    if (!complete) next.splice(index, parts.length, ...parts);
    setWords(next);
    const issue = complete ? problem(next) : undefined;
    setError(issue);
    if (!complete && (parts.length > 1 || /\s$/.test(input))) fields.current[index + parts.length]?.focus();
  }

  return <form className="restore-phrase" autoComplete="off" onSubmit={event => {
    event.preventDefault();
    const issue = problem(words);
    setError(issue);
    if (!issue) onContinue(words.join(" "));
  }}>
    <h1>Enter your recovery phrase</h1>
    <p id={instructions}>Enter each word in order, or paste your whole phrase into the first field.</p>
    <div className="setup-tools">
      <select aria-label="Phrase length" value={words.length} onChange={event => resize(Number(event.target.value))}>
        {lengths.map(length => <option value={length} key={length}>{length} words</option>)}
      </select>
      <Button variant="quiet" aria-controls={grid} aria-pressed={shown} onClick={() => onShow(!shown)}>
        {shown ? <EyeOff aria-hidden="true"/> : <Eye aria-hidden="true"/>}
        {shown ? "Hide words" : "Show words"}
      </Button>
    </div>
    <div className="restore-grid" role="group" aria-label="Recovery phrase" aria-describedby={instructions} id={grid}>
      {words.map((word, index) => <label key={index} className="restore-word">
        <span aria-hidden="true">{index + 1}</span>
        <input ref={node => {fields.current[index] = node;}} data-setup-focus={index === 0 ? "" : undefined}
          type={shown ? "text" : "password"} autoComplete="off" autoCapitalize="none" spellCheck={false} autoCorrect="off"
          aria-label={`Word ${index + 1}`} aria-invalid={error?.index === index}
          aria-describedby={error?.index === index ? message : undefined}
          value={word} onChange={event => update(index, event.target.value)}
          onCopy={event => {
            if (!installed) return;
            event.preventDefault();
            const field = event.currentTarget;
            const selection = word.slice(field.selectionStart ?? 0, field.selectionEnd ?? 0);
            if (shown && selection) void copyPrivate(selection).catch(() => setError({message:"Couldn’t copy this word."}));
          }}
          onCut={event => { if (installed) event.preventDefault(); }}
          onPaste={event => {
            event.preventDefault();
            const text = event.clipboardData.getData("text/plain");
            if (text.trim()) update(index, text);
          }}
          onKeyDown={event => {
            if (event.key === "Enter" && word && words[index+1] === "") {
              event.preventDefault();
              fields.current[index + 1]?.focus();
            }
            if (!word && event.key === "Backspace" && index > 0) {
              event.preventDefault();
              fields.current[index - 1]?.focus();
            }
          }}/>
      </label>)}
    </div>
    {error && <Notice tone="danger"><span id={message}>{error.message}</span></Notice>}
    <Button type="submit" variant="primary">Continue</Button>
  </form>;
}
