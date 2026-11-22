// Persistent config at ~/.ada/config.json.
//
// Two rules from the output contract: every value is overridable by a flag for
// a single run (so an agent can act without mutating state a human relies on),
// and reads never throw on a missing or corrupt file — they fall back to
// defaults, because a broken config should not make `ada help` fail.

import { homedir } from 'node:os';
import { join } from 'node:path';
import { existsSync, mkdirSync, readFileSync, writeFileSync, renameSync } from 'node:fs';
import { writeFileAtomic } from './atomic-write.ts';
import { API_V1, CONFIG_DIR_NAME, CONFIG_FILE_NAME, DEVNET_DEFAULTS, KOIOS_HOST_SUFFIX, KOIOS_SENTINEL_PREFIX, PUBLIC_NETWORKS } from './constants.ts';
import { configError, usageError } from './errors.ts';

export type NetworkName = 'devnet' | 'preprod' | 'preview' | 'dijkstra' | 'musashi' | 'mainnet';

export const NETWORK_NAMES: readonly NetworkName[] = ['devnet', 'preprod', 'preview', 'dijkstra', 'musashi', 'mainnet'];

export interface AdaConfig {
  network: NetworkName;
  activeWallet?: string;
  /** Per-network endpoint overrides. Absent means "use the built-in default":
   *  the local devnet for `devnet`, and a free community API for public networks. */
  endpoints: Partial<Record<NetworkName, { apiUrl?: string; adminUrl?: string }>>;
}

const DEFAULT_CONFIG: AdaConfig = {
  network: 'devnet',
  endpoints: {},
};

export const configDir = () => join(homedir(), CONFIG_DIR_NAME);
export const configPath = () => join(configDir(), CONFIG_FILE_NAME);

export type ConfigStatus = 'ok' | 'missing' | 'corrupt';

export interface ConfigState {
  config: AdaConfig;
  status: ConfigStatus;
}

/**
 * Read the config, reporting whether the file was usable.
 *
 * The status matters because a corrupt file must not be silently discarded. A
 * plain `loadConfig` that swallowed the parse error meant the next `config set`
 * wrote defaults over the user's file and took every other setting with it —
 * silent data loss triggered by a stray comma.
 */
export function loadConfigState(): ConfigState {
  const path = configPath();
  if (!existsSync(path)) return { config: { ...DEFAULT_CONFIG }, status: 'missing' };
  try {
    const raw = readFileSync(path, 'utf-8');
    if (raw.trim() === '') return { config: { ...DEFAULT_CONFIG }, status: 'missing' };
    const parsed = JSON.parse(raw) as Partial<AdaConfig>;
    return {
      config: {
        network: parsed.network ?? DEFAULT_CONFIG.network,
        activeWallet: parsed.activeWallet,
        endpoints: parsed.endpoints ?? {},
      },
      status: 'ok',
    };
  } catch {
    // Defaults are still returned so a bad file cannot break `ada help`, but the
    // status lets writers preserve the original instead of clobbering it.
    return { config: { ...DEFAULT_CONFIG }, status: 'corrupt' };
  }
}

export function loadConfig(): AdaConfig {
  return loadConfigState().config;
}

export function saveConfig(config: AdaConfig): void {
  const dir = configDir();
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true, mode: 0o700 });
  const path = configPath();

  // Never overwrite something unparseable. It may hold settings the user wants
  // back, and a diagnosable file beside the new one is strictly better than a
  // silent loss.
  if (loadConfigState().status === 'corrupt') {
    try {
      renameSync(path, `${path}.invalid`);
    } catch {
      // If it cannot be preserved, the write below still proceeds — refusing to
      // save would leave the tool permanently unusable.
    }
  }

  // Write-then-rename: an interrupted write must not leave a truncated file. A
  // zero-byte config has bricked things before; atomicity is cheap here.
  writeFileAtomic(path, JSON.stringify(config, null, 2) + '\n', 0o600);
}

/** Where a preserved unparseable config is moved to. */
export const invalidConfigPath = (): string => `${configPath()}.invalid`;

export function assertNetworkName(value: string): NetworkName {
  if ((NETWORK_NAMES as readonly string[]).includes(value)) return value as NetworkName;
  throw usageError(
    `unknown network: ${value}`,
    `known networks: ${NETWORK_NAMES.join(', ')}`,
  );
}

export interface ResolvedNetwork {
  name: NetworkName;
  apiUrl: string;
  adminUrl?: string;
  isLocal: boolean;
}

/**
 * Resolve the network for this run: an explicit flag wins over config, config wins
 * over the built-in default.
 *
 * Every network has a working default, so nothing needs configuring before first
 * use. Public networks resolve to a `koios:<name>` sentinel rather than a URL —
 * that provider is constructed from a network name, not a base URL, and inventing
 * a URL here would be a lie that only surfaces later. See lib/mesh.ts.
 */
export function resolveNetwork(config: AdaConfig, override?: string): ResolvedNetwork {
  const name = override ? assertNetworkName(override) : config.network;
  const configured = config.endpoints[name] ?? {};

  if (name === 'devnet') {
    return {
      name,
      apiUrl: stripTrailingSlash(configured.apiUrl ?? DEVNET_DEFAULTS.apiUrl),
      adminUrl: stripTrailingSlash(configured.adminUrl ?? DEVNET_DEFAULTS.adminUrl),
      isLocal: true,
    };
  }

  // Public networks need no configuration: a free community API is the default, so
  // reading a testnet balance takes no signup. An explicit apiUrl overrides it.
  return {
    name,
    apiUrl: configured.apiUrl ? stripTrailingSlash(configured.apiUrl) : `${KOIOS_SENTINEL_PREFIX}${name}`,
    adminUrl: configured.adminUrl ? stripTrailingSlash(configured.adminUrl) : undefined,
    isLocal: false,
  };
}

/** Whether the run uses an address the user configured, rather than the built-in default. */
export function isConfigured(network: ResolvedNetwork): boolean {
  return !network.apiUrl.startsWith(KOIOS_SENTINEL_PREFIX);
}

/**
 * The public Koios network that serves `name`. A network none serves (MusashiNet)
 * is refused here, naming how to configure one, rather than read from another
 * network's Koios and answered with that network's chain.
 */
export function publicKoios(name: NetworkName): string {
  const known = name === 'devnet' ? undefined : PUBLIC_NETWORKS[name];
  if (known === undefined || !('koios' in known)) {
    throw configError(
      `no public chain service serves ${name}`,
      `configure a Koios-compatible one: ada config set endpoints.${name}.apiUrl https://host${API_V1}`,
    );
  }
  return known.koios;
}

/** The Koios base URL a public network is read through: the configured one, else its public Koios. */
export function koiosBaseUrl(network: ResolvedNetwork): string {
  if (isConfigured(network)) return network.apiUrl;
  return `https://${publicKoios(network.name)}${KOIOS_HOST_SUFFIX}${API_V1}`;
}

const stripTrailingSlash = (url: string) => url.replace(/\/+$/, '');
