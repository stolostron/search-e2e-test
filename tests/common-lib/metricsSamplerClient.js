// Copyright Contributors to the OpenSearch project.

// Helper functions to sample metrics from the metrics sampler.
const { percentile } = require('./indexerClient')
const { run } = require('./cliClient')
const { sleep } = require('./sleep')

const TOP_SAMPLE_INTERVAL_MS = 1000

function startTopPodSampler(namespace) {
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
      const waitMs = Math.max(0, TOP_SAMPLE_INTERVAL_MS - elapsed)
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

module.exports = {
  startTopPodSampler,
  parseCpuToCores,
  round,
}
