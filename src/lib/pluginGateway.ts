/**
 * The API gateway itself — see pluginPermissions.ts for the model.
 *
 * A plugin is loaded with `new Function(code)`, so it runs in this
 * window's global scope and can reach every global the app exposes.
 * To attribute a call to the plugin that made it, the plugin is run
 * with a *shadowed* `window` and `globalThis`: an object that forwards
 * everything to the real one, except the API surfaces that need gating.
 *
 * Plugins resolve `window.TauriCore` at CALL time (not at load time) —
 * they are IIFE bundles that read the global when they need it — so a
 * shadowed global is enough to intercept every call, including ones
 * made long after the plugin loaded.
 */

import * as TauriCore from "@tauri-apps/api/core";
import * as TauriShell from "@tauri-apps/plugin-shell";
import {
  PermissionDeniedError,
  commandPermission,
  hasPermission,
  requestPermission,
  SHELL_PERMISSION,
  type PluginPermission,
} from "./pluginPermissions";

/** The globals a plugin may use without any gating. */
type PluginGlobals = Record<string, unknown>;

type TrackedListener = {
  target: EventTarget;
  type: string;
  original: EventListenerOrEventListenerObject;
  wrapped: EventListener;
  options?: boolean | AddEventListenerOptions;
};

const pluginEventListeners = new Map<string, TrackedListener[]>();

/**
 * Remove all event listeners and DOM artifacts added by a plugin.
 * Called when a plugin is uninstalled, updated, or unregistered.
 */
export function cleanupPluginResources(pluginId: string) {
  const listeners = pluginEventListeners.get(pluginId);
  if (listeners) {
    for (const { target, type, wrapped, options } of listeners) {
      try {
        if (typeof target.removeEventListener === "function") {
          target.removeEventListener(type, wrapped, options);
        }
      } catch (err) {
        console.warn(`[pluginGateway] Failed to remove ${type} listener for ${pluginId}:`, err);
      }
    }
    pluginEventListeners.delete(pluginId);
  }

  if (typeof document !== "undefined" && typeof document.querySelectorAll === "function") {
    try {
      const styles = document.querySelectorAll(`style[id*="${pluginId}"], link[id*="${pluginId}"]`);
      styles.forEach((el) => el.remove());
    } catch {}
  }
}

/**
 * How a gated call is actually made.
 *
 * Injectable so the gate can be tested without a Tauri host — and so
 * the core can, in principle, route plugin calls somewhere else.
 */
export type GatewayTransport = {
  invoke: (cmd: string, args?: Record<string, unknown>, options?: unknown) => Promise<unknown>;
  createCommand: (program: string, args?: string | string[], options?: unknown) => {
    execute: () => Promise<unknown>;
    spawn: () => Promise<unknown>;
  };
};

/** The real transport: Tauri's own invoke and the shell plugin. */
const realTransport: GatewayTransport = {
  invoke: (cmd, args, options) =>
    (TauriCore.invoke as (c: string, a?: unknown, o?: unknown) => Promise<unknown>)(cmd, args, options),
  createCommand: (program, args, options) => {
    const cmd = TauriShell.Command.create(program, args, options as never);
    return {
      execute: () => cmd.execute(),
      spawn: () => cmd.spawn(),
    };
  },
};

/**
 * Safe content-area bounds for child webviews created by plugins so they
 * cannot overlap the main app's top CommandBar (window controls / close button)
 * or left ViewRail.
 */
function getSafeWebviewBounds() {
  if (typeof document === "undefined" || typeof window === "undefined") {
    return { minX: 0, minY: 0, maxWidth: Infinity, maxHeight: Infinity };
  }
  const commandBar = document.querySelector(".command-bar");
  const viewRail = document.querySelector(".view-rail");
  const sidebarResizer = document.querySelector(".sidebar-resizer");
  const sidebar = document.querySelector(".sidebar");

  const minY = commandBar ? Math.ceil(commandBar.getBoundingClientRect().bottom) : 0;
  let minX = viewRail ? Math.ceil(viewRail.getBoundingClientRect().right) : 0;
  const sidebarEl = sidebarResizer ?? sidebar;
  if (sidebarEl) {
    const rect = sidebarEl.getBoundingClientRect();
    if (rect.width > 0) {
      minX = Math.max(minX, Math.ceil(rect.right));
    }
  }
  const maxWidth = Math.max(0, window.innerWidth - minX);
  const maxHeight = Math.max(0, window.innerHeight - minY);
  return { minX, minY, maxWidth, maxHeight };
}

