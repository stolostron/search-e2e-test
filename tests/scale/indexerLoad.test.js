// Copyright Contributors to the Open Cluster Management project

const { execSync } = require('child_process')
const { resolveAcmNamespace } = require('../common-lib/clusterAccess')
const { sleep } = require('../common-lib/sleep')
const { percentile } = require('../common-lib/indexerClient')
const { getSearchIndexerRoute, deleteIndexerRoute } = require('../common-lib/clusterAccess')
const {
  configurePostgresPVC,
  configurePostgresMemory,
  getPostgresPodName,
  resetPostgresDatabase,
} = require('../common-lib/configureSearchOperator')
const { sendLoadToIndexer } = require('../common-lib/indexerClient')

////////////////////////////////////////////////////////////
//
// ENVIROMENT
// Describes the cluster configuration. Ensures the initial state
// of the environment is consistent across tests.
const DB_STORAGE_SIZE = '20Gi'
const DB_MEMORY_REQUEST = '4Gi'
const DB_MEMORY_LIMIT = '8Gi'
// const INDEXER_REPLICAS = 1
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
// Test uses oc adm top pod to get the metrics.
const BASELINE_INDEXER_REQUEST_TIME_AVG_MS = 6000
const BASELINE_INDEXER_REQUEST_TIME_MAX_MS = 10000
const BASELINE_INDEXER_CPU_AVG = 0.6
const BASELINE_INDEXER_CPU_MAX = 0.8
const BASELINE_INDEXER_MEMORY_AVG = 350 * 1024 * 1024 // 250 MB
const BASELINE_INDEXER_MEMORY_MAX = 500 * 1024 * 1024 // 500 MB
const BASELINE_POSTGRES_CPU_AVG = 2.25
const BASELINE_POSTGRES_CPU_MAX = 2.9
const BASELINE_POSTGRES_MEMORY_AVG = 2 * 1024 * 1024 * 1024 // 2 GB
const BASELINE_POSTGRES_MEMORY_MAX = 2.5 * 1024 * 1024 * 1024 // 2.5 GB
////////////////////////////////////////////////////////////

// Scale runs can be long.
jest.setTimeout(10 * 60 * 1000) // 10 minutes

const ns = resolveAcmNamespace()
const TOP_SAMPLE_INTERVAL_MS = 1000

let indexerHost = ''
let topSummary = null
let requestTimeSummary = null

