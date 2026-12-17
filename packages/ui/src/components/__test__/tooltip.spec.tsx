import { createRequire } from 'node:module';
import path from 'node:path';
import * as React from 'react';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';

// The provider context is not a public export; load the shipped file next to the public tooltip entry
// so the assertion reads the delay exactly as Base UI's trigger consumes it, whatever the install layout.
const tooltipEntry = createRequire(import.meta.url).resolve('@base-ui/react/tooltip');
const contextModule = (await vi.importActual<any>(
  path.join(path.dirname(tooltipEntry), 'provider/TooltipProviderContext.mjs'),
)) as { TooltipProviderContext: React.Context<number | undefined> };

import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from '../tooltip';

const host = document.createElement('div');
const root = createRoot(host);

afterEach(() => act(() => root.render(null)));

describe('TooltipProvider', () => {
  it("forwards delay to Base UI's Provider", () => {
    const probe: { value: number | string | undefined } = { value: 'unset' };
    function Reader() {
      probe.value = React.useContext(contextModule.TooltipProviderContext);
      return null;
    }
    act(() =>
      root.render(
        <TooltipProvider delay={500}>
          <Reader />
        </TooltipProvider>,
      ),
    );
    expect(probe.value).toBe(500);
  });

  it('forwards the delayDuration alias when delay is absent', () => {
    const probe: { value: number | string | undefined } = { value: 'unset' };
    function Reader() {
      probe.value = React.useContext(contextModule.TooltipProviderContext);
      return null;
    }
    act(() =>
      root.render(
        <TooltipProvider delayDuration={500}>
          <Reader />
        </TooltipProvider>,
      ),
    );
    expect(probe.value).toBe(500);
  });

  it("passes delay undefined through so the trigger falls back to Base UI's 600 ms default", () => {
    const probe: { value: number | string | undefined } = { value: 'unset' };
    function Reader() {
      probe.value = React.useContext(contextModule.TooltipProviderContext);
      return null;
    }
    act(() =>
      root.render(
        <TooltipProvider>
          <Reader />
        </TooltipProvider>,
      ),
    );
    expect(probe.value).toBeUndefined();
  });

  it('still mounts the tooltip under the provider', () => {
    act(() =>
      root.render(
        <TooltipProvider delayDuration={0}>
          <Tooltip>
            <TooltipTrigger>hover me</TooltipTrigger>
            <TooltipContent>tooltip body</TooltipContent>
          </Tooltip>
        </TooltipProvider>,
      ),
    );
    expect(host.textContent).toContain('hover me');
  });
});
