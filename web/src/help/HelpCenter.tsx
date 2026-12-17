import { useLayoutEffect, useRef, useState, type RefObject } from "react";
import {
  ArrowLeft, ArrowRight, ArrowUpRight, ChevronDown, ChevronRight, Search, X,
  ArrowLeftRight, MessagesSquare, Wallet, KeyRound, type LucideIcon,
} from "lucide-react";
import { Brand } from "../ui/Brand";
import { Button } from "../ui/controls";
import { features, insideArket, overview, resolveGuide, searchGuides, topics, type Guide } from "./library";
import { navigateToHelp, returnToArket } from "./navigation";
import { CheckpointExample, FeeExample, PersonaPreview, SignatureExample, TradePartners, WalletRoutes } from "./TradeExample";
import "./help.css";

type Heading = RefObject<HTMLHeadingElement | null>;
const icons: Record<string, LucideIcon> = { market: ArrowLeftRight, trade: MessagesSquare, wallet: Wallet, recovery: KeyRound };

function GuideLink({ guide, snippet }: { guide: Guide; snippet?: string }) {
  return <li><a className="guide-link" href={`#help/${guide.id}`}>
    <span>{guide.title}{snippet && <small>{snippet}</small>}</span>
    <ChevronRight aria-hidden="true" />
  </a></li>;
}

function jumpTo(id: string) {
  const heading = document.getElementById(id);
  heading?.focus({ preventScroll: true });
  heading?.scrollIntoView({ block: "start" });
}

// A search excerpt may come from inside a closed signing explanation.
function revealExcerpt(reader: HTMLElement, excerpt: string) {
  const passages = reader.querySelectorAll<HTMLElement>(".guide-body :is(p, li, summary, h2)");
  const match = Array.from(passages).find(element =>
    element.textContent.trim().replace(/\s+/g, " ") === excerpt.replace(/^Inspect: /, ""));
  if (!match) return;
  const disclosure = match.closest("details");
  if (disclosure) disclosure.open = true;
  if (match.tagName !== "SUMMARY") match.tabIndex = -1;
  match.focus({ preventScroll: true });
  match.scrollIntoView({ block: "center" });
}

function Feature({ feature }: { feature: typeof features[number] }) {
  const { guide, art, summary } = feature;
  return <div className="help-feature">
    <a href={`#help/${guide.id}`}>
      <img src={`/assets/help/${art}.webp`} width="800" height="400" loading="lazy" alt="" />
      <div><h2>{guide.title}<ArrowRight aria-hidden="true" /></h2><p>{summary}</p></div>
    </a>
  </div>;
}

function Directory({ heading }: { heading: Heading }) {
  return <main className="help-directory">
    <h1 className="sr-only" ref={heading} tabIndex={-1}>Arket Help Center</h1>
    <div className="help-features">
      {features.map(feature => <Feature key={feature.guide.id} feature={feature} />)}
      <a className="help-inside" href={`#help/${insideArket.id}`}>
        <h2>{insideArket.title}<ArrowRight aria-hidden="true" /></h2>
        <p>Explore escrow, signatures and private chat.</p>
      </a>
    </div>
    <nav className="help-shortcuts" aria-label="Jump to a topic">
      {topics.map(topic => <button type="button" key={topic.id} onClick={() => jumpTo(topic.id)}>
        {topic.title}<ChevronDown aria-hidden="true" />
      </button>)}
    </nav>
    <div className="help-topics">{topics.map(({ id, title, articles }) => {
      const Icon = icons[id];
      return <section key={id}>
        <h2 tabIndex={-1} id={id}><Icon aria-hidden="true" />{title}</h2>
        <ul className="guide-list">{articles.map(({ guide }) =>
          <GuideLink key={guide.id} guide={guide} />)}</ul>
      </section>;
    })}</div>
  </main>;
}

