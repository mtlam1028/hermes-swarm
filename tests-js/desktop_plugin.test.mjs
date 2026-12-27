// Contract load test for desktop/plugin.js.
//
// The real Electron Desktop renderer cannot run in a headless build container.
// This harness copies the exact committed bytes of desktop/plugin.js into a
// temporary package whose node_modules provides minimal stubs for the public
// Desktop plugin SDK contract (@hermes/plugin-sdk, react, react/jsx-runtime),
// imports it as real ESM, calls register(ctx) with a recording context and
// asserts the pane contribution it registers and the element it renders.
// It proves the file parses as ESM and registers its pane through the SDK
// contract; it does NOT prove Electron rendering (disclosed in README).

import { mkdtemp, mkdir, writeFile, copyFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

const repoRoot = resolve(new URL('..', import.meta.url).pathname)
const source = join(repoRoot, 'desktop', 'plugin.js')
const work = await mkdtemp(join(tmpdir(), 'hermes-swarm-desktop-'))

const stub = async (name, files) => {
  const dir = join(work, 'node_modules', name)
  await mkdir(dir, { recursive: true })
  await writeFile(join(dir, 'package.json'), JSON.stringify({
    name, version: '0.0.0-test', type: 'module',
    exports: { '.': './index.js', './jsx-runtime': './jsx-runtime.js', './status': './status.js' }
  }))
  for (const [file, body] of Object.entries(files)) {
    await writeFile(join(dir, file), body)
  }
}

const notifications = []
await stub('@hermes/plugin-sdk', {
  'index.js': `
    export const host = { notify: (n) => globalThis.__swarmNotifications.push(n) }
    export const useValue = () => undefined
    export const atom = (v) => ({ get: () => v, set: () => {} })
  `,
  'status.js': 'export const defineStatus = (x) => x\n'
})
await stub('react', {
  'index.js': 'export const useEffect = () => {}\nexport const useState = (v) => [v, () => {}]\nexport default { useEffect, useState }\n',
  'jsx-runtime.js': `
    export const jsx = (type, props, key) => ({ type, props: props || {}, key })
    export const jsxs = (type, props, key) => ({ type, props: props || {}, key })
    export const Fragment = 'Fragment'
  `
})
await stub('react/jsx-runtime', {
  'index.js': `
    export const jsx = (type, props, key) => ({ type, props: props || {}, key })
    export const jsxs = (type, props, key) => ({ type, props: props || {}, key })
    export const Fragment = 'Fragment'
  `
})
globalThis.__swarmNotifications = notifications

const target = join(work, 'plugin.js')
await copyFile(source, target)
try {
  const mod = await import(pathToFileURL(target).href)
  const plugin = mod.default
  const fail = (message) => { console.error('FAIL:', message); process.exitCode = 1 }
  if (!plugin || typeof plugin !== 'object') throw new Error('no default export object')
  if (plugin.id !== 'hermes-swarm') fail(`id is ${plugin.id}, expected hermes-swarm`)
  if (typeof plugin.register !== 'function') throw new Error('register is not a function')
  if (plugin.defaultEnabled !== false) fail('pane should be opt-in (defaultEnabled false)')

  const contributions = []
  const restCalls = []
  plugin.register({
    register: (c) => { contributions.push(c); return () => {} },
    registerMany: (cs) => { contributions.push(...cs); return () => {} },
    rest: (path, opts) => { restCalls.push({ path, opts }); return Promise.resolve({}) },
    socket: () => () => {},
    onEvent: () => () => {},
    onDispose: () => {},
    setTimeout: () => () => {},
    setInterval: () => () => {},
    storage: {},
    os: {}
  })

  const pane = contributions.find((c) => c.area === 'panes')
  if (!pane) throw new Error('no panes contribution registered')
  if (pane.id !== 'pane' || pane.title !== 'swarm') fail(`pane contribution is ${pane.id}/${pane.title}`)
  if (!pane.data || pane.data.placement !== 'right') fail('pane placement is not right')
  if (typeof pane.render !== 'function') throw new Error('pane render is not a function')
  const element = pane.render()
  if (!element || typeof element.type !== 'function') throw new Error('pane render did not return a component element')
  if (restCalls.length > 0) fail('register should not call ctx.rest eagerly; the pane polls on mount')
  if (notifications.length !== 1) fail('register did not report through host.notify')
  if (process.exitCode) process.exit(process.exitCode)
  console.log('desktop plugin contract OK: id=' + plugin.id + ' pane=' + pane.id + ' area=' + pane.area
    + ' placement=' + pane.data.placement + ' element=' + element.type.name)
} finally {
  await rm(work, { recursive: true, force: true })
}
