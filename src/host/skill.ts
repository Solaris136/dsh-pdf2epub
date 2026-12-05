/**
 * The bundled `pdf2epub` skill, mounted into the Host's skill registry.
 *
 * The plugin's only entry point is the `pdf2epub` agent tool, and a big book has
 * to be converted in batches (the tool is synchronous, and a 765-page book is a
 * two-hour call). That workflow - sample, batch, read the report, retry the
 * failed pages, assemble once - lives in `skills/pdf2epub/SKILL.md` so it is a
 * named skill the agent loads, not prose it has to be told every session.
 *
 * Skills are NOT auto-discovered from a package's `skills/` directory: the Host
 * asks the registered providers, so the plugin has to mount one itself. Failing
 * to mount costs the skill and nothing else - the tool still works - which is
 * why every step here swallows its error into a warning.
 *
 * The registry contract, as the Host's `skills` service applies it:
 *   registerProvider(factory) -> the provider is asked for `list()` / `get()`,
 *   and both must return a Promise even when the answer is already known (the
 *   caller does `promise.then(...)` when it holds an abort signal).
 */

import { readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

/** Provider id: the plugin name, so two skills from one plugin can never collide. */
const PROVIDER = 'dsh-pdf2epub'

/**
 * Ordering rank among providers. The Host sorts by rank when two providers offer
 * the same skill name; this plugin offers a name nobody else does, so the value
 * only keeps it in the user-defined band rather than claiming the top.
 */
const RANK = 600

/**
 * The skill directory, resolved against this module.
 *
 * Compiled layout is `dist/src/host/skill.js`, so three levels up is the package
 * root. The second candidate keeps `dist-test/src/host/skill.js` (the harness's
 * own build) working, because that layout is one level deeper.
 */
const SKILL_DIR = resolveSkillDir()

/** One mounted skill, as the Host renders it. */
export interface BundledSkill {
  name: string
  description: string
  /** Markdown body, front matter stripped. */
  content: string
}

/** What `list()` reports about a skill. */
export interface SkillCandidate {
  name: string
  description: string
  invocation: { modelInvocable: boolean; userInvocable: boolean }
  source: 'bundled'
  provider: string
  rank: number
  resourceBase: { kind: 'directory'; path: string }
  path: string
  locator: string
}

/** One entry of `get()`: the candidate plus its body. */
export interface SkillRecord extends SkillCandidate {
  content: string
}

/** The provider this module registers. */
export interface SkillProvider {
  name: string
  list(): Promise<SkillCandidate[]>
  get(): Promise<SkillRecord>
}

/** The slice of the Host's `skills` service this module uses. */
export interface SkillsService {
  registerProvider?(factory: () => SkillProvider): unknown
}

/** The slice of the plugin context the skill mount needs. */
export interface SkillHost {
  /** Cordis `ctx.inject`: run the callback once `skills` is available. */
  inject?(names: readonly string[], callback: (scope: SkillHost) => unknown): unknown
  /** The Host's skill registry, present only when the profile serves one. */
  skills?: SkillsService
  /** Cordis logger; absent on a bare context. */
  logger?: { warn?(message: string): unknown }
}

/**
 * Find the packaged skill directory.
 *
 * @returns absolute path with a trailing separator, or the primary candidate
 *   when neither layout exists (the read then fails and the caller degrades).
 */
function resolveSkillDir(): string {
  const here = import.meta.url
  for (const relative of ['../../../skills/pdf2epub/', '../../../../skills/pdf2epub/']) {
    try {
      const candidate = fileURLToPath(new URL(relative, here))
      readFileSync(path.join(candidate, 'SKILL.md'), 'utf8')
      return candidate
    } catch {
      /* try the next layout */
    }
  }
  return fileURLToPath(new URL('../../../skills/pdf2epub/', here))
}

/**
 * Split `SKILL.md` into its YAML front matter and body.
 *
 * Only `key: value` pairs are read - enough for `name` and `description`, and a
 * full YAML parser would be a dependency for two strings. Indented continuation
 * lines are folded into the previous key, which is how a long description is
 * written.
 *
 * @param raw - the file's text.
 * @returns the front-matter pairs and the body after it.
 */
export function parseFrontmatter(raw: string): { meta: Record<string, string>; body: string } {
  const match = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(raw)
  if (match === null) return { meta: {}, body: raw }
  const meta: Record<string, string> = {}
  let key = ''
  for (const line of match[1].split(/\r?\n/)) {
    const pair = /^([A-Za-z0-9_-]+):\s*(.*)$/.exec(line)
    if (pair !== null) {
      key = pair[1]
      let value = pair[2].trim()
      if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
        value = value.slice(1, -1)
      }
      meta[key] = value
      continue
    }
    if (key !== '' && /^\s+\S/.test(line)) {
      meta[key] = `${meta[key] ?? ''} ${line.trim()}`.trim()
    }
  }
  return { meta, body: raw.slice(match[0].length) }
}

