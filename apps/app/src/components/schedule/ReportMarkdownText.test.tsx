// @vitest-environment jsdom

import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import { ReportMarkdownText } from './ReportMarkdownText';

afterEach(cleanup);

describe.each([false, true])('ReportMarkdownText (compact: %s)', (compact) => {
  it.each(['\n', '\r\n'])('keeps line breaks and counts each internal blank line (%j)', (newline) => {
    const text = ['', '  ', '**A**', 'B', '', 'C', ' \t', '', 'D', '', ''].join(newline);
    const { container } = render(<ReportMarkdownText text={text} compact={compact} />);
    const blocks = Array.from(container.firstElementChild!.children);

    expect(blocks.map((block) => block.tagName)).toEqual(['P', 'DIV', 'P', 'DIV', 'DIV', 'P']);
    expect(blocks[0].textContent).toBe('A\nB');
    expect(blocks[0].classList.contains('whitespace-pre-wrap')).toBe(true);
    expect(blocks[0].querySelector('strong')?.textContent).toBe('A');
    expect(blocks[2].textContent).toBe('C');
    expect(blocks[5].textContent).toBe('D');
    for (const index of [1, 3, 4]) {
      expect(blocks[index].getAttribute('aria-hidden')).toBe('true');
      expect(blocks[index].querySelector('br')).not.toBeNull();
    }
  });

  it('preserves gaps between Markdown blocks and keeps inline links', () => {
    const { container } = render(
      <ReportMarkdownText text={'## Highlights\n\n- Visit https://example.test/report\n- **Defense**\n\n1. Recap'} compact={compact} />
    );
    expect(Array.from(container.firstElementChild!.children, (block) => block.tagName))
      .toEqual(['DIV', 'DIV', 'UL', 'DIV', 'OL']);
    expect(container.querySelectorAll('[aria-hidden="true"] > br')).toHaveLength(2);
    expect(screen.getByRole('link').getAttribute('href')).toBe('https://example.test/report');
    expect(container.querySelector('li strong')?.textContent).toBe('Defense');
  });

  it('renders no blocks for whitespace-only input', () => {
    const { container } = render(<ReportMarkdownText text={' \n\t\n '} compact={compact} />);
    expect(container.firstElementChild?.children).toHaveLength(0);
  });
});
