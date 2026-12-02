// Copyright Contributors to the Open Cluster Management project

const { join } = require('path')
const { readFileSync } = require('fs')
const https = require('https')
const { sleep } = require('./sleep')

async function sendLoadToIndexer(indexerHost, clusterTemplate, clusters, rate) {
  if (rate <= 0) {
    throw new Error(`RATE must be > 0. Received: ${rate}`)
  }

  const payloadPath = join(__dirname, '..', 'k6', 'payloads', clusterTemplate)
  const template = JSON.parse(readFileSync(payloadPath, 'utf8'))
  const intervalMs = Math.floor(1000 / rate)
  const startedAt = Date.now()
  let success = 0
  const sendErrors = []
  const inFlight = []
  const requestTimesMs = []

  for (let i = 1; i <= clusters; i++) {
    const scheduledAt = startedAt + (i - 1) * intervalMs
    const waitMs = scheduledAt - Date.now()
    if (waitMs > 0) {
      await sleep(waitMs)
    }

    const clusterName = `scale-mock-${i}`
    const payload = JSON.stringify(template).replaceAll('<<CLUSTER_NAME>>', clusterName)

    const p = postSync(indexerHost, clusterName, payload, true)
      .then((res) => {
        if (res.statusCode !== 200) {
          sendErrors.push(`Indexer sync failed for ${clusterName} with status ${res.statusCode}`)
          return
        }
        requestTimesMs.push(res.elapsedMs)
        success++
      })
      .catch((err) => {
        sendErrors.push(`Indexer sync failed for ${clusterName}: ${err.message}`)
      })
    inFlight.push(p)

    let msg =
      i === clusters
        ? `✅ Sent ${clusters} mock clusters.      ${' '.repeat(clusters)}\n`
        : `⏳ Sending ${i} of ${clusters} clusters.${'.'.repeat(i)}`
    process.stdout.write(msg)
  }

  await Promise.all(inFlight)

  if (sendErrors.length > 0) {
    throw new Error(`Failed ${sendErrors.length} indexer sync requests. First error: ${sendErrors[0]}`)
  }

  expect(success).toBe(clusters)

  return summarizeRequestTimes(requestTimesMs)
}

function summarizeRequestTimes(timesMs) {
  if (!timesMs.length) {
    return { count: 0, minMs: 0, maxMs: 0, avgMs: 0, p95Ms: 0 }
  }

  const sum = timesMs.reduce((acc, v) => acc + v, 0)
  return {
    count: timesMs.length,
    minMs: Math.min(...timesMs),
    maxMs: Math.max(...timesMs),
    avgMs: sum / timesMs.length,
    p95Ms: percentile(timesMs, 95),
  }
}

function postSync(host, clusterName, payload, overwriteState) {
  const target = host.startsWith('http://') || host.startsWith('https://') ? new URL(host) : new URL(`https://${host}`)
  const path = `/aggregator/clusters/${clusterName}/sync`
  const started = Date.now()

  return new Promise((resolve, reject) => {
    const req = https.request(
      {
        hostname: target.hostname,
        port: target.port || 443,
        method: 'POST',
        path,
        rejectUnauthorized: false,
        headers: {
          'Content-Type': 'application/json',
          'X-Overwrite-State': overwriteState ? 'true' : 'false',
          'Content-Length': Buffer.byteLength(payload),
        },
      },
      (res) => {
        res.on('data', () => {})
        res.on('end', () => resolve({ statusCode: res.statusCode, elapsedMs: Date.now() - started }))
      }
    )

    req.on('error', reject)
    req.write(payload)
    req.end()
  })
}

function percentile(values, p) {
  if (!values.length) return 0
  const sorted = [...values].sort((a, b) => a - b)
  const index = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1))
  return sorted[index]
}

module.exports = {
  percentile,
  sendLoadToIndexer,
}
