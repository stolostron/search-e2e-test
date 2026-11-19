// Copyright Contributors to the Open Cluster Management project

const { execSync } = require('child_process')
const { readFileSync } = require('fs')
const { join } = require('path')
const https = require('https')
const { getKubeadminToken, getThanosQuerierRoute, resolveAcmNamespace } = require('../common-lib/clusterAccess')
const { sleep } = require('../common-lib/sleep')

// Scale runs can be long.
jest.setTimeout(15 * 60 * 1000)

// ENVIROMENT SETTINGS
const DB_STORAGE_SIZE = process.env.DB_STORAGE_SIZE || '20Gi'
const DB_STORAGE_CLASS = 'default' // with default storage class
const DB_MEMORY_REQUEST = process.env.DB_MEMORY_REQUEST || '4Gi'
const DB_MEMORY_LIMIT = process.env.DB_MEMORY_LIMIT || '8Gi'
const INDEXER_REPLICAS = Number(process.env.INDEXER_REPLICAS || 1)

// LOAD
const CLUSTER_TEMPLATE = process.env.CLUSTER_TEMPLATE || 'cluster-100k.json'
const CLUSTERS = Number(process.env.CLUSTERS || 20)
const RATE = Number(process.env.RATE || 0.2)
const UPDATES_PER_MINUTE = Number(process.env.UPDATES_PER_MINUTE || 100)

// BASELINE BENCHMARKS
const BASELINE_INDEXER_CPU_AVG = 0.09
const BASELINE_INDEXER_CPU_MAX = 0.2
const BASELINE_INDEXER_MEMORY_AVG = 300 * 1024 * 1024 * 1024 // 300 MB
const BASELINE_INDEXER_MEMORY_MAX = 500 * 1024 * 1024 * 1024 // 500 MB
const BASELINE_POSTGRES_CPU_AVG = 0.3
const BASELINE_POSTGRES_CPU_MAX = 0.8
const BASELINE_POSTGRES_MEMORY_AVG = 2 * 1024 * 1024 * 1024 // 2 GB
const BASELINE_POSTGRES_MEMORY_MAX = 4.5 * 1024 * 1024 * 1024 // 4.5 GB

const ns = resolveAcmNamespace()
const routeName = 'search-indexer-automation-scale'
const networkPolicyName = 'search-indexer-automation-route-access'
const testStart = Math.floor(Date.now() / 1000)

let indexerHost = process.env.INDEXER_HOST
let didCreateRoute = false
let recordsAfterLoad = 0

describe('Indexer scale tests', () => {
  beforeAll(async () => {
    // Create route to indexer and apply network policy
    await createRouteAndNetworkPolicy()

    // Confirm search persistence is configured.
    await setSearchPersistence()

    // Confirm Postgres pod memory request and limit.
    await setPostgresMemory()

    // Drop existing search schema in the search database.
    await dropSearchSchema()

    // Restart Postgres pod.
    await restartPostgresPod()

    // Wait for Postgres and indexer pods to be ready.
    await waitForPostgresAndIndexerPods()
  })

  // Send load to the indexer.
  it('should send load to the indexer', async () => {
    await sendLoadToIndexer()
    recordsAfterLoad = await waitForSearchResourceCount(1, 180000, 5000)
    expect(recordsAfterLoad).toBeGreaterThan(100000) // FIXME: This doesn't seem correct.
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
    indexer cpu (cores):     samples=${indexerCpu.count}  max=${round(indexerCpu.max)}\t\t avg=${round(indexerCpu.avg)}\t\t p90=${round(indexerCpu.p90)}
    indexer memory (bytes):  samples=${indexerMem.count}  max=${formatBytes(indexerMem.max)}\t avg=${formatBytes(indexerMem.avg)}\t p90=${formatBytes(indexerMem.p90)}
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
    expect(
      indexerCpu.avg,
      `Indexer CPU avg is ${indexerCpu.avg} which is less than baseline ${BASELINE_INDEXER_CPU_AVG * 0.8}`
    ).toBeGreaterThan(BASELINE_INDEXER_CPU_AVG * 0.8)
    expect(
      indexerCpu.max,
      `Indexer CPU max is ${indexerCpu.max} which is less than baseline ${BASELINE_INDEXER_CPU_MAX * 0.8}`
    ).toBeGreaterThan(BASELINE_INDEXER_CPU_MAX * 0.8)
    expect(
      indexerMem.avg,
      `Indexer Memory avg is ${indexerMem.avg} which is less than baseline ${BASELINE_INDEXER_MEMORY_AVG * 0.8}`
    ).toBeGreaterThan(BASELINE_INDEXER_MEMORY_AVG * 0.8)
    expect(
      indexerMem.max,
      `Indexer Memory max is ${indexerMem.max} which is less than baseline ${BASELINE_INDEXER_MEMORY_MAX * 0.8}`
    ).toBeGreaterThan(BASELINE_INDEXER_MEMORY_MAX * 0.8)
    expect(
      postgresCpu.avg,
      `Postgres CPU avg is ${postgresCpu.avg} which is less than baseline ${BASELINE_POSTGRES_CPU_AVG * 0.8}`
    ).toBeGreaterThan(BASELINE_POSTGRES_CPU_AVG * 0.8)
    expect(
      postgresCpu.max,
      `Postgres CPU max is ${postgresCpu.max} which is less than baseline ${BASELINE_POSTGRES_CPU_MAX * 0.8}`
    ).toBeGreaterThan(BASELINE_POSTGRES_CPU_MAX * 0.8)
    expect(
      postgresMem.avg,
      `Postgres Memory avg is ${postgresMem.avg} which is less than baseline ${BASELINE_POSTGRES_MEMORY_AVG * 0.8}`
    ).toBeGreaterThan(BASELINE_POSTGRES_MEMORY_AVG * 0.8)
    expect(
      postgresMem.max,
      `Postgres Memory max is ${postgresMem.max} which is less than baseline ${BASELINE_POSTGRES_MEMORY_MAX * 0.8}`
    ).toBeGreaterThan(BASELINE_POSTGRES_MEMORY_MAX * 0.8)
  })

  afterAll(async () => {
    // Delete route and network policy
    await deleteRouteAndNetworkPolicy()
  })
})

