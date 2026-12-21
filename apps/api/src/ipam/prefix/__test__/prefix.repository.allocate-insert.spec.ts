// Proves the allocateNextPrefix INSERT names as many columns as it binds values, since a mocked query never would.
import { Test } from '@nestjs/testing';
import { DesignationOperatorPolicy } from 'src/common/authz/operator-policy';
import { ContextService } from 'src/common/context/context.service';
import { PrismaClient } from 'src/prisma/prisma.client';
import { describe, expect, it, vi } from 'vitest';
import { ORG_ID, TestContextService } from '../../__test__/test-context-service';
import { captureSql, type CapturedSql } from '../../__test__/sql-capture';
import { PrefixRepository } from '../prefix.repository';

const splitTopLevel = (list: string): string[] => {
  const parts: string[] = [];
  let depth = 0;
  let current = '';
  for (const char of list) {
    if (char === '(') depth += 1;
    if (char === ')') depth -= 1;
    if (char === ',' && depth === 0) {
      parts.push(current.trim());
      current = '';
    } else {
      current += char;
    }
  }
  if (current.trim()) parts.push(current.trim());
  return parts;
};

const parseInsert = (sql: string) => {
  const match = /INSERT INTO "Prefix"\s*\(([\s\S]*?)\)\s*VALUES\s*\(([\s\S]*?)\)\s*RETURNING/.exec(sql);
  if (!match) throw new Error('allocate INSERT not found');
  return { columns: splitTopLevel(match[1]), expressions: splitTopLevel(match[2]) };
};

describe('PrefixRepository.allocateNextPrefix INSERT shape', () => {
  it('binds exactly one value expression per named column', async () => {
    const captured: CapturedSql[] = [];
    const childRow = {
      id: 'child-1',
      prefix: '10.0.0.0/25',
      status: 'ACTIVE',
      role: null,
      zoneId: null,
      organizationId: ORG_ID,
      vrfId: null,
      parentId: 'parent-1',
      vlanId: null,
    };
    const txQueryRaw = vi.fn(async (first: TemplateStringsArray, ...rest: unknown[]) => {
      const query = captureSql(first, rest);
      captured.push(query);
      if (captured.length === 1) return [{ prefix: '10.0.0.0/24', vrfId: null, organizationId: ORG_ID }];
      if (captured.length === 2) return [];
      return [childRow];
    });
    const tx = { $queryRaw: txQueryRaw, $executeRaw: vi.fn(), changelog: { create: vi.fn().mockResolvedValue({}) } };

    const moduleRef = await Test.createTestingModule({
      providers: [
        PrefixRepository,
        { provide: PrismaClient, useValue: { $transaction: (cb: (t: typeof tx) => unknown) => cb(tx) } },
        { provide: ContextService, useValue: new TestContextService(new DesignationOperatorPolicy()) },
      ],
    }).compile();

    await moduleRef.get(PrefixRepository).allocateNextPrefix('parent-1', { targetMask: 25 });

    const insert = captured.find((query) => query.sql.includes('INSERT INTO "Prefix"'));
    expect(insert).toBeDefined();
    const { columns, expressions } = parseInsert(insert!.sql);
    expect(columns).toEqual([
      'id',
      'prefix',
      'status',
      'role',
      '"zoneId"',
      '"organizationId"',
      '"vrfId"',
      '"parentId"',
      '"vlanId"',
      '"createdAt"',
      '"updatedAt"',
    ]);
    expect(expressions).toHaveLength(columns.length);
  });
});
