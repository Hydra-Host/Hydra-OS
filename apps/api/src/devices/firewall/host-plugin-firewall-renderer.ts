import type {
  PluginFirewallRenderer,
  PluginRenderFirewallApplyPayloadRequest,
  PluginRenderFirewallApplyPayloadResult,
  PluginRenderFirewallRequest,
  PluginRenderFirewallResult,
} from '@hydrahost/plugin-sdk';
import { Injectable } from '@nestjs/common';
import { FirewallService } from './service';

@Injectable()
export class HostPluginFirewallRenderer implements PluginFirewallRenderer {
  constructor(private readonly firewallService: FirewallService) {}

  renderForDevice(input: PluginRenderFirewallRequest): Promise<PluginRenderFirewallResult> {
    return this.firewallService.renderForDevice(input.deviceId, input.format);
  }

  renderApplyPayloadForDevice(
    input: PluginRenderFirewallApplyPayloadRequest,
  ): Promise<PluginRenderFirewallApplyPayloadResult> {
    return this.firewallService.renderApplyPayloadForDevice(input.deviceId);
  }
}