describe(`Indexer load tests [TEMPLATE: ${CLUSTER_TEMPLATE}, CLUSTERS: ${CLUSTERS}, RATE: ${RATE}]`, () => {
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
  it(`should send the load to the indexer and capture metrics`, async () => {
    const stopSampler = startTopPodSampler(ns, TOP_SAMPLE_INTERVAL_MS)
    requestTimeSummary = await sendLoadToIndexer(indexerHost, CLUSTER_TEMPLATE, CLUSTERS, RATE)
    let recordsAfterLoad = await waitForSearchResourceCount(1, 180000, 5000)
    topSummary = await stopSampler()
    expect(recordsAfterLoad).toBeGreaterThan(2000000) // cluster-100k.json * CLUSTERS
  })

  it('should not exceed baseline indexer request time metrics', async () => {
    expect(requestTimeSummary).toBeTruthy()

    const reqAvg = requestTimeSummary.avgMs
    const reqMax = requestTimeSummary.maxMs
    const reqP95 = requestTimeSummary.p95Ms
    const reqCount = requestTimeSummary.count

    const avgPct = round((reqAvg / BASELINE_INDEXER_REQUEST_TIME_AVG_MS) * 100).toFixed(2) + '%'
    const maxPct = round((reqMax / BASELINE_INDEXER_REQUEST_TIME_MAX_MS) * 100).toFixed(2) + '%'

    console.log(`
    === Indexer Load Test - Request Time Summary ===

    requests: ${reqCount}
    baseline(avg)= ${BASELINE_INDEXER_REQUEST_TIME_AVG_MS}ms   actual(avg)= ${round(reqAvg)}ms (${avgPct})
    baseline(max)= ${BASELINE_INDEXER_REQUEST_TIME_MAX_MS}ms   actual(max)= ${round(reqMax)}ms (${maxPct})
    actual(p95)= ${round(reqP95)}ms`)

    expect(
      reqAvg,
      `Indexer request avg ${round(reqAvg)}ms is greater than baseline + 20%: ${round(BASELINE_INDEXER_REQUEST_TIME_AVG_MS * 1.2)}ms`
    ).toBeLessThan(BASELINE_INDEXER_REQUEST_TIME_AVG_MS * 1.2)

    expect(
      reqMax,
      `Indexer request max ${round(reqMax)}ms is greater than baseline + 20%: ${round(BASELINE_INDEXER_REQUEST_TIME_MAX_MS * 1.2)}ms`
    ).toBeLessThan(BASELINE_INDEXER_REQUEST_TIME_MAX_MS * 1.2)
  })

  it('should not exceed baseline cpu and memory usage', async () => {
    expect(topSummary).toBeTruthy()
    const idxCpu = topSummary.indexer.cpu
    const idxMem = topSummary.indexer.memory
    const pgCpu = topSummary.postgres.cpu
    const pgMem = topSummary.postgres.memory

    function formatBytes(bytes) {
      return `${round(bytes / 1024 / 1024)} MB`
    }

    idxCpu.baselineMax = BASELINE_INDEXER_CPU_MAX
    idxCpu.baselineMaxPct = round((idxCpu.max / BASELINE_INDEXER_CPU_MAX) * 100).toFixed(2) + '%'
    idxCpu.baselineAvg = BASELINE_INDEXER_CPU_AVG
    idxCpu.baselineAvgPct = round((idxCpu.avg / BASELINE_INDEXER_CPU_AVG) * 100).toFixed(2) + '%'
    idxMem.baselineMax = formatBytes(BASELINE_INDEXER_MEMORY_MAX)
    idxMem.baselineMaxPct = round((idxMem.max / BASELINE_INDEXER_MEMORY_MAX) * 100).toFixed(2) + '%'
    idxMem.baselineAvg = formatBytes(BASELINE_INDEXER_MEMORY_AVG)
    idxMem.baselineAvgPct = round((idxMem.avg / BASELINE_INDEXER_MEMORY_AVG) * 100).toFixed(2) + '%'
    pgCpu.baselineMax = BASELINE_POSTGRES_CPU_MAX
    pgCpu.baselineMaxPct = round((pgCpu.max / BASELINE_POSTGRES_CPU_MAX) * 100).toFixed(2) + '%'
    pgCpu.baselineAvg = BASELINE_POSTGRES_CPU_AVG
    pgCpu.baselineAvgPct = round((pgCpu.avg / BASELINE_POSTGRES_CPU_AVG) * 100).toFixed(2) + '%'
    pgMem.baselineMax = formatBytes(BASELINE_POSTGRES_MEMORY_MAX)
    pgMem.baselineMaxPct = round((pgMem.max / BASELINE_POSTGRES_MEMORY_MAX) * 100).toFixed(2) + '%'
    pgMem.baselineAvg = formatBytes(BASELINE_POSTGRES_MEMORY_AVG)
    pgMem.baselineAvgPct = round((pgMem.avg / BASELINE_POSTGRES_MEMORY_AVG) * 100).toFixed(2) + '%'

    let metricsSummary = `
    === Indexer Load Test - Metrics Summary ===

    indexer cpu    : baseline(max)= ${idxCpu.baselineMax}\t baseline(average)= ${idxCpu.baselineAvg}\t\t max= ${idxCpu.max} (${idxCpu.baselineMaxPct})\t average= ${idxCpu.avg} (${idxCpu.baselineAvgPct})
    indexer memory : baseline(max)= ${idxMem.baselineMax}\t baseline(average)= ${idxMem.baselineAvg}\t max= ${formatBytes(idxMem.max)} (${idxMem.baselineMaxPct})\t average= ${formatBytes(idxMem.avg)} (${idxMem.baselineAvgPct})
    postgres cpu   : baseline(max)= ${pgCpu.baselineMax}\t baseline(average)= ${pgCpu.baselineAvg}\t max= ${pgCpu.max} (${pgCpu.baselineMaxPct})\t average= ${pgCpu.avg} (${pgCpu.baselineAvgPct})
    postgres memory: baseline(max)= ${pgMem.baselineMax}\t baseline(average)= ${pgMem.baselineAvg}\t max= ${formatBytes(pgMem.max)} (${pgMem.baselineMaxPct})\t average= ${formatBytes(pgMem.avg)} (${pgMem.baselineAvgPct})
`
    console.log(metricsSummary)

    // Metrics should be within 20% of baseline.
    expect(
      idxCpu.avg,
      `Indexer CPU avg is ${round(idxCpu.avg)} which is greater than baseline + 20%: ${round(BASELINE_INDEXER_CPU_AVG * 1.2)}`
    ).toBeLessThan(BASELINE_INDEXER_CPU_AVG * 1.2)
    expect(
      idxCpu.max,
      `Indexer CPU max is ${round(idxCpu.max)} which is greater than baseline + 20%: ${round(BASELINE_INDEXER_CPU_MAX * 1.2)}`
    ).toBeLessThan(BASELINE_INDEXER_CPU_MAX * 1.2)
    expect(
      idxMem.avg,
      `Indexer Memory avg is ${formatBytes(idxMem.avg)} which is greater than baseline + 20%: ${formatBytes(BASELINE_INDEXER_MEMORY_AVG * 1.2)}`
    ).toBeLessThan(BASELINE_INDEXER_MEMORY_AVG * 1.2)
    expect(
      idxMem.max,
      `Indexer Memory max is ${formatBytes(idxMem.max)} which is greater than baseline + 20%: ${formatBytes(BASELINE_INDEXER_MEMORY_MAX * 1.2)}`
    ).toBeLessThan(BASELINE_INDEXER_MEMORY_MAX * 1.2)
    expect(
      pgCpu.avg,
      `Postgres CPU avg is ${round(pgCpu.avg)} which is greater than baseline + 20%: ${round(BASELINE_POSTGRES_CPU_AVG * 1.2)}`
    ).toBeLessThan(BASELINE_POSTGRES_CPU_AVG * 1.2)
    expect(
      pgCpu.max,
      `Postgres CPU max is ${round(pgCpu.max)} which is greater than baseline + 20%: ${round(BASELINE_POSTGRES_CPU_MAX * 1.2)}`
    ).toBeLessThan(BASELINE_POSTGRES_CPU_MAX * 1.2)
    expect(
      pgMem.avg,
      `Postgres Memory avg is ${formatBytes(pgMem.avg)} which is greater than baseline + 20%: ${formatBytes(BASELINE_POSTGRES_MEMORY_AVG * 1.2)}`
    ).toBeLessThan(BASELINE_POSTGRES_MEMORY_AVG * 1.2)
    expect(
      pgMem.max,
      `Postgres Memory max is ${formatBytes(pgMem.max)} which is greater than baseline + 20%: ${formatBytes(BASELINE_POSTGRES_MEMORY_MAX * 1.2)}`
    ).toBeLessThan(BASELINE_POSTGRES_MEMORY_MAX * 1.2)

    // Also check if metrics are more than 20% lower than baseline.
    // Log if metrics are less than baseline, but dont fail the test.
    let warnings = ''
    if (idxCpu.avg < BASELINE_INDEXER_CPU_AVG * 0.8) {
      warnings += `⚠️ Indexer CPU avg ${round(idxCpu.avg)} is ${round((idxCpu.avg / BASELINE_INDEXER_CPU_AVG) * 100)}% of baseline ${round(BASELINE_INDEXER_CPU_AVG)}\n`
    }
    if (idxCpu.max < BASELINE_INDEXER_CPU_MAX * 0.8) {
      warnings += `⚠️ Indexer CPU max ${round(idxCpu.max)} is ${round((idxCpu.max / BASELINE_INDEXER_CPU_MAX) * 100)}% of baseline ${round(BASELINE_INDEXER_CPU_MAX)}\n`
    }
    if (idxMem.avg < BASELINE_INDEXER_MEMORY_AVG * 0.8) {
      warnings += `⚠️ Indexer Memory avg ${formatBytes(idxMem.avg)} is ${round((idxMem.avg / BASELINE_INDEXER_MEMORY_AVG) * 100)}% of baseline ${formatBytes(BASELINE_INDEXER_MEMORY_AVG)}\n`
    }
    if (idxMem.max < BASELINE_INDEXER_MEMORY_MAX * 0.8) {
      warnings += `⚠️ Indexer Memory max ${formatBytes(idxMem.max)} is ${round((idxMem.max / BASELINE_INDEXER_MEMORY_MAX) * 100)}% of baseline ${formatBytes(BASELINE_INDEXER_MEMORY_MAX)}\n`
    }
    if (pgCpu.avg < BASELINE_POSTGRES_CPU_AVG * 0.8) {
      warnings += `⚠️ Postgres CPU avg ${round(pgCpu.avg)} is ${round((pgCpu.avg / BASELINE_POSTGRES_CPU_AVG) * 100)}% of baseline ${round(BASELINE_POSTGRES_CPU_AVG)}\n`
    }
    if (pgCpu.max < BASELINE_POSTGRES_CPU_MAX * 0.8) {
      warnings += `⚠️ Postgres CPU max ${round(pgCpu.max)} is ${round((pgCpu.max / BASELINE_POSTGRES_CPU_MAX) * 100)}% of baseline ${round(BASELINE_POSTGRES_CPU_MAX)}\n`
    }
    if (pgMem.avg < BASELINE_POSTGRES_MEMORY_AVG * 0.8) {
      warnings += `⚠️ Postgres Memory avg ${formatBytes(pgMem.avg)} is ${round((pgMem.avg / BASELINE_POSTGRES_MEMORY_AVG) * 100)}% of baseline ${formatBytes(BASELINE_POSTGRES_MEMORY_AVG)}\n`
    }
    if (pgMem.max < BASELINE_POSTGRES_MEMORY_MAX * 0.8) {
      warnings += `⚠️ Postgres Memory max ${formatBytes(pgMem.max)} is ${round((pgMem.max / BASELINE_POSTGRES_MEMORY_MAX) * 100)}% of baseline ${formatBytes(BASELINE_POSTGRES_MEMORY_MAX)}\n`
    }
    if (warnings.length > 0) {
      console.log(warnings)
    }
  })

  it.concurrent('should release indexer CPU after load has stopped', async () => {
    console.log(
      `Checking if indexer CPU is released after load has stopped. Time hh:mm:ss: ${new Date().toLocaleTimeString()}`
    )
    const started = Date.now()
    const waitTimeoutMs = 60000 // Wait up to 60 seconds.
    let idxCpu = 100
    while (Date.now() - started < waitTimeoutMs && idxCpu > 0.1) {
      let idxCpuString = run(`oc adm top pod -n ${ns} |grep search-indexer-.* | awk '{print $2}'`)
      idxCpu = parseCpuToCores(idxCpuString)

      await sleep(1000) // Wait 1 second.
    }
    expect(idxCpu).toBeLessThanOrEqual(0.1) // 0.1 cores
  })

  // Run concurrent with the indexer CPU check because we need to measure how long it takes.
  it.concurrent('should release postgres CPU after load has stopped', async () => {
    console.log(`Checking if postgres CPU is released after load has stopped. Time: ${new Date().toLocaleTimeString()}`)
    const started = Date.now()
    const waitTimeoutMs = 60000 // Wait up to 60 seconds.
    let pgCpu = 100
    while (Date.now() - started < waitTimeoutMs && pgCpu > 0.1) {
      let pgCpuString = run(`oc adm top pod -n ${ns} | grep search-postgres-.* | awk '{print $2}'`)
      pgCpu = parseCpuToCores(pgCpuString)

      await sleep(1000) // Wait 1 second.
    }
    expect(pgCpu).toBeLessThanOrEqual(0.1) // 0.1 cores
  })

  afterAll(async () => {
    // Delete indexer route and network policy
    await deleteIndexerRoute()
  })
})

