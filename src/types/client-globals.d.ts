/**
 * Ambient globals of the DSH web client runtime.
 *
 * The client bundle (`client.ts`) is a classic script: it is evaluated in a
 * plain script context, hands a factory to `window.__ModuleLoader__` and never
 * imports anything. That means it cannot carry `declare global { … }` itself
 * (that construct forces a module context and tsc then appends `export {}`,
 * which a classic script cannot parse), so the two window bridges are declared
 * here, in an ambient declaration file, instead.
 */

/** The DSH client module loader this bundle hands its factory to. */
interface ModuleLoaderBridge {
  load(definition: { id: string; factory(require: (id: string) => unknown): unknown }): void
}

/** The Desktop preload's file-path bridge (`preload-app.cjs`). */
interface DesktopPathBridge {
  pathFor(file: File): string
}

interface Window {
  __ModuleLoader__?: ModuleLoaderBridge
  __DSH_HOST_PATHS__?: DesktopPathBridge
}
