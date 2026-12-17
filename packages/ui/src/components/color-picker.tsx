import { Slider as BaseSlider } from '@base-ui/react/slider';
import { Check, Pipette, X } from 'lucide-react';
import * as React from 'react';

import { Button } from './button';
import { cssColor } from './color-swatch';
import { Input } from './input';
import { Popover, PopoverContent, PopoverTrigger } from './popover';
import { cn } from './utils';

const PALETTE_COLUMNS = 9;
const PALETTE_KEY_STEPS: Record<string, number> = {
  ArrowRight: 1,
  ArrowLeft: -1,
  ArrowDown: PALETTE_COLUMNS,
  ArrowUp: -PALETTE_COLUMNS,
};

// One shared palette, so imported and locally made colors match.
export const COLOR_PALETTE = [
  { hex: 'aa1409', name: 'Dark Red' },
  { hex: 'f44336', name: 'Red' },
  { hex: 'e91e63', name: 'Pink' },
  { hex: 'ffe4e1', name: 'Rose' },
  { hex: 'ff66ff', name: 'Fuchsia' },
  { hex: '9c27b0', name: 'Purple' },
  { hex: '673ab7', name: 'Dark Purple' },
  { hex: '3f51b5', name: 'Indigo' },
  { hex: '2196f3', name: 'Blue' },
  { hex: '03a9f4', name: 'Light Blue' },
  { hex: '00bcd4', name: 'Cyan' },
  { hex: '009688', name: 'Teal' },
  { hex: '00ffff', name: 'Aqua' },
  { hex: '2f6a31', name: 'Dark Green' },
  { hex: '4caf50', name: 'Green' },
  { hex: '8bc34a', name: 'Light Green' },
  { hex: 'cddc39', name: 'Lime' },
  { hex: 'ffeb3b', name: 'Yellow' },
  { hex: 'ffc107', name: 'Amber' },
  { hex: 'ff9800', name: 'Orange' },
  { hex: 'ff5722', name: 'Dark Orange' },
  { hex: '795548', name: 'Brown' },
  { hex: 'c0c0c0', name: 'Light Grey' },
  { hex: '9e9e9e', name: 'Grey' },
  { hex: '607d8b', name: 'Dark Grey' },
  { hex: '111111', name: 'Black' },
  { hex: 'ffffff', name: 'White' },
] as const;

const HEX_COLOR = /^[0-9a-f]{6}$/;

/** Bare lowercase 6-digit hex, or null when the text is not a complete color. */
export function parseHexColor(text: string): string | null {
  const hex = text.trim().replace(/^#/, '').toLowerCase();
  return HEX_COLOR.test(hex) ? hex : null;
}

/** Hue 0-360, saturation and value 0-1. */
export interface Hsv {
  h: number;
  s: number;
  v: number;
}

export function hexToHsv(hex: string): Hsv {
  const r = parseInt(hex.slice(0, 2), 16) / 255;
  const g = parseInt(hex.slice(2, 4), 16) / 255;
  const b = parseInt(hex.slice(4, 6), 16) / 255;
  const max = Math.max(r, g, b);
  const delta = max - Math.min(r, g, b);
  let h = 0;
  if (delta > 0) {
    if (max === r) h = ((g - b) / delta) % 6;
    else if (max === g) h = (b - r) / delta + 2;
    else h = (r - g) / delta + 4;
    h = (h * 60 + 360) % 360;
  }
  return { h, s: max === 0 ? 0 : delta / max, v: max };
}

export function hsvToHex({ h, s, v }: Hsv): string {
  const c = v * s;
  const x = c * (1 - Math.abs(((h / 60) % 2) - 1));
  const m = v - c;
  const sector = Math.floor(h / 60) % 6;
  const [r = 0, g = 0, b = 0] = [
    [c, x, 0],
    [x, c, 0],
    [0, c, x],
    [0, x, c],
    [x, 0, c],
    [c, 0, x],
  ][sector] ?? [0, 0, 0];
  return [r, g, b]
    .map((channel) =>
      Math.round((channel + m) * 255)
        .toString(16)
        .padStart(2, '0'),
    )
    .join('');
}

const clamp01 = (n: number) => Math.min(1, Math.max(0, n));

// Chromium-only screen sampler; the button hides where the API is absent.
declare global {
  interface Window {
    EyeDropper?: new () => { open(): Promise<{ sRGBHex: string }> };
  }
}

export interface ColorPickerProps {
  /** Bare hex ("f44336"); a leading '#' is tolerated on input. Empty string means no color. */
  value: string;
  onChange: (value: string) => void;
  id?: string;
  disabled?: boolean;
  'aria-invalid'?: boolean;
}

/** Emits bare lowercase hex (the stored form). */
export function ColorPicker({ value, onChange, id, disabled, 'aria-invalid': ariaInvalid }: ColorPickerProps) {
  const [open, setOpen] = React.useState(false);
  const selected = parseHexColor(value);
  const paletteName = COLOR_PALETTE.find((entry) => entry.hex === selected)?.name;

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <Button
          id={id}
          type="button"
          variant="outline"
          disabled={disabled}
          aria-invalid={ariaInvalid}
          aria-haspopup="dialog"
          className="h-10 w-full justify-start gap-2 font-mono font-normal"
        >
          <span
            className="border-border-dim size-4 shrink-0 rounded-full border"
            style={{ backgroundColor: cssColor(selected) }}
          />
          {selected ? (
            <>
              <span>#{selected}</span>
              {paletteName && <span className="text-text-muted">{paletteName}</span>}
            </>
          ) : (
            <span className="text-text-dim">No color</span>
          )}
        </Button>
      </PopoverTrigger>
      <PopoverContent align="start" className="w-72 p-3">
        {open && <ColorPickerPanel value={selected} onChange={onChange} onPick={() => setOpen(false)} />}
      </PopoverContent>
    </Popover>
  );
}

