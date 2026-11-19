// Copyright Contributors to the Open Cluster Management project

const { execSync } = require('child_process')
const { readFileSync } = require('fs')
const { join } = require('path')
const https = require('https')
const { getKubeadminToken, getThanosQuerierRoute, resolveAcmNamespace } = require('../common-lib/clusterAccess')
const { sleep } = require('../common-lib/sleep')
const { getSearchIndexerRoute, deleteIndexerRoute } = require('../common-lib/clusterAccess')
const {
  configurePostgresPVC,
  configurePostgresMemory,
  getPostgresPodName,
  resetPostgresDatabase,
} = require('../common-lib/configureSearchOperator')

////////////////////////////////////////////////////////////
//
// ENVIROMENT
// Describes the cluster configuration. Ensures the initial state
// of the environment is consistent across tests.
const DB_STORAGE_SIZE = '20Gi'
const DB_MEMORY_REQUEST = '4Gi'
const DB_MEMORY_LIMIT = '8Gi'
// const INDEXER_REPLICAS = Number(process.env.INDEXER_REPLICAS || 1)
//
// LOAD
// Describes the load sent to the indexer.
const CLUSTER_TEMPLATE = 'cluster-100k.json'
const CLUSTERS = 20
const RATE = 0.2 // 0.2 clusters per second. Sends every 5 seconds.
// const UPDATES_PER_MINUTE = 100
//
// BASELINE METRICS
// Describes the baseline metrics to evaluate the test results.
const BASELINE_INDEXER_CPU_AVG = 0.4
const BASELINE_INDEXER_CPU_MAX = 0.5
const BASELINE_INDEXER_MEMORY_AVG = 300 * 1024 * 1024 * 1024 // 300 MB
const BASELINE_INDEXER_MEMORY_MAX = 500 * 1024 * 1024 * 1024 // 500 MB
const BASELINE_POSTGRES_CPU_AVG = 0.3
const BASELINE_POSTGRES_CPU_MAX = 0.8
const BASELINE_POSTGRES_MEMORY_AVG = 2 * 1024 * 1024 * 1024 // 2 GB
const BASELINE_POSTGRES_MEMORY_MAX = 4.5 * 1024 * 1024 * 1024 // 4.5 GB

////////////////////////////////////////////////////////////

// Scale runs can be long.
jest.setTimeout(10 * 60 * 1000) // 10 minutes

const ns = resolveAcmNamespace()
const testStart = Math.floor(Date.now() / 1000)

let indexerHost = process.env.INDEXER_HOST
let recordsAfterLoad = 0

