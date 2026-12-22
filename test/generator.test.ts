import { describe, expect, it } from 'vitest'
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { generate } from '../generator/main.js'
import { applyPatch } from '../generator/overrides.js'
import { IGNORED_SCHEMAS, loadEffectiveSpec } from '../generator/model.js'
import { toCamel, toLowerCamel } from '../generator/naming.js'
import { ENDPOINTS } from '../src/client.js'

const ROOT = join(fileURLToPath(import.meta.url), '..', '..')
const SPEC_FILE = join(ROOT, 'spec', 'openapi.json')
const OVERRIDES_FILE = join(ROOT, 'spec', 'overrides.json')

describe('generator', () => {
  it('is deterministic: two runs produce byte-identical output', async () => {
    const dir1 = mkdtempSync(join(tmpdir(), 'exo-gen-'))
    const dir2 = mkdtempSync(join(tmpdir(), 'exo-gen-'))
    await generate(SPEC_FILE, OVERRIDES_FILE, dir1)
    await generate(SPEC_FILE, OVERRIDES_FILE, dir2)
    for (const name of ['schemas.ts', 'operations.ts']) {
      expect(readFileSync(join(dir1, name), 'utf8')).toBe(readFileSync(join(dir2, name), 'utf8'))
    }
  })

  it('output is invariant to spec serialization order', async () => {
    const raw = JSON.parse(readFileSync(SPEC_FILE, 'utf8'))
    // Arrays under these keys are structural (their order must not matter);
    // other arrays (e.g. examples) are content and keep their order.
    const STRUCTURAL = new Set(['parameters', 'enum', 'required', 'tags', 'type'])
    const shuffle = (v: any, key: string | undefined): any => {
      if (Array.isArray(v)) {
        const items = v.map((x) => shuffle(x, key))
        return STRUCTURAL.has(key ?? '') ? items.reverse() : items
      }
      if (v !== null && typeof v === 'object') {
        const out: Record<string, any> = {}
        for (const k of Object.keys(v).reverse()) out[k] = shuffle(v[k], k)
        return out
      }
      return v
    }

    const dir = mkdtempSync(join(tmpdir(), 'exo-gen-'))
    const shuffledFile = join(dir, 'shuffled.json')
    writeFileSync(shuffledFile, JSON.stringify(shuffle(raw, undefined)))

    const dirA = mkdtempSync(join(tmpdir(), 'exo-gen-'))
    const dirB = mkdtempSync(join(tmpdir(), 'exo-gen-'))
    await generate(SPEC_FILE, OVERRIDES_FILE, dirA)
    await generate(shuffledFile, OVERRIDES_FILE, dirB)
    for (const name of ['schemas.ts', 'operations.ts']) {
      expect(readFileSync(join(dirA, name), 'utf8')).toBe(readFileSync(join(dirB, name), 'utf8'))
    }
  })

  it('covers every operation and schema from the spec', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'exo-gen-'))
    await generate(SPEC_FILE, OVERRIDES_FILE, dir)
    const operations = readFileSync(join(dir, 'operations.ts'), 'utf8')
    const schemas = readFileSync(join(dir, 'schemas.ts'), 'utf8')
    const spec = loadEffectiveSpec(SPEC_FILE, OVERRIDES_FILE)

    // Every operationId becomes a method.
    for (const op of spec.operations) {
      const method = new RegExp(`^  ${toLowerCamel(op.operationId)}\\(`, 'm')
      expect(operations, `missing method for ${op.operationId}`).toMatch(method)
    }

    // Every component schema (except the ignored duplicates) becomes a type.
    const names = [...spec.schemas.keys()].filter((n) => !IGNORED_SCHEMAS.has(n))
    for (const name of names) {
      const typeName = toCamel(name)
      const re = new RegExp(`^export (interface|type) ${typeName}[\\s{=]`, 'm')
      expect(schemas, `missing type for ${name}`).toMatch(re)
    }
  })

  it('orders methods alphabetically by operationId', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'exo-gen-'))
    await generate(SPEC_FILE, OVERRIDES_FILE, dir)
    const operations = readFileSync(join(dir, 'operations.ts'), 'utf8')
    const spec = loadEffectiveSpec(SPEC_FILE, OVERRIDES_FILE)

    const actual = [...operations.matchAll(/^  (\w+)\(/gm)].map((m) => m[1]!)
    const expected = [...spec.operations]
      .sort((a, b) => (a.operationId < b.operationId ? -1 : 1))
      .map((op) => toLowerCamel(op.operationId))
    expect(actual).toEqual(expected)
  })

  it('keeps the committed generated code in sync with the spec', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'exo-gen-'))
    await generate(SPEC_FILE, OVERRIDES_FILE, dir)
    for (const name of ['schemas.ts', 'operations.ts']) {
      const expected = readFileSync(join(ROOT, 'src', 'generated', name), 'utf8')
      expect(readFileSync(join(dir, name), 'utf8')).toBe(expected)
    }
  })

  it('generates one error class per spec error body schema', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'exo-gen-'))
    await generate(SPEC_FILE, OVERRIDES_FILE, dir)
    const schemas = readFileSync(join(dir, 'schemas.ts'), 'utf8')

    const classes = [...schemas.matchAll(/^export class (\w+) extends APIError</gm)].map(
      (m) => m[1]!,
    )
    expect(classes).toEqual([
      'DeleteModelConflictResponseError',
      'ErrorResponseError',
      'ImpactErrorResponseError',
      'RateLimitedError',
    ])
  })

  it('wires declared error classes into generated operations', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'exo-gen-'))
    await generate(SPEC_FILE, OVERRIDES_FILE, dir)
    const operations = readFileSync(join(dir, 'operations.ts'), 'utf8')

    // get-live-balance declares a 429 rate-limited body.
    expect(operations).toMatch(/errors: \{\s*429: RateLimitedError\s*\}/)
    // delete-model declares 403/404 error-response and 412 delete-model-conflict-response.
    expect(operations).toMatch(
      /errors: \{\s*403: ErrorResponseError,\s*404: ErrorResponseError,\s*412: DeleteModelConflictResponseError,?\s*\}/,
    )
    // get-env-impact declares an inline {message} body: no error class.
    const start = operations.indexOf('  getEnvImpact(')
    expect(start).toBeGreaterThan(-1)
    const method = operations.slice(start, operations.indexOf('\n  }', start))
    expect(method).not.toMatch(/\berrors:/)
  })

  it('fails when an error class name collides with a generated type name', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'exo-gen-'))
    const specFile = join(dir, 'spec.json')
    writeFileSync(
      specFile,
      JSON.stringify({
        openapi: '3.0.0',
        info: { title: 'test', version: '1.0.0' },
        paths: {
          '/things': {
            get: {
              operationId: 'list-things',
              responses: {
                '200': {
                  description: 'OK',
                  content: {
                    'application/json': { schema: { $ref: '#/components/schemas/thing' } },
                  },
                },
                '404': {
                  description: '404',
                  content: {
                    'application/json': { schema: { $ref: '#/components/schemas/rate-limited' } },
                  },
                },
              },
            },
          },
        },
        components: {
          schemas: {
            'zone-name': { type: 'string', enum: ['a-1'] },
            thing: { type: 'object', properties: { id: { type: 'string' } } },
            'rate-limited': { type: 'object', properties: { error: { type: 'string' } } },
            // Generates the type RateLimitedError, clashing with the error class for rate-limited.
            'rate-limited-error': { type: 'object', properties: { error: { type: 'string' } } },
          },
        },
      }),
    )
    const overridesFile = join(dir, 'overrides.json')
    writeFileSync(overridesFile, '[]')

    const out = mkdtempSync(join(tmpdir(), 'exo-gen-'))
    await expect(generate(specFile, overridesFile, out)).rejects.toThrow(/RateLimitedError/)
  })

  it('ENDPOINTS covers exactly the zones in the zone-name enum', () => {
    const raw = JSON.parse(readFileSync(SPEC_FILE, 'utf8'))
    const zones = raw.components.schemas['zone-name'].enum as string[]
    const expected = Object.fromEntries(zones.map((z) => [z, `https://api-${z}.exoscale.com/v2`]))
    expect(ENDPOINTS).toEqual(expected)
  })

  it('renders named array schemas as arrays', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'exo-gen-'))
    const specFile = join(dir, 'spec.json')
    const overridesFile = join(dir, 'overrides.json')
    writeFileSync(
      specFile,
      JSON.stringify({
        openapi: '3.0.0',
        info: { title: 'test', version: '1.0.0' },
        components: {
          schemas: {
            'zone-name': { type: 'string', enum: ['a-1', 'b-2'] },
            thing: { type: 'object', properties: { id: { type: 'string' } } },
            things: { type: 'array', items: { $ref: '#/components/schemas/thing' } },
            names: { type: 'array', items: { type: 'string' } },
          },
        },
      }),
    )
    writeFileSync(overridesFile, '[]')

    const out = mkdtempSync(join(tmpdir(), 'exo-gen-'))
    await generate(specFile, overridesFile, out)
    const schemas = readFileSync(join(out, 'schemas.ts'), 'utf8')
    expect(schemas).toContain('export type Things = Thing[]')
    expect(schemas).toContain('export type Names = string[]')
    expect(schemas).toContain(`'a-1': 'https://api-a-1.exoscale.com/v2'`)
  })

  // writeParamSpec writes a one-operation fixture spec with a single optional
  // query parameter `labels` (the given schema) and returns the file paths.
  function writeParamSpec(labelsSchema: any, overridesFile: string): string {
    const dir = mkdtempSync(join(tmpdir(), 'exo-gen-'))
    const specFile = join(dir, 'spec.json')
    writeFileSync(
      specFile,
      JSON.stringify({
        openapi: '3.0.0',
        info: { title: 'test', version: '1.0.0' },
        paths: {
          '/things': {
            get: {
              operationId: 'list-things',
              parameters: [{ in: 'query', required: false, name: 'labels', schema: labelsSchema }],
              responses: { 200: { description: 'OK' } },
            },
          },
        },
        components: { schemas: { 'zone-name': { type: 'string', enum: ['a-1', 'b-2'] } } },
      }),
    )
    writeFileSync(overridesFile, '[]')
    return specFile
  }

  it('renders record query params as Record and serializes them as deepObject', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'exo-gen-'))
    const specFile = writeParamSpec(
      { type: 'object', additionalProperties: { type: 'string', maxLength: 255 } },
      join(dir, 'overrides.json'),
    )

    const out = mkdtempSync(join(tmpdir(), 'exo-gen-'))
    await generate(specFile, join(dir, 'overrides.json'), out)
    const operations = readFileSync(join(out, 'operations.ts'), 'utf8')
    expect(operations).toContain('labels?: Record<string, string>')
    expect(operations).toContain(
      'for (const [k, v] of Object.entries(params?.labels ?? {})) query[`labels[${k}]`] = v',
    )
  })

  it('silences the legacy scalar branch of oneOf record query params', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'exo-gen-'))
    const specFile = writeParamSpec(
      {
        oneOf: [
          { type: 'string', description: 'Legacy space-separated key=value list.' },
          { type: 'object', additionalProperties: { type: 'string' } },
        ],
      },
      join(dir, 'overrides.json'),
    )

    const out = mkdtempSync(join(tmpdir(), 'exo-gen-'))
    await generate(specFile, join(dir, 'overrides.json'), out)
    const operations = readFileSync(join(out, 'operations.ts'), 'utf8')
    expect(operations).toContain('labels?: Record<string, string>')
    expect(operations).toContain(
      'for (const [k, v] of Object.entries(params?.labels ?? {})) query[`labels[${k}]`] = v',
    )
    expect(operations).not.toContain('labels?: string')
  })

  it('fails on oneOf query params with multiple record branches', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'exo-gen-'))
    const specFile = writeParamSpec(
      {
        oneOf: [
          { type: 'object', additionalProperties: { type: 'string' } },
          { type: 'object', additionalProperties: { type: 'integer' } },
        ],
      },
      join(dir, 'overrides.json'),
    )

    const out = mkdtempSync(join(tmpdir(), 'exo-gen-'))
    await expect(generate(specFile, join(dir, 'overrides.json'), out)).rejects.toThrow(
      /multiple record branches/,
    )
  })
})

