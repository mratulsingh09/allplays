import { Fragment, type ReactNode } from 'react';

const headingPattern = /^(#{1,4})\s+(.+)$/;
const orderedPattern = /^\d+\.\s+/;
const bulletPattern = /^[-*]\s+/;

export function ReportMarkdownText({ text, compact = false }: { text: string; compact?: boolean }) {
  const lines = String(text || '').split(/\r?\n/);
  const blocks: ReactNode[] = [];
  let index = 0;
  let end = lines.length;
  while (index < end && !lines[index].trim()) index += 1;
  while (end > index && !lines[end - 1].trim()) end -= 1;

  while (index < end) {
    const trimmed = lines[index].trim();

    if (!trimmed) {
      blocks.push(<div key={`blank-${index}`} aria-hidden="true"><br /></div>);
      index += 1;
      continue;
    }

    const headingMatch = trimmed.match(headingPattern);
    if (headingMatch) {
      blocks.push(
        <div key={`heading-${index}`} className="font-black text-gray-950">
          {renderReportInlineMarkdown(headingMatch[2], `heading-${index}`)}
        </div>
      );
      index += 1;
      continue;
    }

    if (orderedPattern.test(trimmed)) {
      const items: ReactNode[] = [];
      while (index < end && orderedPattern.test(lines[index].trim())) {
        const item = lines[index].trim().replace(orderedPattern, '');
        items.push(<li key={`ordered-${index}`}>{renderReportInlineMarkdown(item, `ordered-${index}`)}</li>);
        index += 1;
      }
      blocks.push(<ol key={`ordered-list-${index}`} className="list-decimal pl-5">{items}</ol>);
      continue;
    }

    if (bulletPattern.test(trimmed)) {
      const items: ReactNode[] = [];
      while (index < end && bulletPattern.test(lines[index].trim())) {
        const item = lines[index].trim().replace(bulletPattern, '');
        items.push(<li key={`bullet-${index}`}>{renderReportInlineMarkdown(item, `bullet-${index}`)}</li>);
        index += 1;
      }
      blocks.push(<ul key={`bullet-list-${index}`} className="list-disc pl-5">{items}</ul>);
      continue;
    }

    const start = index;
    const paragraph: ReactNode[] = [];
    while (index < end) {
      const next = lines[index].trim();
      if (!next || headingPattern.test(next) || orderedPattern.test(next) || bulletPattern.test(next)) break;
      if (index > start) paragraph.push('\n');
      paragraph.push(...renderReportInlineMarkdown(lines[index], `paragraph-${index}`));
      index += 1;
    }
    blocks.push(<p key={`paragraph-${start}`} className="whitespace-pre-wrap">{paragraph}</p>);
  }

  return (
    <div className={`${compact ? 'mt-1 text-sm leading-5' : 'mt-2 text-sm leading-6'} font-semibold text-gray-700`}>
      {blocks}
    </div>
  );
}

function renderReportInlineMarkdown(text: string, keyPrefix: string): ReactNode[] {
  const nodes: ReactNode[] = [];
  const pattern = /(\*\*[^*]+?\*\*|__[^_]+?__|`[^`]+?`|https?:\/\/[^\s)]+)/g;
  let lastIndex = 0;
  let match: RegExpExecArray | null;

  while ((match = pattern.exec(text)) !== null) {
    if (match.index > lastIndex) {
      nodes.push(<Fragment key={`${keyPrefix}-text-${lastIndex}`}>{text.slice(lastIndex, match.index)}</Fragment>);
    }

    const token = match[0];
    const key = `${keyPrefix}-token-${match.index}`;
    if ((token.startsWith('**') && token.endsWith('**')) || (token.startsWith('__') && token.endsWith('__'))) {
      nodes.push(<strong key={key} className="font-black text-gray-950">{token.slice(2, -2)}</strong>);
    } else if (token.startsWith('`') && token.endsWith('`')) {
      nodes.push(<code key={key} className="rounded bg-gray-100 px-1 py-0.5 font-mono text-[0.82em] text-gray-800">{token.slice(1, -1)}</code>);
    } else {
      nodes.push(
        <a key={key} href={token} target="_blank" rel="noreferrer" className="break-all font-black text-primary-700 underline decoration-primary-200 underline-offset-2">
          {token}
        </a>
      );
    }
    lastIndex = pattern.lastIndex;
  }

  if (lastIndex < text.length) {
    nodes.push(<Fragment key={`${keyPrefix}-text-tail`}>{text.slice(lastIndex)}</Fragment>);
  }

  return nodes;
}
