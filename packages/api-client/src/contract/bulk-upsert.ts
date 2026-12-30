import { initContract } from '@ts-rest/core';
import { z } from 'zod';
import { BULK_UPSERT_TABLE_NAMES, BulkUpsertErrorSchema, BulkUpsertResponseSchema } from '../schemas/bulk-upsert';
import { type RouteMetadata } from './metadata';
import { authedRoleGatedErrorResponses } from './responses';

const c = initContract();

export const bulkUpsertRoutes = c.router({
  bulkUpsertTable: {
    method: 'POST',
    path: '/bulk-upsert/:table',
    pathParams: z.object({
      table: z
        .string()
        .describe(
          `Table to write, by its database name: ${BULK_UPSERT_TABLE_NAMES.join(', ')}. Any other table answers 404.`,
        ),
    }),
    body: z.unknown().describe('CSV text sent with Content-Type text/csv; see the route description'),
    responses: {
      ...authedRoleGatedErrorResponses,
      200: BulkUpsertResponseSchema,
      400: BulkUpsertErrorSchema,
      404: BulkUpsertErrorSchema,
      409: BulkUpsertErrorSchema,
      422: BulkUpsertErrorSchema,
    },
    summary: 'Bulk upsert rows of one table from CSV',
    description:
      'Streams a CSV body straight into Postgres COPY and upserts it into one device, port, cable or IPAM table, for any organization. The first CSV row is a header that names table columns, each at most once, in the order of the values. A column may be left out if it is nullable or has a database default. The header is checked against the table before any row is read: an unknown column, or a missing required column, answers 400 with the column names. An empty body, a first row that is not a header, and a header with no data rows each answer 400 with their own message; the remaining rows follow Postgres CSV format, where an unquoted empty value is NULL. The whole request is one transaction: any rejected row leaves the table unchanged. A CSV row updates the existing row with the same primary key and inserts a new row otherwise. Rows are written as given: no service validation runs, and a column left out of the header takes its database default, or NULL, on insert and keeps its value on update. id and updatedAt are required and have no database default, so they must be in the CSV. A Postgres rejection is returned with its SQLSTATE, detail, constraint and CSV line, counted with the header row: 409 for unique, foreign key and exclusion violations and for lock conflicts, 422 for not-null, check and data format violations and for two CSV rows with the same primary key, 400 for a header that does not match the table. Needs the operator-scope bulk-upsert:write permission, which only the operator audience or an API key of the staff organization with the operator-scope grant holds, and the create and update permissions of the resource that guards the table.',
    metadata: { visibility: 'internal' } satisfies RouteMetadata,
  },
});
