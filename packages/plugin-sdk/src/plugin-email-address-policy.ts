export const PLUGIN_EMAIL_ADDRESS_POLICY = Symbol.for('@hydrahost/plugin-sdk/PLUGIN_EMAIL_ADDRESS_POLICY');

/** Must equal the hub's sign-up refusal wording, so a refused visitor sees one message on every form. */
export const EMAIL_ADDRESS_NOT_ALLOWED_MESSAGE = 'This email address cannot be used to register. Contact support.';

export interface PluginEmailAddressPolicy {
  /** False for an address on a blocked, disposable or reserved domain, or an address that cannot be parsed. The host counts and logs each refusal. */
  check(email: string): Promise<boolean>;
}
