import { Client, LATEST_PROTOCOL_VERSION, type ClientOptions } from '@modelcontextprotocol/client';

/** Preferred when the SDK can negotiate it. SDK 2.4.0's LATEST_PROTOCOL_VERSION stays 2025-11-25. */
export const PREFERRED_PROTOCOL_VERSION = '2026-07-28';
/** Snowflake and other 2025 servers. The initialize fallback offers this revision. */
export const FALLBACK_PROTOCOL_VERSION = '2025-11-25';

export const PREFERRED_PROTOCOL_SKIP_REASON =
  'The MCP SDK client cannot negotiate 2026-07-28 (Client.setVersionNegotiation is absent). LATEST_PROTOCOL_VERSION stays 2025-11-25, so the pool uses that revision.';

/** True when this SDK build can probe for 2026-07-28 and fall back to initialize. */
export function sdkSupportsPreferredProtocol(): boolean {
  const method: unknown = (Client.prototype as { setVersionNegotiation?: unknown }).setVersionNegotiation;
  return typeof method === 'function';
}

/**
 * Auto mode offers 2026-07-28 via server/discover and, on a legacy answer, runs initialize.
 * The default initialize list leads with 2025-11-25 (LATEST_PROTOCOL_VERSION).
 * Without negotiation support the client offers only that fallback and does not probe.
 */
export function negotiationOptions(): ClientOptions {
  if (!sdkSupportsPreferredProtocol()) return { supportedProtocolVersions: [FALLBACK_PROTOCOL_VERSION] };
  return { versionNegotiation: { mode: 'auto' } };
}

export function negotiatedVersion(version: string | undefined): string {
  if (version === PREFERRED_PROTOCOL_VERSION) {
    if (!sdkSupportsPreferredProtocol()) throw new Error('PROTOCOL_UNSUPPORTED');
    return version;
  }
  if (version === FALLBACK_PROTOCOL_VERSION) return version;
  if (version === LATEST_PROTOCOL_VERSION && LATEST_PROTOCOL_VERSION === FALLBACK_PROTOCOL_VERSION) return version;
  throw new Error('PROTOCOL_UNSUPPORTED');
}
