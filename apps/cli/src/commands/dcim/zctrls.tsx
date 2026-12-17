import { cliName } from '@repo/cli-core/cli-name';
import { Command } from 'commander';
import React from 'react';
import { getAuthenticatedClient } from '../../core/client.js';
import { interfaceColumns, zctrlDetailFields, zctrlListColumns } from '../../core/dcim/columns.js';
import { getZctrl, listZctrls } from '../../core/dcim/zctrls.js';
import { DetailContent } from '../../tui/components/detail-view.js';
import { StaticTable } from '../../tui/components/static-table.js';
import { renderOnce } from '../../tui/render-once.js';
import { deprecateAlias } from '../../ui/deprecation.js';
import {
  FILTER_GRAMMAR_HELP,
  fetchPage,
  filtersOption,
  paginationFooter,
  paginationOptions,
  renderJson,
  searchOption,
  sortOption,
  withSpinner,
  type PaginationFlags,
} from '../../ui/table.js';

export function registerZctrlsCommand(parent: Command): void {
  const zctrls = filtersOption(
    searchOption(
      sortOption(
        paginationOptions(
          parent
            .command('zctrls [id]')
            .alias('bridges')
            .description('List zone controllers, or show details for a specific zone controller'),
        ),
      ),
    ),
  );

  deprecateAlias(zctrls, 'bridges');

  zctrls
    .addHelpText(
      'after',
      `
Filterable fields (--filters "field:op:value|..."):
  status          string   eq, neq, contains
  type            enum     eq, neq                 Values: managed, self-hosted
  datacenterName  string   eq, neq, contains
  zoneName        string   eq, neq, contains

Sortable fields (--sort "field:asc|desc,..."):
  name, status, type, datacenterName, zoneName
  Default sort: name:asc

Searchable fields (--search matches any of):
  name, status, type, datacenter.name, zone.name

${FILTER_GRAMMAR_HELP}

Examples:
  ${cliName()} dcim zctrls --json                                     List all zone controllers as JSON
  ${cliName()} dcim zctrls --sort name:asc --json                     Sort by name
  ${cliName()} dcim zctrls --filters "type:eq:managed" --json         Managed zone controllers only
  ${cliName()} dcim zctrls --filters "datacenterName:contains:arizona"  Arizona DCs
  ${cliName()} dcim zctrls --search "prod" --json                     Free-text search
  ${cliName()} dcim zctrls <id> --json                                Get full zone controller details`,
    )
    .action(async (id: string | undefined, flags: PaginationFlags, cmd: Command) => {
      if (id?.startsWith('-')) {
        cmd.help();
        return;
      }
      if (id) {
        await showZctrl(id, flags.json);
      } else {
        await listZctrlsAction(flags);
      }
    });
}

async function listZctrlsAction(flags: PaginationFlags): Promise<void> {
  const result = await withSpinner('Fetching zone controllers...', async () => {
    const client = getAuthenticatedClient();
    return fetchPage((q) => listZctrls(client, q), flags);
  });

  if (flags.json) {
    renderJson(result);
    return;
  }

  renderOnce(
    <StaticTable
      title="Zone Controllers"
      columns={zctrlListColumns}
      rows={result.data}
      footer={paginationFooter(result.meta, 'dcim zctrls')}
    />,
  );
}

async function showZctrl(id: string, json: boolean): Promise<void> {
  const zctrl = await withSpinner(`Fetching zone controller ${id}...`, async () => {
    const client = getAuthenticatedClient();
    return getZctrl(client, id);
  });

  if (json) {
    renderJson(zctrl);
    return;
  }

  renderOnce(
    <DetailContent title={zctrl.name} subtitle={`#${zctrl.id}`} fields={zctrlDetailFields(zctrl)}>
      <StaticTable title="Interfaces" columns={interfaceColumns} rows={zctrl.interfaces} />
    </DetailContent>,
  );
}