interface ColorPickerPanelProps {
  value: string | null;
  onChange: (value: string) => void;
  /** A palette swatch or Clear also closes the popover; canvas and slider edits keep it open. */
  onPick: () => void;
}

// Mounted only while open, so the HSV working state always starts from the current value.
function ColorPickerPanel({ value, onChange, onPick }: ColorPickerPanelProps) {
  const [hsv, setHsv] = React.useState<Hsv>(() => (value ? hexToHsv(value) : { h: 0, s: 1, v: 1 }));
  const [draft, setDraft] = React.useState(value ? `#${value}` : '');
  const eyeDropper = typeof window === 'undefined' ? undefined : window.EyeDropper;

  const commit = (next: Hsv) => {
    setHsv(next);
    const hex = hsvToHex(next);
    setDraft(`#${hex}`);
    onChange(hex);
  };

  const setHex = (hex: string) => {
    setHsv(hexToHsv(hex));
    setDraft(`#${hex}`);
    onChange(hex);
  };

  const onDraftChange = (text: string) => {
    setDraft(text);
    const hex = parseHexColor(text);
    if (hex) setHex(hex);
  };

  // Listbox pattern: one tab stop, arrows move focus and selection across the 9-column grid.
  const paletteRef = React.useRef<HTMLDivElement>(null);
  const focusIndex = Math.max(
    0,
    COLOR_PALETTE.findIndex((entry) => entry.hex === value),
  );
  const onPaletteKeyDown = (event: React.KeyboardEvent<HTMLDivElement>) => {
    const step = PALETTE_KEY_STEPS[event.key];
    if (step === undefined) return;
    event.preventDefault();
    const next = (focusIndex + step + COLOR_PALETTE.length) % COLOR_PALETTE.length;
    const entry = COLOR_PALETTE[next];
    if (!entry) return;
    setHex(entry.hex);
    paletteRef.current?.querySelectorAll<HTMLButtonElement>('[role="option"]')[next]?.focus();
  };

  const sample = async () => {
    if (!eyeDropper) return;
    try {
      const result = await new eyeDropper().open();
      const hex = parseHexColor(result.sRGBHex);
      if (hex) setHex(hex);
    } catch {
      // The user pressed Escape; nothing to apply.
    }
  };

  return (
    <div className="space-y-3">
      <SaturationValueArea hsv={hsv} onChange={commit} />
      <HueSlider hue={hsv.h} onChange={(h) => commit({ ...hsv, h })} />
      <div className="flex items-center gap-2">
        {eyeDropper && (
          <Button
            type="button"
            variant="outline"
            size="icon"
            className="size-8 shrink-0"
            aria-label="Pick from screen"
            onClick={sample}
          >
            <Pipette className="size-4" />
          </Button>
        )}
        <Input
          value={draft}
          onChange={(event) => onDraftChange(event.target.value)}
          placeholder="#rrggbb"
          aria-label="Hex color"
          maxLength={7}
          className="h-8 font-mono text-xs"
        />
        {value && (
          <Button
            type="button"
            variant="ghost"
            size="sm"
            className="h-8 px-2 text-xs"
            onClick={() => {
              onChange('');
              onPick();
            }}
          >
            <X className="size-3" />
            Clear
          </Button>
        )}
      </div>
      <div
        ref={paletteRef}
        role="listbox"
        aria-label="Palette"
        className="grid grid-cols-9 gap-1.5"
        onKeyDown={onPaletteKeyDown}
      >
        {COLOR_PALETTE.map((entry, index) => {
          const active = entry.hex === value;
          return (
            <button
              key={entry.hex}
              type="button"
              role="option"
              aria-selected={active}
              aria-label={entry.name}
              title={entry.name}
              tabIndex={index === focusIndex ? 0 : -1}
              onClick={() => {
                setHex(entry.hex);
                onPick();
              }}
              className={cn(
                'border-border-dim focus-visible:ring-accent flex size-6 items-center justify-center rounded-sm border transition-transform hover:scale-110 focus:outline-none focus-visible:ring-2',
                active && 'ring-accent ring-2 ring-offset-1',
              )}
              style={{ backgroundColor: `#${entry.hex}` }}
            >
              {active && <Check className="size-3 text-white mix-blend-difference" />}
            </button>
          );
        })}
      </div>
    </div>
  );
}

