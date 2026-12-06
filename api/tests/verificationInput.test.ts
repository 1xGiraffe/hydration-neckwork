import { describe, expect, it } from 'vitest'
import { normalizeVerificationInput } from '../src/services/contractVerificationService.ts'

const source = { language: 'Solidity', sources: { 'src/A.sol': { content: 'contract A {}' } }, settings: { optimizer: { enabled: true, runs: 200 }, evmVersion: 'paris' } }

describe('normalizeVerificationInput', () => {
  it('accepts release and prerelease build ids with or without the v', () => {
    for (const version of ['0.8.20+commit.a1b79de6', 'v0.8.19+commit.7dd6d404', 'v0.9.0-pre.1+commit.91c99213', '0.8.21-nightly.2023.5.2+commit.ad48b713']) {
      expect(normalizeVerificationInput(version, source).ok).toBe(true)
    }
  })

  it('refuses a version that is a path, a url, shell text or not a full build id', () => {
    for (const version of [
      '../../../../etc/passwd', '/bin/sh', 'file:///etc/passwd', 'http://169.254.169.254/latest/meta-data/',
      '0.8.22 $(id)', '0.8.22; id', 'v0.8.20-;sleep 3;+commit.deadbeef', '0.8.22+commit.4fc1097e/../../../../etc/passwd',
      'v0.8.20-../../../../tmp/x+commit.deadbeef', '0.8.22-..\\..\\tmp\\x+commit.aa', '0.8.20', 'latest', '0.8.20+commit.ABCDEF12',
    ]) {
      expect(normalizeVerificationInput(version, source), version).toMatchObject({ ok: false })
    }
  })

  it('keeps only inline source text and refuses a source solc would have to read', () => {
    const withExtras = { ...source, sources: { 'src/A.sol': { content: 'contract A {}', keccak256: '0x00' } } }
    const ok = normalizeVerificationInput('0.8.20+commit.a1b79de6', withExtras)
    expect(ok.ok && ok.stdJsonInput.sources).toEqual({ 'src/A.sol': { content: 'contract A {}' } })
    expect(normalizeVerificationInput('0.8.20+commit.a1b79de6', { ...source, sources: { 'src/A.sol': { urls: ['/etc/passwd'] } } })).toMatchObject({ ok: false })
    expect(normalizeVerificationInput('0.8.20+commit.a1b79de6', { ...source, sources: {} })).toMatchObject({ ok: false })
  })

  it('drops the model checker and passes the bytecode-shaping settings unchanged', () => {
    const res = normalizeVerificationInput('0.8.20+commit.a1b79de6', { ...source, settings: { ...source.settings, viaIR: true, modelChecker: { engine: 'chc', solvers: ['z3', 'eld'] } } })
    expect(res.ok && res.stdJsonInput.settings).toEqual({ optimizer: { enabled: true, runs: 200 }, evmVersion: 'paris', viaIR: true })
  })

  it('accepts Yul and refuses other languages', () => {
    expect(normalizeVerificationInput('0.8.20+commit.a1b79de6', { ...source, language: 'Yul' }).ok).toBe(true)
    expect(normalizeVerificationInput('0.8.20+commit.a1b79de6', { ...source, language: 'Vyper' })).toMatchObject({ ok: false })
  })
})
