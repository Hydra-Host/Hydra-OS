import { describe, expect, it } from 'vitest';
import {
  CreateDeploymentProjectRequestSchema,
  DEPLOYMENT_PROJECT_NAME_MAX,
  UpdateDeploymentProjectRequestSchema,
  deploymentProjectNameInputSchema,
} from '../deployments-projects';

function createNameIssues(name: string): string[] {
  const result = CreateDeploymentProjectRequestSchema.safeParse({ name });
  return result.success ? [] : result.error.issues.map((issue) => issue.message);
}

function updateNameIssues(name: string): string[] {
  const result = UpdateDeploymentProjectRequestSchema.safeParse({ name, isDefault: false });
  return result.success ? [] : result.error.issues.map((issue) => issue.message);
}

describe('CreateDeploymentProjectRequestSchema.name', () => {
  it('trims surrounding whitespace', () => {
    expect(CreateDeploymentProjectRequestSchema.parse({ name: '  Fleet A  ' }).name).toBe('Fleet A');
  });

  it.each([
    ['empty', ''],
    ['whitespace only', '   '],
  ])('rejects an %s name as required', (_label, name) => {
    expect(createNameIssues(name)).toEqual(['Project name is required']);
  });

  it('accepts 100 characters', () => {
    expect(createNameIssues('a'.repeat(100))).toEqual([]);
  });

  it('accepts 100 characters with surrounding whitespace', () => {
    expect(createNameIssues(` ${'a'.repeat(100)} `)).toEqual([]);
  });

  it('rejects 101 characters with the limit in the message', () => {
    expect(createNameIssues('a'.repeat(101))).toEqual(['Project name must be at most 100 characters']);
  });

  it('rejects the 300-character name that created a blank project', () => {
    expect(createNameIssues('v'.repeat(300))).toEqual(['Project name must be at most 100 characters']);
  });
});

describe('UpdateDeploymentProjectRequestSchema.name', () => {
  it('trims surrounding whitespace', () => {
    expect(UpdateDeploymentProjectRequestSchema.parse({ name: '  Fleet A  ', isDefault: true }).name).toBe('Fleet A');
  });

  it('rejects a whitespace-only name as required', () => {
    expect(updateNameIssues('   ')).toEqual(['Project name is required']);
  });

  it('accepts 100 characters and rejects 101', () => {
    expect(updateNameIssues('a'.repeat(100))).toEqual([]);
    expect(updateNameIssues('a'.repeat(101))).toEqual(['Project name must be at most 100 characters']);
  });
});

// The web forms use DEPLOYMENT_PROJECT_NAME_MAX as the input's maxLength, so it must equal
// the bound the schema enforces.
describe('DEPLOYMENT_PROJECT_NAME_MAX', () => {
  it('is the longest name the schema accepts', () => {
    expect(createNameIssues('a'.repeat(DEPLOYMENT_PROJECT_NAME_MAX))).toEqual([]);
    expect(createNameIssues('a'.repeat(DEPLOYMENT_PROJECT_NAME_MAX + 1))).toHaveLength(1);
  });
});

describe('DeploymentProjectNameSchema plain text rule', () => {
  it.each([
    ['<b>x</b>', 'Project name contains characters that are not allowed: < > /'],
    ['say "hi"', 'Project name contains characters that are not allowed: "'],
    ["it's", "Project name contains characters that are not allowed: '"],
    ['a/b', 'Project name contains characters that are not allowed: /'],
    ['a&amp;b', 'Project name contains characters that are not allowed: &amp;'],
    ['a\u2067b', 'Project name contains characters that are not allowed: U+2067'],
  ])('refuses %j on create and update', (name, message) => {
    expect(createNameIssues(name)).toEqual([message]);
    expect(updateNameIssues(name)).toEqual([message]);
  });

  it('keeps accepting an ordinary project name', () => {
    expect(createNameIssues('Fleet A (2025) - east')).toEqual([]);
  });

  it('lets an update leave the name out', () => {
    expect(UpdateDeploymentProjectRequestSchema.safeParse({ isDefault: false }).success).toBe(true);
  });

  it('keeps an unchanged stored name through the input schema and refuses a changed one', () => {
    const schema = deploymentProjectNameInputSchema('legacy/name');
    expect(schema.safeParse(' legacy/name ').success).toBe(true);
    expect(schema.safeParse('other/name').success).toBe(false);
  });
});
