import { describe, expect, it } from 'vitest';
import { protoFieldNames, protoMessageFields } from './proto-parse.utils.js';

describe('protoMessageFields', () => {
  it('reads a field that shares the line with the opening brace', () => {
    expect(protoFieldNames('message One { string foo = 1;\n  int32 bar = 2;\n}', 'One')).toEqual(['foo', 'bar']);
  });

  it('reads repeated and optional fields of a multi-line message and stops at the closing brace', () => {
    const proto =
      'message Two {\n  repeated string a = 1;\n  optional int32 b = 2;\n}\nmessage Three {\n  string c = 3;\n}\n';
    expect(protoMessageFields(proto, 'Two')).toEqual([
      { repeated: true, optional: false, type: 'string', name: 'a', number: 1 },
      { repeated: false, optional: true, type: 'int32', name: 'b', number: 2 },
    ]);
  });

  it('throws for a message that is not in the text', () => {
    expect(() => protoFieldNames('message One {\n}\n', 'Missing')).toThrow('proto message not found: Missing');
  });
});
