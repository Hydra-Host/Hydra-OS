import { z } from 'zod';

// eslint-disable-next-line no-control-regex -- intentional: the rule refuses control characters
export const SINGLE_LINE_PATTERN = /^[^\u0000-\u001F\u007F-\u009F]*$/;
// eslint-disable-next-line no-control-regex -- intentional: the rule refuses control characters
export const MULTI_LINE_PATTERN = /^[^\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F]*$/;

export interface LineTextMessages {
  /** Shown when the text is longer than the limit. */
  max?: string;
  /** Shown when the text holds a refused character. */
  pattern?: string;
}

export const singleLineText = (max: number, messages: LineTextMessages = {}) =>
  z
    .string()
    .max(max, messages.max)
    .regex(SINGLE_LINE_PATTERN, messages.pattern ?? 'must not contain control characters or line breaks');

export const multiLineText = (max: number, messages: LineTextMessages = {}) =>
  z
    .string()
    .max(max, messages.max)
    .regex(
      MULTI_LINE_PATTERN,
      messages.pattern ?? 'must not contain control characters other than tab and line breaks',
    );