describe('spec overrides', () => {
  it('applies add, remove and replace ops without mutating the input', () => {
    const doc = { a: { b: 'x', c: 1 }, list: ['x'] }
    const patched = applyPatch(doc, [
      { op: 'remove', path: '/a/b' },
      { op: 'add', path: '/a/d', value: true },
      { op: 'replace', path: '/a/c', value: 2 },
      { op: 'replace', path: '/list/0', value: 'y' },
    ])
    expect(patched).toEqual({ a: { c: 2, d: true }, list: ['y'] })
    expect(doc).toEqual({ a: { b: 'x', c: 1 }, list: ['x'] })
  })

  it('ignores extra keys such as reason', () => {
    const patched = applyPatch({ a: 1 }, [{ op: 'add', path: '/b', value: 2, reason: 'because' }])
    expect(patched).toEqual({ a: 1, b: 2 })
  })

  it('fails on invalid or stale overrides', () => {
    const doc = { a: { b: 1 } }
    expect(() => applyPatch(doc, 'nope')).toThrow(/JSON array of operations/)
    expect(() => applyPatch(doc, [42])).toThrow(/must be an object/)
    expect(() => applyPatch(doc, [{ op: 'move', path: '/a', from: '/b' }])).toThrow(
      /unsupported op "move"/,
    )
    expect(() => applyPatch(doc, [{ op: 'remove', path: 'a/b' }])).toThrow(/invalid path/)
    expect(() => applyPatch(doc, [{ op: 'add', path: '/a/c' }])).toThrow(/requires a "value"/)
    expect(() => applyPatch(doc, [{ op: 'remove', path: '/a/missing' }])).toThrow(
      /cannot remove "\/a\/missing": not present in spec/,
    )
    expect(() => applyPatch(doc, [{ op: 'replace', path: '/a/missing', value: 2 }])).toThrow(
      /cannot replace "\/a\/missing": not present in spec/,
    )
    expect(() => applyPatch(doc, [{ op: 'remove', path: '/nope/deep' }])).toThrow(
      /path "\/nope\/deep" not found in spec/,
    )
  })
})