async function createRouteAndNetworkPolicy() {
  run(`oc apply -f - <<'EOF'
apiVersion: networking.k8s.io/v1
kind: NetworkPolicy
metadata:
  name: ${networkPolicyName}
  namespace: ${ns}
spec:
  podSelector:
    matchLabels:
      name: search-indexer
  policyTypes:
  - Ingress
  ingress:
  - from:
    - namespaceSelector:
        matchLabels:
          kubernetes.io/metadata.name: openshift-ingress
    ports:
    - port: 3010
      protocol: TCP
EOF`)

  try {
    indexerHost = run(`oc get route ${routeName} -n ${ns} -o jsonpath='{.spec.host}'`)
  } catch (_) {
    run(`oc create route passthrough ${routeName} --service=search-indexer --insecure-policy=Redirect -n ${ns}`)
    didCreateRoute = true
    await sleep(1000)
    indexerHost = run(`oc get route ${routeName} -n ${ns} -o jsonpath='{.spec.host}'`)
  }

  if (!indexerHost) {
    throw new Error('Unable to resolve indexer route host')
  }
}

async function deleteRouteAndNetworkPolicy() {
  console.log(`Deleting network policy ${networkPolicyName} in namespace ${ns}`)
  run(`oc delete networkpolicy ${networkPolicyName} -n ${ns} --ignore-not-found`)
  if (didCreateRoute) {
    run(`oc delete route ${routeName} -n ${ns} --ignore-not-found`)
  }
}

async function setSearchPersistence() {
  console.log('Setting search persistence.')
  let postgresPvcs = getPostgresPvcs()

  if (!postgresPvcs.length) {
    await enableSearchPersistence()
    const ok = await waitForPostgresPvc(180000, 5000)
    if (!ok) {
      throw new Error(`Failed to configure Search persistence. No postgres PVCs found in namespace ${ns}.`)
    }
    postgresPvcs = getPostgresPvcs()
  }

  const nonBound = postgresPvcs.filter((pvc) => pvc.status?.phase !== 'Bound')
  if (nonBound.length) {
    throw new Error(
      `Expected postgres PVCs to be Bound. Non-Bound PVCs: ${nonBound.map((p) => p.metadata.name).join(', ')}`
    )
  }
}

function getPostgresPvcs() {
  // console.log(`Getting postgres PVCs in namespace ${ns}`)
  const raw = run(`oc get pvc -n ${ns} -o json`)
  const parsed = JSON.parse(raw)
  return (parsed.items || []).filter((pvc) => {
    const name = pvc.metadata?.name || ''
    const labels = pvc.metadata?.labels || {}
    return name.includes('-search')
  })
}

