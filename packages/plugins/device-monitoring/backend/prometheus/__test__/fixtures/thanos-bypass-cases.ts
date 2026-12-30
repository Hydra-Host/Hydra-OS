export interface ThanosLiveResult {
  description: string;
  query?: string;
  matchSelectors?: string[];
  thanosReturnedHostnames: string[];
  thanosSeriesCount?: number;
  expectedViolationKind: 'missing_hostname' | 'unauthorized_hostname' | 'negative_matcher' | 'open_regex';
  expectedViolatingHostname?: string;
  expectedNegativeOperator?: '!=' | '!~';
}

export const BYPASS_1_MULTI_HOSTNAME_OR: ThanosLiveResult = {
  description: 'Multi-hostname OR expression — old validator only checked the first clause',
  query:
    'additional_device_support{hostname="2397"} or additional_device_support{hostname="2028"} or additional_device_support{hostname="2823"}',
  thanosReturnedHostnames: ['2397'],
  expectedViolationKind: 'unauthorized_hostname',
  expectedViolatingHostname: '2028',
};

export const BYPASS_2_NO_HOSTNAME_FILTER: ThanosLiveResult = {
  description: 'Aggregation with no hostname filter — old validator returned early on regex miss',
  query: 'count by (hostname) (additional_device_support)',
  thanosReturnedHostnames: ['1174', '1176', '1179', '1181', '1464', '1515', '1594', '1732', '1833', '1836'],
  expectedViolationKind: 'missing_hostname',
};

export const BYPASS_3_NEGATIVE_MATCHER: ThanosLiveResult = {
  description: 'Negative hostname matcher != — old validator regex did not match != operator',
  query: 'count by (hostname) (additional_device_support{hostname!="0"})',
  thanosReturnedHostnames: ['1174', '1176', '1179', '1181', '1464', '1515', '1594', '1732', '1833', '1836'],
  expectedViolationKind: 'negative_matcher',
  expectedNegativeOperator: '!=',
};

export const BYPASS_4_SERIES_MATCH_PARAM: ThanosLiveResult = {
  description: '/series endpoint with match[] — old service never called the hostname validator for this path',
  matchSelectors: ['{hostname=~"2397|2028|2823"}'],
  thanosReturnedHostnames: ['2028', '2397', '2823'],
  thanosSeriesCount: 2438,
  expectedViolationKind: 'unauthorized_hostname',
  expectedViolatingHostname: '2028',
};

export interface ControlCharacterSeparator {
  name: string;
  separator: string;
}

export const CONTROL_CHARACTER_SEPARATORS: readonly ControlCharacterSeparator[] = [
  { name: 'CR', separator: '\r' },
  { name: 'VT', separator: '\u000b' },
  { name: 'FF', separator: '\u000c' },
  { name: 'NEL', separator: '\u0085' },
  { name: 'U+2028', separator: '\u2028' },
  { name: 'U+2029', separator: '\u2029' },
  { name: 'NUL', separator: '\u0000' },
  { name: 'DEL', separator: '\u007f' },
];

export const SECOND_SELECTOR = 'count by (hostname) (up)';

export const UNTERMINATED_STRING_QUERIES: readonly string[] = [
  '"',
  "'",
  '"abc\\"',
  'up{hostname="2397"} + "tail',
];