function SaturationValueArea({ hsv, onChange }: { hsv: Hsv; onChange: (next: Hsv) => void }) {
  const areaRef = React.useRef<HTMLDivElement>(null);

  const moveTo = (event: { clientX: number; clientY: number }) => {
    const rect = areaRef.current?.getBoundingClientRect();
    if (!rect) return;
    onChange({
      h: hsv.h,
      s: clamp01((event.clientX - rect.left) / rect.width),
      v: 1 - clamp01((event.clientY - rect.top) / rect.height),
    });
  };

  const onPointerDown = (event: React.PointerEvent<HTMLDivElement>) => {
    event.preventDefault();
    event.currentTarget.setPointerCapture(event.pointerId);
    moveTo(event);
  };

  const onPointerMove = (event: React.PointerEvent<HTMLDivElement>) => {
    if (event.buttons === 1) moveTo(event);
  };

  return (
    <div
      ref={areaRef}
      role="presentation"
      aria-label="Saturation and brightness"
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      className="relative h-36 w-full cursor-crosshair touch-none rounded-sm"
      style={{
        background: `linear-gradient(0deg, #000, transparent), linear-gradient(90deg, #fff, transparent), hsl(${hsv.h}, 100%, 50%)`,
      }}
    >
      <span
        className="pointer-events-none absolute size-4 -translate-x-1/2 -translate-y-1/2 rounded-full border-2 border-white shadow-[0_0_0_1px_rgba(0,0,0,0.5)]"
        style={{ left: `${hsv.s * 100}%`, top: `${(1 - hsv.v) * 100}%`, backgroundColor: `#${hsvToHex(hsv)}` }}
      />
    </div>
  );
}

function HueSlider({ hue, onChange }: { hue: number; onChange: (hue: number) => void }) {
  return (
    <BaseSlider.Root
      value={hue}
      min={0}
      max={360}
      step={1}
      onValueChange={(next) => onChange(Array.isArray(next) ? (next[0] ?? 0) : next)}
      className="relative flex w-full touch-none items-center select-none"
    >
      <BaseSlider.Control className="flex w-full items-center">
        <BaseSlider.Track
          className="relative h-3 w-full grow rounded-full"
          style={{ background: 'linear-gradient(90deg, #f00, #ff0, #0f0, #0ff, #00f, #f0f, #f00)' }}
        >
          <BaseSlider.Thumb
            aria-label="Hue"
            className="border-border-dim bg-bg-primary focus-visible:ring-accent block size-4 rounded-full border-2 shadow focus-visible:ring-2 focus-visible:outline-none"
          />
        </BaseSlider.Track>
      </BaseSlider.Control>
    </BaseSlider.Root>
  );
}
