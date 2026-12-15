/**
 * Provider registrations from installed pi packages, for the bridge's model runtime.
 *
 * `ModelRuntime.create()` builds its catalogue from three things: pi's bundled
 * providers, `~/.pi/agent/models.json`, and `auth.json`. OAuth providers are not
 * in any of them — they arrive as extensions that call `pi.registerProvider()`
 * (or register a native provider / virtual model), which is why the TUI can offer
 * `antigravity/*` and the bridge cannot. Without this, a backend installed with
 * `pi install` is invisible to `/model` in Chat even after signing in.
 *
 * The SDK's own `createAgentSessionServices` closes that gap by loading packages
 * through `DefaultResourceLoader` and draining the pending model registrations
 * into the runtime. That is more than the bridge wants: the same load also
 * collects tools, slash commands and hooks, and the harness installs its own
 * versions of those. So the loader runs here and only the model registrations
 * are taken — a package's tools stay out of a conversation that never asked for
 * them.
 *
 * Deliberately best-effort. A broken package costs its own providers and a log
 * line; it must not stop the bridge from starting and answering.
 */
import { DefaultResourceLoader, getAgentDir, SettingsManager } from "@earendil-works/pi-coding-agent";
import type { ExtensionRuntime, ModelRuntime } from "@earendil-works/pi-coding-agent";

import { logger } from "../logger.js";

type ProviderConfigInput = Parameters<ModelRuntime["registerProvider"]>[1];

export type ProviderRegistrationReport = {
  /** Providers (and virtual models) registered into the runtime, as the extension named them. */
  registered: string[];
  /** Failures and warnings, already logged; kept for tests and callers that want to assert. */
  failures: { source: string; error: string }[];
};

export async function registerPackageProviders(
  runtime: ModelRuntime,
  options: { cwd: string; agentDir?: string },
): Promise<ProviderRegistrationReport> {
  const agentDir = options.agentDir ?? getAgentDir();
  const report: ProviderRegistrationReport = { registered: [], failures: [] };

  let pending: ExtensionRuntime;
  try {
    // Project settings and extensions are untrusted, like every other bridge read
    // of ~/.pi: the cwd is shared with conversation tools, and loading packages is
    // executing code.
    const settingsManager = SettingsManager.create(options.cwd, agentDir, { projectTrusted: false });
    const loader = new DefaultResourceLoader({ cwd: options.cwd, agentDir, settingsManager });
    await loader.reload();
    const extensions = loader.getExtensions();
    pending = extensions.runtime;
    // The loader reports failures (a broken extension, a package that failed to
    // install) in its result rather than throwing. Keep them visible.
    for (const { path, error } of extensions.errors) {
      report.failures.push({ source: path, error });
      logger.warn(`[models] extension ${path} failed: ${error}`);
    }
    for (const { path, warning } of extensions.warnings ?? []) {
      report.failures.push({ source: path, error: warning });
      logger.warn(`[models] extension ${path}: ${warning}`);
    }
  } catch (error) {
    report.failures.push({ source: agentDir, error: message(error) });
    logger.warn(`[models] could not load packages from ${agentDir}: ${message(error)}`);
    return report;
  }

  for (const { name, config, extensionPath } of pending.pendingProviderRegistrations) {
    try {
      runtime.registerProvider(name, config as ProviderConfigInput);
      report.registered.push(name);
      logger.info(`[models] provider ${name} from ${extensionPath}`);
    } catch (error) {
      report.failures.push({ source: name, error: message(error) });
      logger.warn(`[models] provider ${name} from ${extensionPath} failed: ${message(error)}`);
    }
  }

  for (const { provider, extensionPath } of pending.pendingNativeProviderRegistrations) {
    try {
      runtime.registerNativeProvider(provider);
      report.registered.push(provider.id);
      logger.info(`[models] provider ${provider.id} from ${extensionPath}`);
    } catch (error) {
      report.failures.push({ source: provider.id, error: message(error) });
      logger.warn(`[models] provider ${provider.id} from ${extensionPath} failed: ${message(error)}`);
    }
  }

  for (const { definition, extensionPath } of pending.pendingVirtualModelRegistrations) {
    const name = `${definition.provider}/${definition.id}`;
    try {
      runtime.registerVirtualModel(definition);
      report.registered.push(name);
      logger.info(`[models] virtual model ${name} from ${extensionPath}`);
    } catch (error) {
      report.failures.push({ source: name, error: message(error) });
      logger.warn(`[models] virtual model ${name} from ${extensionPath} failed: ${message(error)}`);
    }
  }

  // Registering a provider only schedules its catalogue refresh; without this the
  // runtime would offer the package's bundled (often stale) models until some
  // later refresh. Matches what pi's session services do after draining.
  if (report.registered.length > 0) {
    try {
      await runtime.refresh({ allowNetwork: false });
    } catch (error) {
      report.failures.push({ source: "*", error: message(error) });
      logger.warn(`[models] refreshing package providers failed: ${message(error)}`);
    }
  }

  return report;
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