////////// HELPERS //////////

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

function startTopPodSampler(namespace, intervalMs = 1000) {
  const idxCpuSamples = []
  const idxMemSamples = []
  const pgCpuSamples = []
  const pgMemSamples = []
  let active = true

  const loop = (async () => {
    while (active) {
      const started = Date.now()
      try {
        const sample = collectTopPodSample(namespace)
        if (sample.indexer.cpu > 0 || sample.indexer.memory > 0) {
          idxCpuSamples.push(sample.indexer.cpu)
          idxMemSamples.push(sample.indexer.memory)
        }
        if (sample.postgres.cpu > 0 || sample.postgres.memory > 0) {
          pgCpuSamples.push(sample.postgres.cpu)
          pgMemSamples.push(sample.postgres.memory)
        }
      } catch (err) {
        console.log(`⚠️ top sampler failed: ${err.message}`)
      }

      const elapsed = Date.now() - started
      const waitMs = Math.max(0, intervalMs - elapsed)
      await sleep(waitMs)
    }
  })()

  return async () => {
    active = false
    await loop
    return {
      indexer: {
        cpu: summarizeNumericSeries(idxCpuSamples),
        memory: summarizeNumericSeries(idxMemSamples),
      },
      postgres: {
        cpu: summarizeNumericSeries(pgCpuSamples),
        memory: summarizeNumericSeries(pgMemSamples),
      },
    }
  }
}