function Results({ query, clear }: { query: string; clear: () => void }) {
  const matches = searchGuides(query);
  return <main className="help-results">
    <section aria-label="Search results">
      <h1>{matches.length ? "Search results" : "No matching guides"}</h1>
      <p className="sr-only" role="status" aria-atomic="true">{matches.length} matching {matches.length === 1 ? "guide" : "guides"}</p>
      {matches.length ? <ul className="guide-list">
        {matches.map(({ guide, snippet }) => <GuideLink key={guide.id} guide={guide} snippet={snippet} />)}
      </ul> : <>
        <p>Try a few words, like “paid twice”, “deposit” or “lost phone”.</p>
        <Button onClick={clear}>Browse all guides</Button>
      </>}
    </section>
  </main>;
}

function sectionLink(guide: Guide, index: number) {
  return `#help/${guide.id}#${guide.sectionIDs[index]}`;
}

function Article({ guide, heading }: { guide: Guide; heading: Heading }) {
  return <div className="guide-layout">
    {guide.sections.length > 1 && <nav className="guide-contents" aria-label="On this page">
      <h2>On this page</h2>
      {guide.sections.map((title, i) => <a key={title} href={sectionLink(guide, i)} onClick={event => {
        if (event.currentTarget.hash === location.hash && !event.metaKey && !event.ctrlKey && !event.shiftKey)
          jumpTo(`guide-section-${i + 1}`);
      }}>{title}</a>)}
    </nav>}
    <article data-guide={guide.id}>
      <h1 tabIndex={-1} ref={heading}>{guide.title}</h1>
      <p className="guide-intro">{guide.intro}</p>
      {guide === overview.guide && <WalletRoutes />}
      {guide.id === "start/first-trade" && <TradePartners />}
      {guide.id === "start/animal-names" && <PersonaPreview />}
      {guide.id === "market/deposits-fees" && <FeeExample />}
      {guide.id === "how/checkpoints" && <CheckpointExample />}
      <div className="guide-body" dangerouslySetInnerHTML={{ __html: guide.html }} />
    </article>
  </div>;
}

function TechnicalDirectory({ heading }: { heading: Heading }) {
  return <section className="technical-directory" aria-label="Technical guides">
    <div>
      <h1 tabIndex={-1} ref={heading}>{insideArket.title}</h1>
      <ul className="guide-list">{insideArket.articles.map(({ guide, summary }) =>
        <GuideLink key={guide.id} guide={guide} snippet={summary} />)}</ul>
      <a className="help-next" href={`#help/${overview.guide.id}`}>
        {overview.guide.title}<ArrowRight aria-hidden="true" />
      </a>
    </div>
    <SignatureExample />
  </section>;
}

