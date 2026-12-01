import { useEffect, useRef } from "react";

// One presentation for a recovered BIP-39 phrase: numbered cells in reading
// order, so twelve words can be read and copied without squinting at one line.
// A concealed cell carries neither the word nor its length.
export function PhraseGrid({
  phrase,
  revealed,
  autoFocus = false,
  id,
  describedBy,
}: {
  phrase: string;
  revealed: boolean;
  autoFocus?: boolean;
  id: string;
  describedBy?: string;
}) {
  const grid = useRef<HTMLDivElement>(null);
  // The password form has just been replaced inside the open dialog.
  useEffect(() => {
    if (autoFocus) grid.current?.focus({ preventScroll: true });
  }, [autoFocus]);
  return (
    <div
      ref={grid}
      role="group"
      aria-label="Recovery phrase"
      aria-describedby={describedBy}
      data-phrase-grid
      data-revealed={revealed ? "true" : undefined}
      tabIndex={-1}
      id={id}
    >
      {!revealed && (
        <p className="sr-only">
          Phrase hidden. Choose Show phrase to read the words.
        </p>
      )}
      <ol className="phrase-grid" role="list" aria-hidden={revealed ? undefined : true}>
      {phrase.trim().split(/\s+/).map((word, index) => (
        <li className="phrase-cell" key={index}>
          <span className="phrase-index" aria-hidden="true">
            {index + 1}
          </span>
          {revealed ? (
            <span className="phrase-word" data-phrase-word>
              {word}
            </span>
          ) : (
            <span className="phrase-word is-concealed" aria-hidden="true">
              ••••••
            </span>
          )}
        </li>
      ))}
      </ol>
    </div>
  );
}