async function enableSearchPersistence() {
  const storageClassName = process.env.SEARCH_DB_STORAGE_CLASS || getDefaultStorageClassName()
  const searchRaw = run(`oc get search -n ${ns} -o json`)
  const searchItems = JSON.parse(searchRaw).items || []
  if (!searchItems.length) {
    throw new Error(`Search CR not found in namespace ${ns}; unable to configure persistence.`)
  }

  const searchName = searchItems[0].metadata?.name
  run(
    `oc patch search ${searchName} -n ${ns} --type=merge -p '{"spec":{"dbStorage":{"size":"${DB_STORAGE_SIZE}","storageClassName":"${storageClassName}"}}}'`
  )
}

function getDefaultStorageClassName() {
  console.log(`Getting default storage class`)
  const raw = run('oc get storageclass -o json')
  const classes = JSON.parse(raw).items || []

  const defaultClass = classes.find((sc) => {
    const ann = sc.metadata?.annotations || {}
    return (
      ann['storageclass.kubernetes.io/is-default-class'] === 'true' ||
      ann['storageclass.beta.kubernetes.io/is-default-class'] === 'true'
    )
  })

  if (!defaultClass?.metadata?.name) {
    throw new Error('Unable to determine default StorageClass for the cluster.')
  }

  return defaultClass.metadata.name
}

async function waitForPostgresPvc(timeoutMs, intervalMs) {
  console.log(`Waiting for postgres PVC to be bound in namespace ${ns}`)
  const started = Date.now()
  while (Date.now() - started < timeoutMs) {
    const pvcs = getPostgresPvcs()
    if (pvcs.length > 0 && pvcs.every((pvc) => pvc.status?.phase === 'Bound')) {
      return true
    }
    await sleep(intervalMs)
  }
  return false
}

async function setPostgresMemory() {
  console.log(`Setting Postgres memory. Request: ${DB_MEMORY_REQUEST}, Limit: ${DB_MEMORY_LIMIT}`)
  const searchCr = getSearchCr()

  try {
    run(
      `oc patch search ${searchCr.metadata.name} -n ${ns} --type=merge -p '{"spec":{"deployments":{"database":{"resources":{"requests":{"memory":"${DB_MEMORY_REQUEST}"},"limits":{"memory":"${DB_MEMORY_LIMIT}"}}}}}}'`
    )
  } catch (error) {
    console.log(`Failed to set Postgres memory request/limit. ${error.message}`)
  }

  const updated = getSearchCr(searchCr.metadata.name)
  const request = updated.spec?.deployments?.database?.resources?.requests?.memory || ''
  const limit = updated.spec?.deployments?.database?.resources?.limits?.memory || ''
  expect(request).toBe(DB_MEMORY_REQUEST)
  expect(limit).toBe(DB_MEMORY_LIMIT)
}

function getSearchCr(preferredName) {
  const raw = run(`oc get search -n ${ns} -o json`)
  const items = JSON.parse(raw).items || []
  if (!items.length) {
    throw new Error(`Search CR not found in namespace ${ns}`)
  }

  if (preferredName) {
    return items.find((item) => item.metadata?.name === preferredName) || items[0]
  }

  return items.find((item) => item.metadata?.name === 'search-v2-operator') || items[0]
}

async function dropSearchSchema() {
  console.log(`Dropping search schema to reset database.`)
  const postgresPod = await getPostgresPodName()
  try {
    run(
      `oc exec -n ${ns} ${postgresPod} -- bash -c \"psql -U searchuser -d search -c 'DROP SCHEMA IF EXISTS search CASCADE;'\"`
    )
  } catch (error) {
    console.log(`Failed to drop search database. ${error.message}`)
    throw error
  }
}

async function restartPostgresPod() {
  console.log(`Restarting postgres pod in namespace ${ns}`)
  const postgresPod = await getPostgresPodName()
  run(`oc delete pod ${postgresPod} -n ${ns} --wait=true`)
}

async function waitForPostgresAndIndexerPods() {
  console.log(`Waiting for postgres and indexer pods to be ready in namespace ${ns}`)
  waitForPodReady('name=search-postgres', 300)
  waitForPodReady('name=search-indexer', 300)
}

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

    console.log(`Scheduled load for mock cluster ${clusterName}. [${i} of ${CLUSTERS}]`)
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
  console.log(`Getting search resource count in namespace ${ns}`)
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
  console.log(`Waiting for search resource count to be >= ${minCount} in namespace ${ns}`)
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

function waitForPodReady(selector, timeoutSeconds) {
  run(`oc wait --for=condition=Ready pod -l ${selector} -n ${ns} --timeout=${timeoutSeconds}s`)
}

async function getPostgresPodName() {
  const pod = run(`oc get pods -n ${ns} -l name=search-postgres -o jsonpath='{.items[0].metadata.name}'`).trim()
  if (!pod) {
    throw new Error('Unable to resolve search-postgres pod name')
  }
  return pod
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