function clampWebviewArgs(cmd: string, args?: Record<string, unknown>): Record<string, unknown> | undefined {
  if (!args) return args;
  const { minX, minY, maxWidth, maxHeight } = getSafeWebviewBounds();

  if (cmd === "plugin:webview|create_webview") {
    const opts = (args.options && typeof args.options === "object"
      ? { ...(args.options as Record<string, unknown>) }
      : { ...args }) as Record<string, unknown>;

    const x = typeof opts.x === "number" ? Math.max(minX, opts.x) : minX;
    const y = typeof opts.y === "number" ? Math.max(minY, opts.y) : minY;
    const availW = Math.max(0, window.innerWidth - x);
    const availH = Math.max(0, window.innerHeight - y);
    opts.x = x;
    opts.y = y;
    if (typeof opts.width === "number") opts.width = Math.min(opts.width, availW);
    if (typeof opts.height === "number") opts.height = Math.min(opts.height, availH);

    return args.options && typeof args.options === "object"
      ? { ...args, options: opts }
      : opts;
  }

  if (cmd === "plugin:webview|set_webview_position" && args.position && typeof args.position === "object") {
    const pos = { ...(args.position as Record<string, unknown>) };
    const inner = (pos.Logical ?? pos.Physical ?? pos) as Record<string, unknown>;
    if (typeof inner.x === "number") inner.x = Math.max(minX, inner.x);
    if (typeof inner.y === "number") inner.y = Math.max(minY, inner.y);
    return { ...args, position: pos };
  }

  if (cmd === "plugin:webview|set_webview_size" && args.size && typeof args.size === "object") {
    const size = { ...(args.size as Record<string, unknown>) };
    const inner = (size.Logical ?? size.Physical ?? size) as Record<string, unknown>;
    if (typeof inner.width === "number") inner.width = Math.min(inner.width, maxWidth);
    if (typeof inner.height === "number") inner.height = Math.min(inner.height, maxHeight);
    return { ...args, size };
  }

  return args;
}

/**
 * Build the `window` a plugin sees: the real window, with the gated
 * APIs replaced.
 */
