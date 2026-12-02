// Copyright Contributors to the Open Cluster Management project

const { resolveAcmNamespace } = require('../common-lib/clusterAccess')
const { run } = require('../common-lib/cliClient')
const { sleep } = require('../common-lib/sleep')
const { getSearchIndexerRoute, deleteIndexerRoute } = require('../common-lib/clusterAccess')
const {
  configurePostgresPVC,
  configurePostgresMemory,
  resetPostgresDatabase,
} = require('../common-lib/configureSearchOperator')
const { waitForSearchResourceCount } = require('../common-lib/postgresClient')
const { sendLoadToIndexer } = require('../common-lib/indexerClient')
const { startTopPodSampler, parseCpuToCores, round } = require('../common-lib/metricsSamplerClient')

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

let indexerHost = ''
let topSummary = null
let requestTimeSummary = null

describe(`Indexer load tests [TEMPLATE: ${CLUSTER_TEMPLATE}, CLUSTERS: ${CLUSTERS}, RATE: ${RATE}]`, () => {
  beforeAll(async () => {
    // Create route to indexer and apply network policy
    indexerHost = await getSearchIndexerRoute()

    // Set up the test environment:
    //   - Configuring Postgres persistence. Storage size: ${DB_STORAGE_SIZE}
    //   - Confirming Postgres pod memory request and limit. [Request: ${DB_MEMORY_REQUEST}, Limit: ${DB_MEMORY_LIMIT}]
    //   - Reset Postgres database and metrics. Drops the search schema and restarts the Postgres pod.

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
    const stopSampler = startTopPodSampler(ns)
    requestTimeSummary = await sendLoadToIndexer(indexerHost, CLUSTER_TEMPLATE, CLUSTERS, RATE)
    let recordsAfterLoad = await waitForSearchResourceCount(ns, 1, 180000, 5000)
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
    ===== Request Time Summary =====
    requests     : ${reqCount}
    baseline(avg): ${BASELINE_INDEXER_REQUEST_TIME_AVG_MS} ms \tactual(avg)= ${round(reqAvg)} ms (${avgPct})
    baseline(max): ${BASELINE_INDEXER_REQUEST_TIME_MAX_MS} ms \tactual(max)= ${round(reqMax)} ms (${maxPct})
    actual(p95)  : ${round(reqP95)} ms`)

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
    ===== Metrics Summary =====
    indexer cpu    : baseline(max)= ${idxCpu.baselineMax} \t baseline(average)= ${idxCpu.baselineAvg}\t\t max= ${idxCpu.max} (${idxCpu.baselineMaxPct})\t average= ${idxCpu.avg} (${idxCpu.baselineAvgPct})
    indexer memory : baseline(max)= ${idxMem.baselineMax} \t baseline(average)= ${idxMem.baselineAvg}\t max= ${formatBytes(idxMem.max)} (${idxMem.baselineMaxPct})\t average= ${formatBytes(idxMem.avg)} (${idxMem.baselineAvgPct})
    postgres cpu   : baseline(max)= ${pgCpu.baselineMax} \t baseline(average)= ${pgCpu.baselineAvg}\t max= ${pgCpu.max} (${pgCpu.baselineMaxPct})\t average= ${pgCpu.avg} (${pgCpu.baselineAvgPct})
    postgres memory: baseline(max)= ${pgMem.baselineMax} \t baseline(average)= ${pgMem.baselineAvg}\t max= ${formatBytes(pgMem.max)} (${pgMem.baselineMaxPct})\t average= ${formatBytes(pgMem.avg)} (${pgMem.baselineAvgPct})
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

  // Run indexer and postgres CPU checks concurrently because we need to measure how long it takes to release the resources.
  it.concurrent('should release indexer CPU after load has stopped', async () => {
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

  it.concurrent('should release postgres CPU after load has stopped', async () => {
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

  // Indexer and postgres pods must not restart during the test.
  it.concurrent('should not restart indexer and postgres pods', async () => {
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

  afterAll(async () => {
    // Delete indexer route and network policy
    await deleteIndexerRoute()
  })
})

describe(`Indexer load tests [TEMPLATE: cluster-5k, CLUSTERS: 100, RATE: 1]`, () => {
  beforeAll(async () => {
    // Initialize the test environment
  })
  it.todo('should send the load to the indexer and capture metrics')
  it.todo('should not exceed baseline indexer request time metrics')
  it.todo('should not exceed baseline cpu and memory usage')
  it.todo('should release indexer CPU after load has stopped')
  it.todo('should release postgres CPU after load has stopped')
  it.todo('should not restart indexer and postgres pods')
})