function collectTopPodSample(namespace) {
  const out = run(`oc adm top pod -n ${namespace} --no-headers || true`)
  const lines = out
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean)

  let idxCpu = 0
  let idxMem = 0
  let pgCpu = 0
  let pgMem = 0

  for (const line of lines) {
    const cols = line.split(/\s+/)
    if (cols.length < 3) continue

    const pod = cols[0]
    const cpu = parseCpuToCores(cols[1])
    const mem = parseMemoryToBytes(cols[2])

    if (pod.startsWith('search-indexer-')) {
      idxCpu += cpu
      idxMem += mem
    }
    if (pod.startsWith('search-postgres-')) {
      pgCpu += cpu
      pgMem += mem
    }
  }

  return {
    indexer: { cpu: idxCpu, memory: idxMem },
    postgres: { cpu: pgCpu, memory: pgMem },
  }
}

function summarizeNumericSeries(points) {
  if (!points.length) {
    return { count: 0, max: 0, avg: 0, p90: 0 }
  }

  const sum = points.reduce((acc, v) => acc + v, 0)
  return {
    count: points.length,
    max: Math.max(...points),
    avg: round(sum / points.length),
    p90: percentile(points, 90),
  }
}

function parseCpuToCores(cpuText) {
  const v = cpuText.trim().toLowerCase()
  if (v.endsWith('m')) {
    return Number(v.slice(0, -1)) / 1000
  }
  return Number(v)
}

function parseMemoryToBytes(memText) {
  const v = memText.trim()
  const m = v.match(/^([0-9]*\.?[0-9]+)([KMGTE]i?)?$/)
  if (!m) return 0

  const value = Number(m[1])
  const unit = (m[2] || '').toUpperCase()
  const factor = {
    '': 1,
    K: 1000,
    M: 1000 ** 2,
    G: 1000 ** 3,
    T: 1000 ** 4,
    KI: 1024,
    MI: 1024 ** 2,
    GI: 1024 ** 3,
    TI: 1024 ** 4,
  }[unit]

  return value * (factor || 1)
}

function round(n) {
  return Number(n.toFixed(4))
}

function run(command) {
  return execSync(command, { stdio: ['pipe', 'pipe', 'pipe'] })
    .toString()
    .trim()
}
