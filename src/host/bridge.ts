/**
 * Model-route parsing for the page service.
 *
 * The plugin does not talk to a provider: the agent session owns the model calls
 * and hands back finished pages, so nothing here has to open a stream, collect
 * deltas or read a capability report any more. What the service still needs from
 * a route reference is only the `provider/model` split - it is stored in the run
 * settings, echoed in the report and used to key the page cache.
 */

import type { ModelRoute } from '../types/host.js'

/**
 * Split a `provider/model` reference.
 *
 * The model keeps every slash after the first, because a gateway route looks like
 * `openrouter/deepseek/v3`: splitting on the last slash instead would turn that
 * into a provider called `openrouter/deepseek`.
 *
 * @param reference - for example `deepseek-official/deepseek-v4-flash`.
 * @returns the provider and the model.
 * @throws when the reference has no `provider/` prefix or no model after it.
 */
export function parseRoute(reference: string): ModelRoute {
  const value = String(reference ?? '').trim()
  const slash = value.indexOf('/')
  if (slash <= 0 || slash === value.length - 1) throw new Error(`invalid model route "${value}", expected provider/model`)
  return { provider: value.slice(0, slash), model: value.slice(slash + 1) }
}
