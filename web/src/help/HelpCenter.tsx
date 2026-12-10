import { useLayoutEffect, useRef, useState, type RefObject } from "react";
import { ArrowLeft, ArrowRight, ArrowUpRight, ChevronDown, ChevronRight, Search, X } from "lucide-react";
import { Brand } from "../ui/Brand";
import { Button } from "../ui/controls";
import { insideArket, resolveGuide, searchGuides, technicalGuides, topicGuides, topics, type Guide } from "./library";
import { returnToArket } from "./navigation";
import "./help.css";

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

function JumpMenu({ label, items }: { label: string; items: { id: string; title: string }[] }) {
  return <select className="help-jump" aria-label={label} value="" onChange={event => jumpTo(event.target.value)}>
    <option value="" disabled>{label}</option>
    {items.map(({ id, title }) => <option key={id} value={id}>{title}</option>)}
  </select>;
}

function GuideDirectory({ query, setQuery, heading }: {
  query: string;
  setQuery: (value: string) => void;
  heading: RefObject<HTMLHeadingElement | null>;
}) {
  const input = useRef<HTMLInputElement>(null);
  const results = useRef<HTMLUListElement>(null);
  const searching = Boolean(query.trim());
  const matches = searching ? searchGuides(query) : [];
  function clearSearch() {
    setQuery("");
    input.current?.focus();
  }

  return <main className="help-directory">
    <div className="help-intro">
      <div>
        <h1 ref={heading} tabIndex={-1}>How can we help?</h1>
        <form className="guide-search" role="search" onSubmit={event => {
          event.preventDefault();
          results.current?.querySelector("a")?.focus();
        }}>
          <Search aria-hidden="true" />
          <label className="sr-only" htmlFor="guide-query">Search the Help Center</label>
          <input ref={input} id="guide-query" type="search" placeholder="Search guides, e.g. “deposit”" value={query}
            autoComplete="off" enterKeyHint="search" onChange={event => setQuery(event.target.value)} />
          {query && <button type="button" onClick={clearSearch} aria-label="Clear search"><X aria-hidden="true" /></button>}
        </form>
        {!searching && <a className="help-technical-link" href={`#help/${insideArket.id}`}>
          Inside Arket · Technical guides <ArrowRight aria-hidden="true" />
        </a>}
      </div>
      <picture className="help-directory-art">
        <source media="(min-width: 700px)" srcSet="/assets/help/market-ark.webp" />
        <img src="/assets/brand/fox.svg" width="960" height="480" alt="" />
      </picture>
    </div>
    <p className="sr-only" role="status" aria-atomic="true">{searching
      ? `${matches.length} matching ${matches.length === 1 ? "guide" : "guides"}` : ""}</p>
    {searching ? <section className="help-results" aria-label="Search results">
      <h2>{matches.length ? "Search results" : "No matching guides"}</h2>
      {matches.length ? <ul ref={results} className="guide-list">
        {matches.map(({ guide, snippet }) => <GuideLink key={guide.id} guide={guide} snippet={snippet} />)}
      </ul> : <><p>Try a shorter search, like “deposit”, “recovery phrase” or “timer”.</p>
        <Button onClick={clearSearch}>Browse all guides</Button></>}
    </section> : <>
      <nav className="help-topic-shortcuts" aria-label="Jump to a topic">
        {topics.map(topic => <button type="button" key={topic.id} onClick={() => jumpTo(topic.id)}>
          {topic.title}<ChevronDown aria-hidden="true" />
        </button>)}
      </nav>
      <div className="help-topics">{topics.map(topic => <section key={topic.id}>
        <h2 id={topic.id} tabIndex={-1}>{topic.title}</h2>
        <ul className="guide-list">{topicGuides(topic)
          .map(guide => <GuideLink key={guide.id} guide={guide} />)}</ul>
      </section>)}</div>
    </>}
  </main>;
}

function Article({ guide, heading }: { guide: Guide; heading: RefObject<HTMLHeadingElement | null> }) {
  const sections = guide.sections.map((title, i) => ({ title, id: `guide-section-${i + 1}` }));
  return <div className="guide-layout">
    <article data-guide={guide.id}>
      <h1 tabIndex={-1} ref={heading}>{guide.title}</h1>
      <p className="guide-intro">{guide.intro}</p>
      {sections.length > 1 && <JumpMenu label="Jump to a section" items={sections} />}
      <div className="guide-body" dangerouslySetInnerHTML={{ __html: guide.html }} />
    </article>
    {sections.length > 1 && <nav className="guide-contents" aria-label="In this guide">
      <h2>In this guide</h2>
      {sections.map(section => <button type="button" key={section.id} onClick={() => jumpTo(section.id)}>{section.title}</button>)}
    </nav>}
  </div>;
}

export default function HelpCenter({ route }: { route: string }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const heading = useRef<HTMLHeadingElement>(null);
  const [query, setQuery] = useState("");
  const guide = resolveGuide(route);
  const technicalIndex = route === insideArket.id;
  const title = technicalIndex ? insideArket.title : guide?.title;

  useLayoutEffect(() => {
    const surface = dialog.current!;
    const priorTitle = document.title;
    surface.showModal();
    return () => {
      surface.close();
      document.title = priorTitle;
      document.querySelector<HTMLElement>("[data-help-trigger]")?.focus({ preventScroll: true });
    };
  }, []);
  useLayoutEffect(() => {
    document.title = title ? `${title} · Arket Help Center` : "Arket Help Center";
    dialog.current?.scrollTo(0, 0);
    heading.current?.focus({ preventScroll: true });
  }, [route, title]);

  return <dialog ref={dialog} className="help-center" aria-label="Arket Help Center"
    onCancel={event => { event.preventDefault(); returnToArket(); }}>
    <header className="help-bar"><div>
      <a className="help-brand" href="#help" aria-label="Arket Help Center home" onClick={() => setQuery("")}>
        <Brand /><span>Help Center</span>
      </a>
      <Button variant="quiet" onClick={returnToArket}>Return to Arket<ArrowUpRight aria-hidden="true" /></Button>
    </div></header>
    {route === "" ? <GuideDirectory query={query} setQuery={setQuery} heading={heading} /> :
      <main className="help-reader">
        <nav className="help-breadcrumbs" aria-label="Guide navigation">
          <a className="guide-back" href="#help"><ArrowLeft aria-hidden="true" />{query.trim() ? "Back to search results" : "All guides"}</a>
          {guide?.id.startsWith("how/") && <><ChevronRight aria-hidden="true" /><a href={`#help/${insideArket.id}`}>{insideArket.title}</a></>}
        </nav>
        {technicalIndex ? <section className="technical-directory" aria-label="Technical guides">
          <h1 tabIndex={-1} ref={heading}>{insideArket.title}</h1>
          <p className="guide-intro">Follow the Bitcoin through a trade, see what your wallet signs, or find out who can read a message.</p>
          <ul className="guide-list">{technicalGuides.map(({ guide, summary }) =>
            <GuideLink key={guide.id} guide={guide} snippet={summary} />)}</ul>
        </section> : guide ? <Article guide={guide} heading={heading} /> : <><h1 tabIndex={-1} ref={heading}>Guide unavailable</h1>
          <p>This link doesn’t match a guide in this version of Arket.</p></>}
      </main>}
  </dialog>;
}
