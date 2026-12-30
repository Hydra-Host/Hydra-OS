import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';

import {
  BadRequestException,
  HttpException,
  Injectable,
  NotFoundException,
  type OnModuleDestroy,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { BULK_UPSERT_TABLE_NAMES } from '@repo/api-client';
import { RETRYABLE_SQLSTATES } from '@repo/database';
import { changelogAuditQuery } from '@repo/database/changelog-audit';
import { DatabaseError, Pool } from 'pg';
import { from as copyFrom } from 'pg-copy-streams';
import { ContextService } from 'src/common/context/context.service';
import { Logger } from 'src/common/decorators/logger.decorator';
import { LoggerService } from 'src/logger/logger.service';
import { changelogActorFromContext } from 'src/prisma/changelog-actor';

import { BULK_UPSERT_TABLES } from './bulk-upsert.tables';

const MAX_HEADER_BYTES = 16 * 1024;
const STAGE = 'bulk_upsert_stage';

// generated columns cannot be written, so the csv must not carry them; a column is optional when it is nullable or has a default
const TABLE_COLUMNS = `
SELECT
  a.attname::text AS name,
  (a.atthasdef OR a.attidentity <> '' OR NOT a.attnotnull) AS optional,
  EXISTS (
    SELECT 1
    FROM pg_index i
    WHERE
      i.indrelid = a.attrelid
      AND i.indisprimary
      AND a.attnum = ANY (i.indkey)
  ) AS "primary"
FROM pg_attribute a
WHERE
  a.attrelid = $1::regclass
  AND a.attnum > 0
  AND NOT a.attisdropped
  AND a.attgenerated = ''`;

// unique, foreign key and exclusion violations, plus the transient states
const CONFLICT_SQLSTATES = new Set(['23505', '23503', '23P01', ...RETRYABLE_SQLSTATES]);

@Injectable()
export class BulkUpsertService implements OnModuleDestroy {
  private readonly pool: Pool;

  constructor(
    configService: ConfigService,
    private readonly contextService: ContextService,
    @Logger(BulkUpsertService.name) private readonly logger: LoggerService,
  ) {
    // COPY FROM STDIN needs the raw driver protocol, which the prisma adapter does not expose
    this.pool = new Pool({ connectionString: configService.getOrThrow<string>('DATABASE_URL'), max: 2 });
  }

  async onModuleDestroy(): Promise<void> {
    await this.pool.end();
  }

  // checks the csv header against the table, streams the rows into a temp copy, then upserts them in one transaction
  async upsert(table: string, body: Readable): Promise<{ table: string; rows: number }> {
    const name = BULK_UPSERT_TABLE_NAMES.find((candidate) => candidate === table);
    if (name === undefined) throw new NotFoundException(`Table ${table} is not open to bulk upsert`);
    const resource = BULK_UPSERT_TABLES[name];
    this.contextService.requirePermission('bulk-upsert', 'write');
    this.contextService.requirePermission(resource, 'create');
    this.contextService.requirePermission(resource, 'update');

    const chunks: AsyncIterator<Buffer> = body[Symbol.asyncIterator]();
    let head = Buffer.alloc(0);
    while (!head.includes(0x0a)) {
      if (head.length > MAX_HEADER_BYTES) throw new BadRequestException('CSV header row is too long');
      const next = await chunks.next();
      if (next.done) break;
      head = Buffer.concat([head, next.value]);
    }
    if (head.toString('utf8').trim() === '') throw new BadRequestException('Request body is empty: send CSV text');
    const headerEnd = head.includes(0x0a) ? head.indexOf(0x0a) : head.length;
    const columns = head
      .subarray(0, headerEnd)
      .toString('utf8')
      .replace(/^\uFEFF/, '')
      .replace(/\r$/, '')
      .split(',')
      .map((name) =>
        name
          .trim()
          .replace(/^"(.*)"$/, '$1')
          .replaceAll('""', '"'),
      );
    const quote = (name: string) => `"${name.replaceAll('"', '""')}"`;
    const client = await this.pool.connect();
    try {
      const tableColumns = (
        await client.query<{ name: string; optional: boolean; primary: boolean }>(TABLE_COLUMNS, [quote(table)])
      ).rows;
      if (!tableColumns.some((column) => columns.includes(column.name))) {
        throw new BadRequestException(`First CSV row is not a header row: none of its values is a column of ${table}`);
      }
      if (columns.includes('') || new Set(columns).size !== columns.length) {
        throw new BadRequestException('CSV header row must name each column once');
      }
      const missing = tableColumns.filter((column) => !column.optional && !columns.includes(column.name));
      const unknown = columns.filter((name) => !tableColumns.some((column) => column.name === name));
      if (missing.length > 0 || unknown.length > 0) {
        throw new BadRequestException(
          `CSV header does not match ${table}` +
            (missing.length > 0
              ? `; missing required columns: ${missing.map((column) => column.name).join(', ')}`
              : '') +
            (unknown.length > 0 ? `; not in the table: ${unknown.join(', ')}` : ''),
        );
      }

      await client.query('BEGIN');
      const actor = changelogActorFromContext(this.contextService);
      if (actor) {
        const { sql, args } = changelogAuditQuery(actor);
        await client.query(sql, args);
      }

      const columnList = columns.map(quote).join(', ');
      await client.query(`CREATE TEMP TABLE ${STAGE} (LIKE ${quote(table)} INCLUDING DEFAULTS) ON COMMIT DROP`);
      const copy = client.query(copyFrom(`COPY ${STAGE} (${columnList}) FROM STDIN WITH (FORMAT csv)`));
      await pipeline(
        Readable.from(
          (async function* () {
            yield head.subarray(headerEnd + 1);
            for (let next = await chunks.next(); !next.done; next = await chunks.next()) yield next.value;
          })(),
        ),
        copy,
      );
      if (copy.rowCount === 0) throw new BadRequestException('CSV has a header row but no data rows');

      const key = tableColumns.filter((column) => column.primary).map((column) => column.name);
      const updates = columns.filter((column) => !key.includes(column));
      const result = await client.query(`
INSERT INTO ${quote(table)} (${columnList})
SELECT ${columnList}
FROM ${STAGE}
ON CONFLICT (${key.map(quote).join(', ')})
${
  updates.length > 0
    ? `DO UPDATE SET ${updates.map((column) => `${quote(column)} = EXCLUDED.${quote(column)}`).join(', ')}`
    : 'DO NOTHING'
}`);
      await client.query('COMMIT');
      const audit = this.contextService.buildAuditPayload();
      this.logger.log(
        `Bulk upsert of ${result.rowCount ?? 0} ${table} rows | actor=${audit.triggeredByEmail} (${audit.triggeredBy})`,
      );
      return { table, rows: result.rowCount ?? 0 };
    } catch (error) {
      await client.query('ROLLBACK').catch(() => undefined);
      if (!(error instanceof DatabaseError) || error.code === undefined) throw error;
      // 21000 is two csv rows with the same primary key
      const status = CONFLICT_SQLSTATES.has(error.code)
        ? 409
        : /^(22|23)/.test(error.code) || error.code === '21000'
          ? 422
          : error.code.startsWith('42')
            ? 400
            : 500;
      throw new HttpException(
        {
          statusCode: status,
          message: error.message,
          sqlState: error.code,
          detail: error.detail,
          constraint: error.constraint,
          column: error.column,
          // postgres counts the rows it was sent, which start after the header
          where: error.where
            ?.replaceAll(STAGE, table)
            .replace(
              /^(COPY .*, line )(\d+)/,
              (_match, prefix: string, line: string) => `${prefix}${Number(line) + 1}`,
            ),
        },
        status,
        { cause: error },
      );
    } finally {
      client.release();
    }
  }
}