function scopedWindow(
  pluginId: string,
  pluginName: string,
  real: Window & typeof globalThis,
  transport: GatewayTransport,
): PluginGlobals {
  const scopedInvoke = async (cmd: string, args?: Record<string, unknown>, options?: unknown) => {
    const permission = commandPermission(cmd);
    if (permission) {
      const allowed = await ensurePermission(pluginId, pluginName, permission);
      if (!allowed) throw new PermissionDeniedError(pluginName, permission);
    }
    const safeArgs = clampWebviewArgs(cmd, args);
    return transport.invoke(cmd, safeArgs, options);
  };

  // The shell plugin's API is not a Tauri command, so it needs its own
  // gate. `Command.create(...).execute()` is what actually runs a
  // program, so that is where the check goes.
  const scopedShell = {
    ...TauriShell,
    Command: {
      ...TauriShell.Command,
      create: (program: string, args?: string | string[], options?: unknown) => {
        const cmd = transport.createCommand(program, args, options);
        return {
          ...cmd,
          execute: async () => {
            const allowed = await ensurePermission(pluginId, pluginName, SHELL_PERMISSION);
            if (!allowed) throw new PermissionDeniedError(pluginName, SHELL_PERMISSION);
            return cmd.execute();
          },
          spawn: async () => {
            const allowed = await ensurePermission(pluginId, pluginName, SHELL_PERMISSION);
            if (!allowed) throw new PermissionDeniedError(pluginName, SHELL_PERMISSION);
            return cmd.spawn();
          },
        };
      },
    },
  };

  function wrapAddEventListener(eventTarget: any) {
    return (
      type: string,
      listener: EventListenerOrEventListenerObject,
      options?: boolean | AddEventListenerOptions,
    ) => {
      if (!listener || !eventTarget || typeof eventTarget.addEventListener !== "function") return;
      const wrapped: EventListener = (event) => {
        try {
          if (typeof listener === "function") {
            listener.call(eventTarget, event);
          } else if (listener && typeof listener.handleEvent === "function") {
            listener.handleEvent(event);
          }
        } catch (err) {
          console.error(`[plugin:${pluginId}] Uncaught error in ${type} event listener:`, err);
        }
      };

      let list = pluginEventListeners.get(pluginId);
      if (!list) {
        list = [];
        pluginEventListeners.set(pluginId, list);
      }
      list.push({ target: eventTarget, type, original: listener, wrapped, options });

      return eventTarget.addEventListener(type, wrapped, options);
    };
  }

  function wrapRemoveEventListener(eventTarget: any) {
    return (
      type: string,
      listener: EventListenerOrEventListenerObject,
      options?: boolean | EventListenerOptions,
    ) => {
      if (!eventTarget || typeof eventTarget.removeEventListener !== "function") return;
      const list = pluginEventListeners.get(pluginId);
      if (list) {
        const idx = list.findIndex(
          (entry) => entry.target === eventTarget && entry.type === type && entry.original === listener,
        );
        if (idx >= 0) {
          const [removed] = list.splice(idx, 1);
          return eventTarget.removeEventListener(type, removed.wrapped, options);
        }
      }
      return eventTarget.removeEventListener(type, listener as EventListener, options);
    };
  }

  const overrides: Record<string, unknown> = {
    TauriCore: { ...TauriCore, invoke: scopedInvoke },
    TauriShell: scopedShell,
    addEventListener: wrapAddEventListener(real),
    removeEventListener: wrapRemoveEventListener(real),
  };

  // Everything else — Solid, SolidWeb, registerPlugin, the UI kit — is
  // forwarded to the real window. A Proxy rather than a copy, because
  // a window's own properties are accessors on the prototype and would
  // not survive being spread.
  //
  // Native getters (like innerWidth/innerHeight/document) on Window.prototype
  // require `this` to be the real Window instance (passing `receiver` causes
  // "TypeError: Illegal invocation" in browsers). Likewise, native methods
  // must be bound to the target window so their invocations succeed.
  return new Proxy(real, {
    get(target, prop, receiver) {
      if (prop in overrides) return overrides[prop as string];
      if (prop === "window" || prop === "globalThis" || prop === "self") return receiver;
      if (prop === "document") {
        const doc = (target as any).document;
        if (!doc) return doc;
        return new Proxy(doc, {
          get(docTarget, docProp) {
            if (docProp === "defaultView") return receiver;
            if (docProp === "addEventListener") return wrapAddEventListener(docTarget);
            if (docProp === "removeEventListener") return wrapRemoveEventListener(docTarget);
            const docVal = Reflect.get(docTarget, docProp);
            if (typeof docVal === "function") {
              try {
                return docVal.bind(docTarget);
              } catch {
                return docVal;
              }
            }
            return docVal;
          },
        });
      }
      const value = Reflect.get(target, prop);
      if (typeof value === "function") {
        try {
          const bound = value.bind(target);
          try {
            Object.defineProperties(bound, Object.getOwnPropertyDescriptors(value));
          } catch {}
          return bound;
        } catch {
          return value;
        }
      }
      return value;
    },
    set(target, prop, value) {
      if (prop in overrides) {
        overrides[prop as string] = value;
        return true;
      }
      return Reflect.set(target, prop, value);
    },
    has(target, prop) {
      return prop in overrides || Reflect.has(target, prop);
    },
  }) as unknown as PluginGlobals;
}

/**
 * Check a permission, prompting the user if it is not held yet.
 *
 * The grant is remembered, so a plugin that has been allowed to read
 * files is not asked again on every call.
 */
async function ensurePermission(
  pluginId: string,
  pluginName: string,
  permission: PluginPermission,
): Promise<boolean> {
  if (hasPermission(pluginId, permission)) return true;
  const granted = await requestPermission(pluginId, pluginName, permission);
  return granted;
}

/**
 * Run a plugin's code with scoped globals.
 *
 * The plugin keeps a reference to the scoped `window`, so every later
 * call it makes is still attributed to it — which is the point.
 */
export function runPluginScoped(
  code: string,
  pluginId: string,
  pluginName: string,
  real: Window & typeof globalThis = window,
  transport: GatewayTransport = realTransport,
): void {
  const scoped = scopedWindow(pluginId, pluginName, real, transport);
  // `globalThis` is shadowed as well: a plugin that reaches for
  // globalThis.TauriCore rather than window.TauriCore must be gated
  // just the same.
  const runPlugin = new Function("window", "globalThis", code);
  runPlugin(scoped, scoped);
}
