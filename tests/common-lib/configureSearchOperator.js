// Copyright Contributors to the Open Cluster Management project

const { execSync } = require('child_process')
const { resolveAcmNamespace } = require('./clusterAccess')
const { sleep } = require('./sleep')

const ns = resolveAcmNamespace()

function run(command) {
  return execSync(command, { stdio: ['pipe', 'pipe', 'pipe'] })
    .toString()
    .trim()
}

async function configurePostgresPVC(storageSize) {
  let postgresPvcs = getPostgresPvcs()

  if (!postgresPvcs.length) {
    await enableSearchPersistence(storageSize)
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
  const raw = run(`oc get pvc -n ${ns} -o json`)
  const parsed = JSON.parse(raw)
  return (parsed.items || []).filter((pvc) => {
    const name = pvc.metadata?.name || ''
    return name.includes('-search')
  })
}

async function enableSearchPersistence(storageSize) {
  const storageClassName = process.env.SEARCH_DB_STORAGE_CLASS || getDefaultStorageClassName()
  const searchRaw = run(`oc get search -n ${ns} -o json`)
  const searchItems = JSON.parse(searchRaw).items || []
  if (!searchItems.length) {
    throw new Error(`Search CR not found in namespace ${ns}; unable to configure persistence.`)
  }

  const searchName = searchItems[0].metadata?.name
  run(
    `oc patch search ${searchName} -n ${ns} --type=merge -p '{"spec":{"dbStorage":{"size":"${storageSize}","storageClassName":"${storageClassName}"}}}'`
  )
}

function getDefaultStorageClassName() {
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
  //   console.log(`Waiting for postgres PVC to be bound in namespace ${ns}`)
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

async function configurePostgresMemory(request, limit) {
  //   console.log(`Configuring Postgres memory. [Request: ${request}, Limit: ${limit}]`)
  const searchCr = getSearchCr()

  try {
    run(
      `oc patch search ${searchCr.metadata.name} -n ${ns} --type=merge -p '{"spec":{"deployments":{"database":{"resources":{"requests":{"memory":"${request}"},"limits":{"memory":"${limit}"}}}}}}'`
    )
  } catch (error) {
    console.log(`Failed to set Postgres memory request/limit. ${error.message}`)
  }

  const updated = getSearchCr(searchCr.metadata.name)
  const updatedRequest = updated.spec?.deployments?.database?.resources?.requests?.memory || ''
  const updatedLimit = updated.spec?.deployments?.database?.resources?.limits?.memory || ''
  expect(updatedRequest).toBe(request)
  expect(updatedLimit).toBe(limit)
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

async function resetPostgresDatabase() {
  //   console.log(`Resetting Postgres database and metrics. This will drop the search schema and restart the Postgres pod.`)
  await dropSearchSchema()
  await restartPostgresPod()
  //   await waitForPostgresPodReady()
  // Wait for postgres pod to be ready.
  run(`oc wait --for=condition=Ready pod -l name=search-postgres -n ${ns} --timeout=60s`)
}

async function dropSearchSchema() {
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
  const postgresPod = await getPostgresPodName()
  run(`oc delete pod ${postgresPod} -n ${ns} --wait=true`)
}

async function getPostgresPodName() {
  const pod = run(`oc get pods -n ${ns} -l name=search-postgres -o jsonpath='{.items[0].metadata.name}'`).trim()
  if (!pod) {
    throw new Error('Unable to resolve search-postgres pod name')
  }
  return pod
}

exports.configurePostgresPVC = configurePostgresPVC
exports.configurePostgresMemory = configurePostgresMemory
exports.getPostgresPodName = getPostgresPodName
exports.resetPostgresDatabase = resetPostgresDatabase