/**
 * Read and validate the bundled skill.
 *
 * @returns the skill, or null when the file is missing or its front matter does
 *   not name a valid skill (lowercase letters, digits and single dashes).
 */
export function readBundledSkill(): BundledSkill | null {
  try {
    const raw = readFileSync(path.join(SKILL_DIR, 'SKILL.md'), 'utf8')
    const { meta, body } = parseFrontmatter(raw)
    const name = String(meta.name ?? '').trim()
    const description = String(meta.description ?? '').trim()
    if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(name) || description === '') return null
    return { name, description, content: body }
  } catch {
    return null
  }
}

/**
 * Build the provider the Host's registry calls.
 *
 * @returns the provider, or null when the skill cannot be read.
 */
export function createSkillProvider(): SkillProvider | null {
  const skill = readBundledSkill()
  if (skill === null) return null
  const skillFile = path.join(SKILL_DIR, 'SKILL.md')
  const resourceBase: SkillCandidate['resourceBase'] = { kind: 'directory', path: SKILL_DIR.split(path.sep).join('/') }
  const candidate: SkillCandidate = {
    name: skill.name,
    description: skill.description,
    invocation: { modelInvocable: true, userInvocable: true },
    source: 'bundled',
    provider: PROVIDER,
    rank: RANK,
    resourceBase,
    path: skillFile,
    locator: skillFile,
  }
  return {
    name: PROVIDER,
    // Both members are async on purpose: the registry awaits them with an abort
    // signal in hand, and a plain value would make `promise.then` throw.
    list: async () => [candidate],
    get: async () => ({ ...candidate, content: skill.content }),
  }
}

/** Warn through the Host logger, never through a throw. */
function warn(ctx: SkillHost, message: string): void {
  try {
    ctx.logger?.warn?.(message)
  } catch {
    /* a failing logger must not take the plugin down */
  }
}

/**
 * Mount the bundled skill into the Host's skill registry.
 *
 * The mount waits for the `skills` service with `ctx.inject`, so a profile that
 * serves no skills simply never runs the callback: the tool face is unaffected,
 * which is the whole reason this is optional rather than an `inject` declaration
 * on the plugin itself.
 *
 * @param ctx - plugin context (real Cordis context, or a test double).
 */
export function registerBundledSkill(ctx: SkillHost): void {
  const provider = createSkillProvider()
  if (provider === null) {
    warn(ctx, 'pdf2epub: the bundled skill was not mounted (skills/pdf2epub/SKILL.md is missing or its front matter is invalid); the tool still works')
    return
  }
  const mount = (scope: SkillHost): void => {
    try {
      scope.skills?.registerProvider?.(() => provider)
    } catch (error) {
      warn(ctx, `pdf2epub: the bundled skill could not be registered (${error instanceof Error ? error.message : String(error)}); the tool still works`)
    }
  }
  try {
    if (typeof ctx.inject === 'function') ctx.inject(['skills'], inner => mount(inner))
    else mount(ctx)
  } catch (error) {
    warn(ctx, `pdf2epub: the skill mount could not be scheduled (${error instanceof Error ? error.message : String(error)}); the tool still works`)
  }
}