describe('Indexer load tests', () => {
  beforeAll(async () => {
    // Create route to indexer and apply network policy
    indexerHost = await getSearchIndexerRoute()

    console.log(`Setting up the test environment:
      - Configuring Postgres persistence. Storage size: ${DB_STORAGE_SIZE}
      - Confirming Postgres pod memory request and limit. [Request: ${DB_MEMORY_REQUEST}, Limit: ${DB_MEMORY_LIMIT}]
      - Reset Postgres database and metrics. Drops the search schema and restarts the Postgres pod.`)

    // Confirm Postgres persistence is configured.
    await configurePostgresPVC(DB_STORAGE_SIZE)

    // Confirm Postgres pod memory request and limit.
    await configurePostgresMemory(DB_MEMORY_REQUEST, DB_MEMORY_LIMIT)

    // Reset Postgres database and metrics.
    //   1. Drop search schema
    //   2. Restart Postgres pod, this resets the cpu and memory metrics
    //   3. Wait for Postgres pod to be ready
    await resetPostgresDatabase()
  })

  // Send load to the indexer.
  it(`should send load to the indexer [RATE: ${RATE}, CLUSTERS: ${CLUSTERS}, TEMPLATE: ${CLUSTER_TEMPLATE}]`, async () => {
    await sendLoadToIndexer()
    recordsAfterLoad = await waitForSearchResourceCount(1, 180000, 5000)
    expect(recordsAfterLoad).toBeGreaterThan(2000000) // cluster-100k.json * CLUSTERS
  })

  it('should log indexer and postgres usage summaries', async () => {
    const end = Math.floor(Date.now() / 1000)
    const rangeStart = testStart

    const indexerCpu = await summarizePrometheusMetric(
      `sum(rate(container_cpu_usage_seconds_total{namespace="${ns}",pod=~"search-indexer-.*",container!="POD",container!=""}[5m]))`,
      rangeStart,
      end
    )
    const indexerMem = await summarizePrometheusMetric(
      `sum(container_memory_working_set_bytes{namespace="${ns}",pod=~"search-indexer-.*",container!="POD",container!=""})`,
      rangeStart,
      end
    )
    const postgresCpu = await summarizePrometheusMetric(
      `sum(rate(container_cpu_usage_seconds_total{namespace="${ns}",pod=~"search-postgres-.*",container!="POD",container!=""}[5m]))`,
      rangeStart,
      end
    )
    const postgresMem = await summarizePrometheusMetric(
      `sum(container_memory_working_set_bytes{namespace="${ns}",pod=~"search-postgres-.*",container!="POD",container!=""})`,
      rangeStart,
      end
    )

    function formatBytes(bytes) {
      return `${round(bytes / 1024 / 1024)} MB`
    }

    let metricsSummary = `
    === Scale Test Metrics Summary ===
    records in search.resources: ${recordsAfterLoad}

    indexer  cpu (cores):    samples=${indexerCpu.count}  max=${round(indexerCpu.max)}\t\t avg=${round(indexerCpu.avg)}\t\t p90=${round(indexerCpu.p90)}
    indexer  memory (bytes): samples=${indexerMem.count}  max=${formatBytes(indexerMem.max)}\t avg=${formatBytes(indexerMem.avg)}\t p90=${formatBytes(indexerMem.p90)}
    postgres cpu (cores):    samples=${postgresCpu.count}  max=${round(postgresCpu.max)}\t\t avg=${round(postgresCpu.avg)}\t\t p90=${round(postgresCpu.p90)}
    postgres memory (bytes): samples=${postgresMem.count}  max=${formatBytes(postgresMem.max)}\t avg=${formatBytes(postgresMem.avg)}\t p90=${formatBytes(postgresMem.p90)}
    `

    console.log(metricsSummary)

    // Metrics should be within 20% of baseline.
    expect(
      indexerCpu.avg,
      `Indexer CPU avg is ${round(indexerCpu.avg)} which is greater than baseline ${BASELINE_INDEXER_CPU_AVG * 1.2}`
    ).toBeLessThan(BASELINE_INDEXER_CPU_AVG * 1.2)
    expect(
      indexerCpu.max,
      `Indexer CPU max is ${round(indexerCpu.max)} which is greater than baseline ${BASELINE_INDEXER_CPU_MAX * 1.2}`
    ).toBeLessThan(BASELINE_INDEXER_CPU_MAX * 1.2)
    expect(
      indexerMem.avg,
      `Indexer Memory avg is ${formatBytes(indexerMem.avg)} which is greater than baseline ${BASELINE_INDEXER_MEMORY_AVG * 1.2}`
    ).toBeLessThan(BASELINE_INDEXER_MEMORY_AVG * 1.2)
    expect(
      indexerMem.max,
      `Indexer Memory max is ${formatBytes(indexerMem.max)} which is greater than baseline ${BASELINE_INDEXER_MEMORY_MAX * 1.2}`
    ).toBeLessThan(BASELINE_INDEXER_MEMORY_MAX * 1.2)
    expect(
      postgresCpu.avg,
      `Postgres CPU avg is ${round(postgresCpu.avg)} which is greater than baseline ${BASELINE_POSTGRES_CPU_AVG * 1.2}`
    ).toBeLessThan(BASELINE_POSTGRES_CPU_AVG * 1.2)
    expect(
      postgresCpu.max,
      `Postgres CPU max is ${round(postgresCpu.max)} which is greater than baseline ${BASELINE_POSTGRES_CPU_MAX * 1.2}`
    ).toBeLessThan(BASELINE_POSTGRES_CPU_MAX * 1.2)
    expect(
      postgresMem.avg,
      `Postgres Memory avg is ${formatBytes(postgresMem.avg)} which is greater than baseline ${BASELINE_POSTGRES_MEMORY_AVG * 1.2}`
    ).toBeLessThan(BASELINE_POSTGRES_MEMORY_AVG * 1.2)
    expect(
      postgresMem.max,
      `Postgres Memory max is ${formatBytes(postgresMem.max)} which is greater than baseline ${BASELINE_POSTGRES_MEMORY_MAX * 1.2}`
    ).toBeLessThan(BASELINE_POSTGRES_MEMORY_MAX * 1.2)

    // Also check if metrics are more than 20% lower than baseline.
    // Log if metrics are less than baseline, but dont fail the test.
    if (indexerCpu.avg < BASELINE_INDEXER_CPU_AVG * 0.8) {
      console.log(
        `⚠️ Indexer CPU avg ${round(indexerCpu.avg)} is less than baseline ${round(BASELINE_INDEXER_CPU_AVG * 0.8)}`
      )
    }
    if (indexerCpu.max < BASELINE_INDEXER_CPU_MAX * 0.8) {
      console.log(
        `⚠️ Indexer CPU max ${round(indexerCpu.max)} is less than baseline ${round(BASELINE_INDEXER_CPU_MAX * 0.8)}`
      )
    }
    if (indexerMem.avg < BASELINE_INDEXER_MEMORY_AVG * 0.8) {
      console.log(
        `⚠️ Indexer Memory avg ${formatBytes(indexerMem.avg)} is less than baseline ${formatBytes(BASELINE_INDEXER_MEMORY_AVG * 0.8)}`
      )
    }
    if (indexerMem.max < BASELINE_INDEXER_MEMORY_MAX * 0.8) {
      console.log(
        `⚠️ Indexer Memory max ${formatBytes(indexerMem.max)} is less than baseline ${formatBytes(BASELINE_INDEXER_MEMORY_MAX * 0.8)}`
      )
    }
    if (postgresCpu.avg < BASELINE_POSTGRES_CPU_AVG * 0.8) {
      console.log(
        `⚠️ Postgres CPU avg ${round(postgresCpu.avg)} is less than baseline ${round(BASELINE_POSTGRES_CPU_AVG * 0.8)}`
      )
    }
    if (postgresCpu.max < BASELINE_POSTGRES_CPU_MAX * 0.8) {
      console.log(
        `⚠️ Postgres CPU max ${round(postgresCpu.max)} is less than baseline ${round(BASELINE_POSTGRES_CPU_MAX * 0.8)}`
      )
    }
    if (postgresMem.avg < BASELINE_POSTGRES_MEMORY_AVG * 0.8) {
      console.log(
        `⚠️ Postgres Memory avg ${formatBytes(postgresMem.avg)} is less than baseline ${formatBytes(BASELINE_POSTGRES_MEMORY_AVG * 0.8)}`
      )
    }
    if (postgresMem.max < BASELINE_POSTGRES_MEMORY_MAX * 0.8) {
      console.log(
        `⚠️ Postgres Memory max ${formatBytes(postgresMem.max)} is less than baseline ${formatBytes(BASELINE_POSTGRES_MEMORY_MAX * 0.8)}`
      )
    }
  })

  afterAll(async () => {
    // Delete indexer route and network policy
    await deleteIndexerRoute()
  })
})

