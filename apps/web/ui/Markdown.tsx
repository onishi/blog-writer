import { Fragment, type ReactNode } from "react";
import { type Inline, parseBlock } from "./markdown.ts";

function inline(xs: Inline[]): ReactNode {
  return xs.map((x, i) => {
    switch (x.t) {
      case "text":
        return <Fragment key={i}>{x.v}</Fragment>;
      case "br":
        return <br key={i} />;
      case "strong":
        return <strong key={i}>{inline(x.c)}</strong>;
      case "em":
        return <em key={i}>{inline(x.c)}</em>;
      case "code":
        return <code key={i}>{x.v}</code>;
      case "link":
        return (
          <a key={i} href={x.href} target="_blank" rel="noopener noreferrer" onClick={(e) => e.stopPropagation()}>
            {inline(x.c)}
          </a>
        );
    }
  });
}

/** One body block, previewed. */
export function MarkdownBlock({ text }: { text: string }) {
  const b = parseBlock(text);
  switch (b.t) {
    case "heading": {
      const H = `h${Math.min(6, b.level + 1)}` as "h2";
      return <H className="md-h">{inline(b.c)}</H>;
    }
    case "para":
      return <p className="md-p">{inline(b.c)}</p>;
    case "list": {
      const L = b.ordered ? "ol" : "ul";
      return (
        <L className="md-list">
          {b.items.map((it, i) => (
            <li key={i}>{inline(it)}</li>
          ))}
        </L>
      );
    }
    case "quote":
      return <blockquote className="md-quote">{inline(b.c)}</blockquote>;
    case "code":
      return <pre className="md-code">{b.v}</pre>;
    case "hr":
      return <hr />;
  }
}
