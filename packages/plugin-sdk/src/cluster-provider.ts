// a provider, not a lifecycle gate: attach must complete before zone controller provisioning, and gate deferral doesn't compose with billing's `provision.authorize`.

export interface ClusterAttachRequest {
  deploymentId: string;
  deviceId: string;
  organizationId: string;
  zoneId: string;
}

export interface ClusterAttachResult {
  clusterId: string;
  /** Set while the network is not ready: the host parks the provision and calls `attach` again on resume, so `attach` must be idempotent.
   * East-west fabric: `deployment.fabric_applied` resumes it and `deployment.fabric_failed` (apply) ends it. SDN provider: resume or abort through `PLUGIN_LIFECYCLE`. */
  pendingReason?: string;
}

export interface ClusterDetachRequest {
  deploymentId: string;
  deviceId: string;
  organizationId: string;
}

export interface ClusterNetworkProvider {
  readonly provider: string;
  attach(request: ClusterAttachRequest): Promise<ClusterAttachResult>;
  detach(request: ClusterDetachRequest): Promise<void>;
}
