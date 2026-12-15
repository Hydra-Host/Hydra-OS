import { grantRowsWithItems, layerChain, statusSummary, type PluginStatus } from '@repo/api-client';
import { Box, Text } from 'ink';
import React from 'react';
import { contractColumns, grantColumns, notBoundLines, pluginColumns } from '../../core/plugins/columns.js';
import { StaticTable } from './static-table.js';

const LABEL_WIDTH = 16;

function headerLine(label: string, value: string): string {
  return `${label.padEnd(LABEL_WIDTH)}${value}`;
}

export function PluginStatusView({ status, hubUrl }: { status: PluginStatus; hubUrl: string }) {
  const { installed, enabled } = statusSummary(status);
  const notBound = notBoundLines(status.bindings);
  const grants = grantRowsWithItems(status.grants);

  return (
    <Box flexDirection="column">
      <Text>{headerLine('Hub', `${hubUrl}   SDK ${status.sdkVersion}`)}</Text>
      <Text>{headerLine('Config layers', layerChain(status.configLayers))}</Text>
      <Text>{headerLine('Plugins', `${installed} installed, ${enabled} enabled`)}</Text>
      <Box marginTop={1}>
        <StaticTable columns={pluginColumns(status.configLayers)} rows={status.plugins} />
      </Box>
      {status.bindings.length > 0 && (
        <Box marginTop={1}>
          <StaticTable columns={contractColumns(status.configLayers)} rows={status.bindings} />
        </Box>
      )}
      {grants.length > 0 && (
        <Box marginTop={1}>
          <StaticTable columns={grantColumns(status.configLayers)} rows={grants} />
        </Box>
      )}
      {notBound.length > 0 && (
        <Box marginTop={1} flexDirection="column">
          <Text>Not bound (other contributions stay active)</Text>
          {notBound.map((line) => (
            <Box key={line} paddingLeft={2}>
              <Text>{line}</Text>
            </Box>
          ))}
        </Box>
      )}
      {status.notices.length > 0 && (
        <Box marginTop={1} flexDirection="column">
          <Text>Notices</Text>
          {status.notices.map((notice) => (
            <Box key={`${notice.code}:${notice.message}`} paddingLeft={2}>
              <Text color={notice.level === 'warn' ? 'yellow' : undefined}>
                {`${notice.level.padEnd(4)}  ${notice.message}`}
              </Text>
            </Box>
          ))}
        </Box>
      )}
    </Box>
  );
}
