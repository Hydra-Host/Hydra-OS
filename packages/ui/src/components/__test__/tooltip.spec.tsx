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

  it('exposes role="tooltip" and links aria-describedby on the trigger when open', () => {
    act(() =>
      root.render(
        <TooltipProvider delayDuration={0}>
          <Tooltip open={true}>
            <TooltipTrigger asChild>
              <span tabIndex={0} aria-describedby="existing-note">
                Maintenance zone
              </span>
            </TooltipTrigger>
            <TooltipContent>PDU swap</TooltipContent>
          </Tooltip>
        </TooltipProvider>,
      ),
    );

    const trigger = host.querySelector('[data-base-ui-tooltip-trigger]') ?? host.querySelector('span');
    const popup = document.body.querySelector('[role="tooltip"]');
    expect(popup).not.toBeNull();
    expect(popup?.textContent).toBe('PDU swap');
    expect(popup?.id).toBeTruthy();
    expect(trigger?.getAttribute('tabindex')).toBe('0');
    const describedBy = trigger?.getAttribute('aria-describedby')?.split(' ') ?? [];
    expect(describedBy).toContain('existing-note');
    expect(describedBy).toContain(popup?.id);
  });

  it('omits the tooltip id from aria-describedby while closed', () => {
    act(() =>
      root.render(
        <TooltipProvider delayDuration={0}>
          <Tooltip open={false}>
            <TooltipTrigger asChild>
              <span tabIndex={0}>Maintenance zone</span>
            </TooltipTrigger>
            <TooltipContent>PDU swap</TooltipContent>
          </Tooltip>
        </TooltipProvider>,
      ),
    );

    const trigger = host.querySelector('span');
    expect(trigger?.getAttribute('aria-describedby')).toBeNull();
    expect(document.body.querySelector('[role="tooltip"]')).toBeNull();
  });
});
