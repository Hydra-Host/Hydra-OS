// The text part follows the layout rules of html-to-text, and email-rendering.spec.ts pins it:
// change a rule only with the snapshots.

export interface TextBlock {
  readonly text: string;
  readonly leading: number;
  readonly trailing: number;
}

// Only these characters separate words: U+00A0 and the other Unicode spaces stay inside a word.
const WORD = /[^ \t\r\n\f\u{200B}]+/gu;

function words(value: string): string[] {
  return value.match(WORD) ?? [];
}

export function textBlock(content: string, leading = 2, trailing = 2): TextBlock {
  return { text: words(content).join(' '), leading, trailing };
}

export function headingBlock(content: string): TextBlock {
  const upperCased = words(content).map((word) => word.toUpperCase());
  return { text: upperCased.join(' '), leading: 3, trailing: 2 };
}

// An empty block adds its line breaks only once the stack already has text.
export function stackBlocks(blocks: readonly TextBlock[], leading = 2, trailing = 2): TextBlock {
  let text = '';
  let ownLeading = leading;
  let pending = 0;
  for (const block of blocks) {
    const lineBreaks = Math.max(pending, block.leading);
    if (text) {
      text += '\n'.repeat(lineBreaks) + block.text;
    } else {
      text = block.text;
      ownLeading = lineBreaks;
    }
    pending = block.trailing;
  }
  return { text, leading: ownLeading, trailing: Math.max(pending, trailing) };
}

// A link shows its address after the label unless the address is empty, a fragment, or the label itself.
export function linkText(label: string, href: string): string {
  const address = href.replace(/^mailto:/, '');
  const hidden = address === '' || address.startsWith('#') || address === words(label).join('');
  return hidden ? label : `${label} ${address}`;
}
