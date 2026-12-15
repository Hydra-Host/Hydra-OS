import { readFileSync } from 'node:fs';
import path from 'node:path';
import type { ServerApp } from 'storybook/internal/types';

const GUIDE = path.join(import.meta.dirname, '../src/docs/building-pages.mdx');

const HEADER = `# Hydra UI (@repo/ui): read before any UI work

Templates to copy, in this order. Call docs-show on the id, then read the file and keep its structure:
- overview-listing-page: apps/storybook/src/stories/overview/listing-page.tsx (list route: PageHeader, the table as the only card with the TableToolbar search + FilterBuilder pills above it — every filter is a pill, never a Select/Combobox dropdown beside the table, detail Sheet on row click)
- overview-inner-page: apps/storybook/src/stories/overview/inner-page.tsx (detail route: PageHeader with meta row and the tag editor in its tags slot, one tab strip, card columns per tab)
- overview-all-components: apps/storybook/src/stories/overview/components-at-a-glance.tsx (every primitive rendered once)

Shared pieces every page uses; call docs-show before using them:
- data-display-linkchip: LinkChip / Chip (@repo/ui/components/link-chip) — every foreign key renders as a link chip, never a bare id
- data-display-detailsection: SummaryRow / DetailSection (@repo/ui/components/detail-section) — label/value rows; null or empty renders the em dash
- data-display-metadatafacts: MetadataFacts (@repo/ui/components/metadata-facts) — the body of the Metadata tab, the last tab on every detail page; the only place a UUID appears
- overlay-entitypanel: EntityPanelSheet / Header / Counts / Footer (@repo/ui/components/entity-panel) — the row side panel every listing opens on row click

Call docs-show on every component before using any of its props. The page recipe below is Guides → Building Pages (docs id guides-building-pages--docs).`;

export function teachingInstructions(): string {
  const guide = readFileSync(GUIDE, 'utf8')
    .split('\n')
    .filter((line) => !line.startsWith('import ') && !line.startsWith('<Meta '))
    .join('\n')
    .trim();
  return `${HEADER}\n\n${guide}`;
}

// JSON-RPC responses arrive as plain JSON or as SSE `data:` lines; only the initialize result carries instructions.
export function withInstructions(body: string, text: string): string {
  return body.replace(/^(data: )?(\{.*\})$/gm, (line, prefix: string | undefined, json: string) => {
    const message: unknown = JSON.parse(json);
    if (typeof message !== 'object' || message === null || !('result' in message)) return line;
    const { result } = message;
    if (typeof result !== 'object' || result === null || !('instructions' in result)) return line;
    if (typeof result.instructions !== 'string') return line;
    result.instructions = `${text}\n\n${result.instructions}`;
    return `${prefix ?? ''}${JSON.stringify(message)}`;
  });
}

export const experimental_devServer = (app: ServerApp): ServerApp => {
  const text = teachingInstructions();
  app.post('/mcp', (_req, res, next) => {
    const chunks: Buffer[] = [];
    const end = res.end.bind(res);
    res.write = (chunk: Uint8Array | string) => {
      chunks.push(Buffer.from(chunk));
      return true;
    };
    res.end = (chunk?: Uint8Array | string | (() => void)) => {
      if (chunk && typeof chunk !== 'function') chunks.push(Buffer.from(chunk));
      res.removeHeader('content-length');
      return end(withInstructions(Buffer.concat(chunks).toString('utf8'), text));
    };
    next();
  });
  return app;
};
