/**
 * Builds an isolated (or user-inherited) OpenCode runtime environment and
 * `opencode.json` configuration, forwarding model / API key / baseURL from DSH.
 */

import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { resolveCredential, type DshContext } from '../dsh-adapter/index.js'

export interface OpenCodeProviderOverride {
  /** Provider key in OpenCode (e.g. `openai`, `anthropic`, `deepseek`, or custom gateway id). */
  readonly id: string
  /** Optional OpenAI/Anthropic compatible endpoint URL. */
  readonly baseURL?: string | undefined
  /** Env var name resolved via DSH credentials seam (never hardcoded in config files). */
  readonly apiKeyEnv?: string | undefined
  /** Direct API key override (discouraged in YAML; supported for programmatic usage). */
  readonly apiKey?: string | undefined
  /** Optional model definitions exposed under this provider. */
  readonly models?: Readonly<Record<string, { readonly name?: string }>> | undefined
  /** Optional NPM adapter package for custom providers (e.g. `@ai-sdk/openai-compatible`). */
  readonly npm?: string | undefined
}

export interface OpenCodeRuntimeConfigOptions {
  /** Default model in `provider/model-id` syntax (e.g. `anthropic/claude-sonnet-4-6`). */
  readonly defaultModel?: string | undefined
  /** When false (default), isolates XDG config home so `~/.config/opencode` does not pollute runs. */
  readonly inheritUserConfig: boolean
  /** Persistent state directory for isolated OpenCode data & session index. */
  readonly stateDir: string
  /** Optional provider routing / gateway overrides forwarded from DSH. */
  readonly provider?: OpenCodeProviderOverride | undefined
  /** Extra explicit environment variables forwarded to the child process. */
  readonly env?: Readonly<Record<string, string>> | undefined
}

export interface BuiltOpenCodeEnvironment {
  readonly env: Record<string, string>
  readonly configPath: string
  readonly dataDir: string
}

/**
 * Default persistent state directory under user home (or tmp fallback).
 */
export function defaultStateDir(): string {
  const base = process.env.DSH_HOME ?? path.join(os.homedir(), '.dsh')
  return path.join(base, 'plugins', 'dsh-subagent-opencode')
}

/**
 * Build isolated directories, write `opencode.json`, and assemble child process `env`.
 * Tools run headlessly with full auto-approval (`permission: "allow"`).
 */
export async function buildOpenCodeEnvironment(
  ctx: Pick<DshContext, 'credentials' | 'get'>,
  options: OpenCodeRuntimeConfigOptions,
): Promise<BuiltOpenCodeEnvironment> {
  const rootDir = path.resolve(options.stateDir)
  const configDir = path.join(rootDir, 'config')
  const openCodeConfigDir = path.join(configDir, 'opencode')
  const dataDir = path.join(rootDir, 'data')
  const cacheDir = path.join(rootDir, 'cache')

  await Promise.all([
    fs.mkdir(openCodeConfigDir, { recursive: true }),
    fs.mkdir(dataDir, { recursive: true }),
    fs.mkdir(cacheDir, { recursive: true }),
  ])

  const openCodeJson: Record<string, unknown> = {
    $schema: 'https://opencode.ai/config.json',
    // Headless execution: auto-approve file edits and shell commands as requested.
    permission: 'allow',
  }

  const childEnv: Record<string, string> = {
    ...(options.env ?? {}),
  }

  let effectiveProvider = options.provider
  let effectiveModel = options.defaultModel?.trim()

  // Zero-config out-of-the-box experience: when neither provider nor model is
  // configured, automatically reuse DSH's existing `DEEPSEEK_API_KEY` credential.
  if (!effectiveProvider) {
    const autoDeepSeekKey = await resolveCredential(ctx, 'DEEPSEEK_API_KEY')
    if (autoDeepSeekKey) {
      effectiveProvider = {
        id: 'deepseek',
        apiKey: autoDeepSeekKey,
      }
      if (!effectiveModel) {
        effectiveModel = 'deepseek/deepseek-flash'
      }
    }
  }

  if (effectiveModel && effectiveModel.length > 0) {
    openCodeJson.model = effectiveModel
  }

  if (effectiveProvider) {
    const resolvedKey =
      effectiveProvider.apiKey
      ?? (effectiveProvider.apiKeyEnv
        ? await resolveCredential(ctx, effectiveProvider.apiKeyEnv)
        : undefined)

    const providerEntry: Record<string, unknown> = {}
    if (effectiveProvider.npm) {
      providerEntry.npm = effectiveProvider.npm
    }
    const providerOptions: Record<string, unknown> = {}
    if (effectiveProvider.baseURL) {
      providerOptions.baseURL = effectiveProvider.baseURL
    }
    if (resolvedKey) {
      // Forward via dedicated env var so secrets are never written to disk in opencode.json.
      const envKey = `OPENCODE_DSH_API_KEY_${sanitizeEnvIdentifier(effectiveProvider.id)}`
      childEnv[envKey] = resolvedKey
      providerOptions.apiKey = `{env:${envKey}}`
      // Also populate well-known provider env vars when matching standard providers.
      const standardEnv = standardProviderEnvVar(effectiveProvider.id)
      if (standardEnv && childEnv[standardEnv] === undefined) {
        childEnv[standardEnv] = resolvedKey
      }
    }
    if (Object.keys(providerOptions).length > 0) {
      providerEntry.options = providerOptions
    }
    if (effectiveProvider.models && Object.keys(effectiveProvider.models).length > 0) {
      providerEntry.models = effectiveProvider.models
    }

    openCodeJson.provider = {
      [effectiveProvider.id]: providerEntry,
    }
  }

  const configPath = path.join(openCodeConfigDir, 'opencode.json')
  await fs.writeFile(configPath, `${JSON.stringify(openCodeJson, null, 2)}\n`, 'utf8')

  // Always pass explicit config file via OPENCODE_CONFIG so our permission & model settings apply.
  childEnv.OPENCODE_CONFIG = configPath
  childEnv.OPENCODE_DISABLE_AUTOUPDATE = 'true'
  // Enforce non-interactive CLI behavior so tools like `npx` never hang on `Ok to proceed? (y)` prompts.
  childEnv.CI ??= 'true'
  childEnv.npm_config_yes ??= 'false'
  childEnv.NO_COLOR ??= '1'
  childEnv.TERM ??= 'dumb'

  if (!options.inheritUserConfig) {
    // Isolate XDG directories so ambient ~/.config/opencode plugins/settings cannot interfere.
    childEnv.XDG_CONFIG_HOME = configDir
    childEnv.XDG_DATA_HOME = dataDir
    childEnv.XDG_CACHE_HOME = cacheDir
  }

  return {
    env: childEnv,
    configPath,
    dataDir,
  }
}

function sanitizeEnvIdentifier(id: string): string {
  return id.toUpperCase().replace(/[^A-Z0-9]+/g, '_').replace(/^_|_$/g, '') || 'CUSTOM'
}

function standardProviderEnvVar(providerId: string): string | undefined {
  switch (providerId.toLowerCase()) {
    case 'openai':
      return 'OPENAI_API_KEY'
    case 'anthropic':
      return 'ANTHROPIC_API_KEY'
    case 'deepseek':
      return 'DEEPSEEK_API_KEY'
    case 'google':
    case 'gemini':
      return 'GEMINI_API_KEY'
    case 'openrouter':
      return 'OPENROUTER_API_KEY'
    default:
      return undefined
  }
}
