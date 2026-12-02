// Copyright Contributors to the OpenSearch project.

// Helper functions to query the Postgres database.
const { getPostgresPodName } = require('./configureSearchOperator')
const { execSync } = require('child_process')
const { run } = require('./cliClient')
const { sleep } = require('./sleep')

async function getSearchResourceCountOrZero(ns) {
  try {
    return await getSearchResourceCount(ns)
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

async function getSearchResourceCount(ns) {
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

async function waitForSearchResourceCount(ns, minCount, timeoutMs, intervalMs) {
  // console.log(`Waiting for search resource count to be >= ${minCount} in namespace ${ns}`)
  const started = Date.now()
  while (Date.now() - started < timeoutMs) {
    const count = await getSearchResourceCountOrZero(ns)
    if (count >= minCount) {
      return count
    }
    await sleep(intervalMs)
  }
  return getSearchResourceCountOrZero(ns)
}

module.exports = {
  waitForSearchResourceCount,
}