async function sendLoadToIndexer() {
  if (RATE <= 0) {
    throw new Error(`RATE must be > 0. Received: ${RATE}`)
  }

  const payloadPath = join(__dirname, '..', 'k6', 'payloads', CLUSTER_TEMPLATE)
  const template = JSON.parse(readFileSync(payloadPath, 'utf8'))
  const intervalMs = Math.floor(1000 / RATE)
  const startedAt = Date.now()
  let success = 0
  const sendErrors = []
  const inFlight = []

  for (let i = 1; i <= CLUSTERS; i++) {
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
        success++
      })
      .catch((err) => {
        sendErrors.push(`Indexer sync failed for ${clusterName}: ${err.message}`)
      })
    inFlight.push(p)

    console.log(`Sending load for mock cluster ${clusterName}. [${i} of ${CLUSTERS}]`)
  }

  await Promise.all(inFlight)

  if (sendErrors.length > 0) {
    throw new Error(`Failed ${sendErrors.length} indexer sync requests. First error: ${sendErrors[0]}`)
  }

  expect(success).toBe(CLUSTERS)
}

async function getSearchResourceCountOrZero() {
  try {
    return await getSearchResourceCount()
  } catch (err) {
    const msg = err && err.message ? err.message : ''
    if (
      msg.includes('relation "search.resources" does not exist') ||
      msg.includes('database "search" does not exist')
    ) {
      return 0
    }
    throw err
  }
}

