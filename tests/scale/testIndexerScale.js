// Copyright Contributors to the Open Cluster Management project

/**
 * Indexer scale test (Node version).
 *
 * This script mirrors the k6 indexer-sync scenario for environments where
 * running k6 is not convenient.
 *
 * Usage example:
 *   INDEXER_HOST=<route-host> TEST_VUS=3 TEST_DURATION=120s CLUSTER_PAYLOAD_SIZE=100k \
 *   node tests/scale/testIndexerScale.js
 */

const { readFileSync } = require('fs')
const { join } = require('path')
const https = require('https')
const { randomUUID } = require('crypto')
const assert = require('assert')

process.env.NODE_TLS_REJECT_UNAUTHORIZED = '0'

const VALID_PAYLOAD_SIZES = ['5k', '100k', '150k']

function parseDurationMs(v, fallback = 60000) {
  if (!v) return fallback
  if (/^\d+$/.test(v)) return Number(v)
  if (/^\d+s$/i.test(v)) return Number(v.slice(0, -1)) * 1000
  if (/^\d+m$/i.test(v)) return Number(v.slice(0, -1)) * 60 * 1000
  throw new Error(`Unsupported TEST_DURATION format: ${v}`)
}

function percentile(values, p) {
  if (!values.length) return 0
  const sorted = [...values].sort((a, b) => a - b)
  const index = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1))
  return sorted[index]
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

function loadPayload(fileName) {
  const p = join(__dirname, '..', 'k6', 'payloads', fileName)
  return JSON.parse(readFileSync(p, 'utf8'))
}

function buildPayload(template, clusterName) {
  return JSON.stringify(template).replaceAll('<<CLUSTER_NAME>>', clusterName)
}

function buildDeltaPayload(template, clusterName) {
  return JSON.stringify(template).replaceAll('<<CLUSTER_NAME>>', clusterName).replaceAll('<<UID>>', randomUUID())
}

function resolveIndexerTarget(input) {
  const normalized = input.startsWith('http://') || input.startsWith('https://') ? input : `https://${input}`
  const u = new URL(normalized)
  return {
    hostname: u.hostname,
    port: u.port ? Number(u.port) : 443,
  }
}

function postSync({ target, clusterName, payload, isFullState }) {
  const path = `/aggregator/clusters/${clusterName}/sync`
  const start = Date.now()

  return new Promise((resolve, reject) => {
    const req = https.request(
      {
        hostname: target.hostname,
        port: target.port,
        method: 'POST',
        path,
        rejectUnauthorized: false,
        headers: {
          'Content-Type': 'application/json',
          'X-Overwrite-State': isFullState ? 'true' : 'false',
          'Content-Length': Buffer.byteLength(payload),
        },
      },
      (res) => {
        res.on('data', () => {})
        res.on('end', () => {
          resolve({
            status: res.statusCode,
            latencyMs: Date.now() - start,
            syncType: isFullState ? 'full' : 'delta',
          })
        })
      }
    )

    req.on('error', reject)
    req.write(payload)
    req.end()
  })
}

async function runVu({ vuId, target, endAt, fullTemplate, deltaTemplate, stats, minWaitMs, maxWaitMs }) {
  const clusterName = `node-scale-cluster-${vuId}`

  const fullPayload = buildPayload(fullTemplate, clusterName)
  let result = await postSync({ target, clusterName, payload: fullPayload, isFullState: true })
  stats.total++
  if (result.status !== 200) stats.failed++
  stats.full.push(result.latencyMs)

  while (Date.now() < endAt) {
    const isDelta = Math.random() < 10 / 11
    const payload = isDelta ? buildDeltaPayload(deltaTemplate, clusterName) : buildPayload(fullTemplate, clusterName)

    result = await postSync({
      target,
      clusterName,
      payload,
      isFullState: !isDelta,
    }).catch(() => ({ status: 0, latencyMs: 0, syncType: isDelta ? 'delta' : 'full' }))

    stats.total++
    if (result.status !== 200) stats.failed++
    if (result.syncType === 'full') stats.full.push(result.latencyMs)
    else stats.delta.push(result.latencyMs)

    const waitMs = Math.floor(Math.random() * (maxWaitMs - minWaitMs + 1) + minWaitMs)
    await sleep(waitMs)
  }
}

async function main() {
  const host = process.env.INDEXER_HOST
  assert(host, 'INDEXER_HOST is required (for example: search-indexer-open-cluster-management.apps.<domain>)')
  const target = resolveIndexerTarget(host)

  const payloadSize = process.env.CLUSTER_PAYLOAD_SIZE || '5k'
  assert(
    VALID_PAYLOAD_SIZES.includes(payloadSize),
    `Unsupported CLUSTER_PAYLOAD_SIZE: ${payloadSize}. Must be one of: ${VALID_PAYLOAD_SIZES.join(', ')}`
  )

  const vus = Number(process.env.TEST_VUS || 2)
  const durationMs = parseDurationMs(process.env.TEST_DURATION, 60000)
  const minWaitMs = Number(process.env.MIN_WAIT_MS || 5000)
  const maxWaitMs = Number(process.env.MAX_WAIT_MS || 30000)

  const p95FullMax = Number(process.env.P95_FULL_MAX_MS || 30000)
  const p95DeltaMax = Number(process.env.P95_DELTA_MAX_MS || 5000)
  const maxErrorRate = Number(process.env.MAX_ERROR_RATE || 0.1)

  const fullTemplate = loadPayload(`cluster-${payloadSize}.json`)
  const deltaTemplate = loadPayload('update-pod.json')
  const endAt = Date.now() + durationMs

  const stats = {
    total: 0,
    failed: 0,
    full: [],
    delta: [],
  }

  console.log(`Starting indexer scale test: host=${host}, vus=${vus}, durationMs=${durationMs}, payload=${payloadSize}`)

  await Promise.all(
    Array.from({ length: vus }, (_, i) =>
      runVu({
        vuId: i + 1,
        target,
        endAt,
        fullTemplate,
        deltaTemplate,
        stats,
        minWaitMs,
        maxWaitMs,
      })
    )
  )

  const p95Full = percentile(stats.full, 95)
  const p95Delta = percentile(stats.delta, 95)
  const errorRate = stats.total ? stats.failed / stats.total : 0

  console.log('\n=== Indexer Scale Summary ===')
  console.log(`Total requests: ${stats.total}`)
  console.log(`Failed requests: ${stats.failed}`)
  console.log(`Error rate: ${(errorRate * 100).toFixed(2)}%`)
  console.log(`full sync p95: ${p95Full} ms (${stats.full.length} samples)`)
  console.log(`delta sync p95: ${p95Delta} ms (${stats.delta.length} samples)`)

  assert(errorRate < maxErrorRate, `Error rate ${(errorRate * 100).toFixed(2)}% exceeds limit ${maxErrorRate * 100}%`)
  assert(p95Full < p95FullMax, `full sync p95 ${p95Full}ms exceeds ${p95FullMax}ms`)
  assert(p95Delta < p95DeltaMax, `delta sync p95 ${p95Delta}ms exceeds ${p95DeltaMax}ms`)
}

main().catch((err) => {
  console.error('\nIndexer scale test failed')
  console.error(err)
  process.exit(1)
})
