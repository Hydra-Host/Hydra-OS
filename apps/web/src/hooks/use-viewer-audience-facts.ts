import { tsr } from '~/lib/api';

import { PLUGIN_HOST_CONTEXT_QUERY, viewerAudienceFacts, type ViewerAudienceFacts } from './plugin-host-context-query';

// not useIsInstanceOperator: that hook answers who administers the instance, which a staff viewer does not
export function useViewerAudienceFacts(): ViewerAudienceFacts & { isPending: boolean } {
  const { data, isPending } = tsr.getPluginHostContext.useQuery(PLUGIN_HOST_CONTEXT_QUERY);

  return { ...viewerAudienceFacts(data?.status === 200 ? data.body : undefined), isPending };
}