export default function HelpCenter({ route }: { route: string }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const heading = useRef<HTMLHeadingElement>(null);
  const input = useRef<HTMLInputElement>(null);
  const [query, setQuery] = useState("");
  const searching = !!query.trim();
  const { guide, sectionID } = resolveGuide(route);
  const technicalIndex = route === insideArket.id;
  const title = technicalIndex ? insideArket.title : guide?.title;
  const home = route === "";
  const focusSearch = useRef(false);
  const lastLink = useRef<{ href: string; top: number; excerpt?: string } | null>(null);

  function clearSearch() {
    setQuery("");
    input.current?.focus();
  }

  useLayoutEffect(() => {
    const surface = dialog.current!;
    const priorTitle = document.title;
    surface.showModal();
    return () => {
      surface.close();
      document.title = priorTitle;
      const trigger = Array.from(document.querySelectorAll<HTMLElement>("[data-help-trigger]"))
        .find(button => button.getClientRects().length);
      (trigger ?? document.getElementById("main-content"))?.focus({ preventScroll: true });
    };
  }, []);
  useLayoutEffect(() => {
    document.title = title ? `${title} · Arket Help Center` : "Arket Help Center";
    const surface = dialog.current!;
    const previous = home && !focusSearch.current ? lastLink.current : null;
    const link = previous && Array.from(surface.querySelectorAll<HTMLAnchorElement>("main a")).find(item => item.href === previous.href);
    surface.scrollTo(0, link ? previous.top : 0);
    const target = link || (focusSearch.current ? input.current : heading.current ?? input.current);
    target?.focus({ preventScroll: true });
    const selected = lastLink.current;
    if (sectionID) jumpTo(sectionID);
    else if (selected?.excerpt && selected.href === location.href) revealExcerpt(surface, selected.excerpt);
    focusSearch.current = false;
  }, [route, title, home, sectionID]);

  return <dialog ref={dialog} className="help-center" aria-label="Arket Help Center"
    onClick={event => {
      if (!home || !(event.target instanceof Element)) return;
      const link = event.target.closest<HTMLAnchorElement>("main a");
      if (link) lastLink.current = {
        href: link.href, top: event.currentTarget.scrollTop,
        excerpt: searching ? link.querySelector("small")?.textContent : undefined,
      };
    }}
    onCancel={event => { event.preventDefault(); returnToArket(); }}>
    <header className="help-bar"><div>
      <a className="help-brand" href="#help" aria-label="Arket Help Center home" onClick={() => {
        lastLink.current = null;
        setQuery("");
        dialog.current?.scrollTo(0, 0);
      }}>
        <Brand /><span>Help Center</span>
      </a>
      {home ? <form className="guide-search" role="search" onSubmit={event => {
        event.preventDefault();
        dialog.current?.querySelector<HTMLAnchorElement>(".help-results a")?.focus();
      }}>
        <Search aria-hidden="true" />
        <label className="sr-only" htmlFor="guide-query">Search the Help Center</label>
        <input ref={input} id="guide-query" type="search" placeholder="Search by question or topic" value={query}
          autoComplete="off" enterKeyHint="search" onChange={event => {
            setQuery(event.target.value);
            dialog.current?.scrollTo(0, 0);
          }} />
        {query && <button type="button" onClick={clearSearch} aria-label="Clear search"><X aria-hidden="true" /></button>}
      </form> : <a className="help-search-link" aria-label="Search guides" href="#help" onClick={() => { focusSearch.current = true; }}>
        <Search aria-hidden="true" /><span>Search guides</span>
      </a>}
      <Button variant="quiet" onClick={returnToArket}>Return to Arket<ArrowUpRight aria-hidden="true" /></Button>
    </div></header>
    {home ? searching ? <Results query={query} clear={clearSearch} /> : <Directory heading={heading} /> :
      <main className={technicalIndex ? "help-reader help-technical" : "help-reader"}>
        <nav className="help-breadcrumbs" aria-label="Guide navigation">
          <a href="#help"><ArrowLeft aria-hidden="true" />{searching ? "Results" : "All guides"}</a>
          {(guide === overview.guide || guide?.id.startsWith("how/")) &&
            <><ChevronRight aria-hidden="true" /><a href={`#help/${insideArket.id}`}>{insideArket.title}</a></>}
          {guide && guide.sections.length > 1 && <label className="help-jump">
            Sections<ChevronDown aria-hidden="true" />
            <select aria-label="Jump to a section" value="" onChange={event => {
              const index = Number(event.target.value);
              const href = sectionLink(guide, index);
              if (location.hash === href) jumpTo(`guide-section-${index + 1}`);
              else navigateToHelp(href);
            }}>
              <option value="" disabled>Jump to a section</option>
              {guide.sections.map((section, i) => <option key={section} value={i}>{section}</option>)}
            </select>
          </label>}
        </nav>
        {technicalIndex ? <TechnicalDirectory heading={heading} /> : guide ? <Article key={guide.id} guide={guide} heading={heading} /> :
          <><h1 tabIndex={-1} ref={heading}>Guide unavailable</h1>
            <p>This link doesn’t match a guide in this version of Arket.</p></>}
      </main>}
  </dialog>;
}
