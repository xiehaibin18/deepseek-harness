import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, onTestFinished } from 'vitest'
import {
  AOT_THIN_WORKSPACE_EXTERNALS,
  discoverOfficialPluginSpecifiers,
  indexWorkspaceManifests,
  planExternalModuleResolutions,
  planStaticPluginEntries,
  renderAotEntryModule,
  renderBuiltinPluginsModule,
  resolveWorkspaceExportFile,
} from './build-aot-web-host.ts'

describe('build-aot-web-host helpers', () => {
  it('discovers official plugins from workspace cordis YAML files and resolves built exports', () => {
    const root = mkdtempSync(join(tmpdir(), 'dsh-aot-builder-'))
    onTestFinished(() => { rmSync(root, { recursive: true, force: true }) })

    const bundleDir = join(root, 'packages/bundle/sample')
    const pluginDir = join(root, 'packages/core/sample-plugin')
    const toolsDir = join(root, 'packages/core/tools')
    const browseHostDir = join(root, 'packages/host/directory-picker-browse')
    const browseUiDir = join(root, 'packages/client/ui-directory-picker-browse')
    const mcpClientDir = join(root, 'packages/mcp/mcp-client')
    for (const dir of [bundleDir, join(pluginDir, 'lib'), join(toolsDir, 'lib'), join(browseHostDir, 'lib'), join(browseUiDir, 'lib'), join(mcpClientDir, 'lib')]) {
      mkdirSync(dir, { recursive: true })
    }

    writeFileSync(join(bundleDir, 'package.json'), JSON.stringify({ name: '@deepseek-ai/dsh-sample-bundle' }))
    writeFileSync(join(bundleDir, 'cordis.patch.yml'), [
      '- insert:',
      '    - id: sample',
      '      name: "@deepseek-ai/dsh-sample-plugin"',
      '    - id: sample-sub',
      '      name: "@deepseek-ai/dsh-sample-plugin/tools"',
      '    - id: tools',
      '      name: "@deepseek-ai/dsh-tools"',
      '    - id: external-ignored',
      '      name: "third-party-plugin"',
      '',
    ].join('\n'))

    writeFileSync(join(pluginDir, 'package.json'), JSON.stringify({
      name: '@deepseek-ai/dsh-sample-plugin',
      exports: {
        '.': { import: './lib/index.js' },
        './tools': './lib/tools.js',
      },
    }))
    writeFileSync(join(pluginDir, 'lib/index.js'), 'export const name = "sample"\n')
    writeFileSync(join(pluginDir, 'lib/tools.js'), 'export const name = "sample-tools"\n')

    writeFileSync(join(toolsDir, 'package.json'), JSON.stringify({
      name: '@deepseek-ai/dsh-tools',
      exports: { '.': './lib/index.js' },
    }))
    writeFileSync(join(toolsDir, 'lib/index.js'), 'export const name = "tools"\n')

    writeFileSync(join(browseHostDir, 'package.json'), JSON.stringify({
      name: '@deepseek-ai/dsh-host-directory-picker-browse',
      exports: { '.': './lib/index.js' },
    }))
    writeFileSync(join(browseHostDir, 'lib/index.js'), 'export const name = "browse-host"\n')
    writeFileSync(join(browseUiDir, 'package.json'), JSON.stringify({
      name: '@deepseek-ai/dsh-client-ui-directory-picker-browse',
      exports: { '.': './lib/index.js' },
    }))
    writeFileSync(join(browseUiDir, 'lib/index.js'), 'export const name = "browse-ui"\n')
    writeFileSync(join(mcpClientDir, 'package.json'), JSON.stringify({
      name: '@deepseek-ai/dsh-mcp-client',
      exports: { '.': './lib/index.js' },
    }))
    writeFileSync(join(mcpClientDir, 'lib/index.js'), 'export const name = "mcp-client"\n')

    const specifiers = discoverOfficialPluginSpecifiers(root)
    expect(specifiers).toContain('@deepseek-ai/dsh-sample-plugin')
    expect(specifiers).toContain('@deepseek-ai/dsh-sample-plugin/tools')
    expect(specifiers).toContain('@deepseek-ai/dsh-tools')
    expect(specifiers).not.toContain('third-party-plugin')

    const manifests = indexWorkspaceManifests(root)
    expect(resolveWorkspaceExportFile('@deepseek-ai/dsh-sample-plugin/tools', manifests))
      .toBe(join(pluginDir, 'lib/tools.js'))

    const stagingDir = join(root, 'apps/cli/.aot-staging')
    const plan = planStaticPluginEntries(root, stagingDir, 'darwin')
    expect(plan.unresolved).toEqual([])
    expect(plan.keptExternal).toEqual(['@deepseek-ai/dsh-tools'])
    expect(plan.entries.map(e => e.specifier)).toEqual([
      '@deepseek-ai/dsh-client-ui-directory-picker-browse',
      '@deepseek-ai/dsh-host-directory-picker-browse',
      '@deepseek-ai/dsh-mcp-client',
      '@deepseek-ai/dsh-sample-plugin',
      '@deepseek-ai/dsh-sample-plugin/tools',
    ])

    const generated = renderBuiltinPluginsModule(plan.entries)
    expect(generated).toContain('["@deepseek-ai/dsh-sample-plugin", () => import("../../../packages/core/sample-plugin/lib/index.js")]')
    expect(generated).not.toContain('@deepseek-ai/dsh-tools')
  })

  it('keeps dsh-session out of the AOT-thin external boundary', () => {
    expect(AOT_THIN_WORKSPACE_EXTERNALS).toContain('@deepseek-ai/cordis')
    expect(AOT_THIN_WORKSPACE_EXTERNALS).toContain('@deepseek-ai/dsh-credentials')
    expect(AOT_THIN_WORKSPACE_EXTERNALS).toContain('@deepseek-ai/dsh-launch-environment')
    expect(AOT_THIN_WORKSPACE_EXTERNALS).toContain('@deepseek-ai/dsh-scope')
    expect(AOT_THIN_WORKSPACE_EXTERNALS).toContain('@deepseek-ai/dsh-tools')
    expect(AOT_THIN_WORKSPACE_EXTERNALS).toContain('@deepseek-ai/dsh-llm')
    expect(AOT_THIN_WORKSPACE_EXTERNALS).toContain('@deepseek-ai/dsh-storage')
    expect(AOT_THIN_WORKSPACE_EXTERNALS).not.toContain('@deepseek-ai/dsh-session')
  })

  it('dispatches embedded PTC worker and initializer stripping modes before CLI boot and pins external resolutions', () => {
    const entry = renderAotEntryModule('../../../packages/ptc-runtime/ptc-runtime-node/lib/process.js', [
      { specifier: '@deepseek-ai/dsh-scope', targetPath: '../../../packages/core/scope/lib/index.js' },
    ])
    const ptcIndex = entry.indexOf("DSH_PTC_RUNTIME_NODE === '1'")
    const stripIndex = entry.indexOf('DSH_PTC_STRIP_INITIALIZER !== undefined')
    const pluginIndex = entry.indexOf("name: 'dsh-aot-workspace-externals'")
    const cliIndex = entry.indexOf("Symbol.for('dsh.ptc.embeddedRuntime')")
    const appBootIndex = entry.indexOf("await import('@deepseek-ai/dsh-app-boot')")
    expect(ptcIndex).toBeGreaterThan(-1)
    expect(stripIndex).toBeGreaterThan(ptcIndex)
    expect(pluginIndex).toBeGreaterThan(stripIndex)
    expect(cliIndex).toBeGreaterThan(pluginIndex)
    expect(appBootIndex).toBeGreaterThan(pluginIndex)
    expect(entry).toContain('"@deepseek-ai/dsh-scope": "../../../packages/core/scope/lib/index.js"')
    expect(entry).toContain('resolve(aotStagingDir, rel)')
    expect(entry).toContain('await import("../../../packages/ptc-runtime/ptc-runtime-node/lib/process.js")')
  })

  it('plans built JS entrypoints for workspace externals', () => {
    const root = mkdtempSync(join(tmpdir(), 'dsh-aot-ext-plan-'))
    onTestFinished(() => { rmSync(root, { recursive: true, force: true }) })
    const scopeDir = join(root, 'packages/core/scope')
    mkdirSync(join(scopeDir, 'lib'), { recursive: true })
    writeFileSync(join(scopeDir, 'package.json'), JSON.stringify({
      name: '@deepseek-ai/dsh-scope',
      exports: {
        '.': { types: './lib/types/index.d.ts', default: './lib/index.js' },
        './src/*': './src/*',
        './package.json': './package.json',
      },
    }))
    writeFileSync(join(scopeDir, 'lib/index.js'), 'export const ok = true\n')

    const plan = planExternalModuleResolutions(root, join(root, 'apps/cli/.aot-staging'))
    expect(plan.resolutions).toEqual([
      { specifier: '@deepseek-ai/dsh-scope', targetPath: '../../../packages/core/scope/lib/index.js' },
    ])
    expect(plan.missing).not.toContain('@deepseek-ai/dsh-scope')
    expect(plan.missing).toContain('@deepseek-ai/cordis')
  })
})