async function getSearchResourceCount() {
  // console.log(`Getting search resource count in namespace ${ns}`)
  const postgresPod = await getPostgresPodName()
  // -tA: tuples-only + unaligned so output is just the count, not a table.
  const sql = `psql -U searchuser -d search -tAc 'SELECT COUNT(*) FROM search.resources;'`
  const out = run(`oc exec -n ${ns} ${postgresPod} -- bash -c "${sql}"`)
  const count = Number(out.trim())
  if (!Number.isFinite(count)) {
    throw new Error(`Unable to parse resource count from output: ${out}`)
  }
  return count
}

async function waitForSearchResourceCount(minCount, timeoutMs, intervalMs) {
  // console.log(`Waiting for search resource count to be >= ${minCount} in namespace ${ns}`)
  const started = Date.now()
  while (Date.now() - started < timeoutMs) {
    const count = await getSearchResourceCountOrZero()
    if (count >= minCount) {
      return count
    }
    await sleep(intervalMs)
  }
  return getSearchResourceCountOrZero()
}

async function summarizePrometheusMetric(promql, start, end, step = '30s') {
  const route = await getThanosQuerierRoute()
  const token = getKubeadminToken()

  const base = new URL(route)
  base.pathname = '/api/v1/query_range'
  base.searchParams.set('query', promql)
  base.searchParams.set('start', String(start))
  base.searchParams.set('end', String(end))
  base.searchParams.set('step', step)

  const body = await httpGet(base.toString(), token)
  const parsed = JSON.parse(body)
  const series = parsed?.data?.result?.[0]?.values || []
  const points = series.map((pair) => Number(pair[1])).filter((v) => Number.isFinite(v))

  if (!points.length) {
    return { count: 0, max: 0, avg: 0, p90: 0 }
  }

  const sum = points.reduce((acc, v) => acc + v, 0)
  return {
    count: points.length,
    max: Math.max(...points),
    avg: sum / points.length,
    p90: percentile(points, 90),
  }
}

function percentile(values, p) {
  if (!values.length) return 0
  const sorted = [...values].sort((a, b) => a - b)
  const index = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1))
  return sorted[index]
}

function round(n) {
  return Number(n.toFixed(4))
}

function postSync(host, clusterName, payload, overwriteState) {
  const target = host.startsWith('http://') || host.startsWith('https://') ? new URL(host) : new URL(`https://${host}`)
  const path = `/aggregator/clusters/${clusterName}/sync`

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
        res.on('end', () => resolve({ statusCode: res.statusCode }))
      }
    )

    req.on('error', reject)
    req.write(payload)
    req.end()
  })
}

function httpGet(url, token) {
  const target = new URL(url)
  return new Promise((resolve, reject) => {
    const req = https.request(
      {
        hostname: target.hostname,
        port: target.port || 443,
        path: `${target.pathname}${target.search}`,
        method: 'GET',
        rejectUnauthorized: false,
        headers: {
          Authorization: `Bearer ${token}`,
        },
      },
      (res) => {
        let data = ''
        res.on('data', (chunk) => {
          data += chunk
        })
        res.on('end', () => {
          if (res.statusCode !== 200) {
            reject(new Error(`HTTP ${res.statusCode} from ${url}: ${data}`))
            return
          }
          resolve(data)
        })
      }
    )

    req.on('error', reject)
    req.end()
  })
}

function run(command) {
  return execSync(command, { stdio: ['pipe', 'pipe', 'pipe'] })
    .toString()
    .trim()
}
