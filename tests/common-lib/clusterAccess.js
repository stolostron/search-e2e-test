// Copyright Contributors to the Open Cluster Management project

const { sleep } = require('./sleep')
const { execSync } = require('child_process')
const fs = require('fs')

/**
 * Delete a kind resource from a specified namespace within the cluster environment.
 * @param {string} kind The kind of the resource object.
 * @param {string} name The name of the resource object.
 * @param {string} ns The namespace of the kind resource object.
 * @param {object} options Additional options for deleting the kind resource from the cluster environment.
 */
async function deleteResource(kind, name, ns, options = {}) {
  execSync(`oc delete ${kind} ${name} -n ${ns} --wait=true`)
}

/**
 * Return a list of all kubeconfigs available for the given test environment.
 * @returns {array} List of kubeconfig files that contain the cluster configurations for the test execution.
 */
function getKubeConfig() {
  const kubeconfigs = []
  const dir = './kube/config'

  try {
    fs.readdirSync(dir).forEach((file) => {
      if (file[0] !== '.') {
        kubeconfigs.push(`${dir}/${file}`)
      }
    })
  } catch (err) {
    console.log(`Unable to read kube config from environment. Reason: ${err}`)
  }

  return kubeconfigs
}

/**
 * Get the kind resource within a specified namespace using the `oc get <kind>` cli command.
 * @param {string} kind The kind of the resource object.
 * @param {string} ns The namespace of the kind resource object.
 * @param {object} options Additional options for getting the pod resources from the cluster environment.
 * @returns {array} A list of the kind resources within the specified namespace.
 */
function getResource(kind, ns, options = {}) {
  var stdout = execSync(`oc get ${kind} -n ${ns} --no-headers`).toString()
  const pods = stdout.split('\n').map((pod) => pod.split(/ +/))
  const filteredPods = pods.filter((item) => {
    return item[0] !== undefined
  })

  if (filteredPods[0] !== undefined) {
    return filteredPods
  }
}

/**
 * Create and return the route to access the Search API in the target cluster.
 * @returns {string} The route to the Search API.
 */
async function getSearchApiRoute() {
  const namespace = resolveAcmNamespace()
  let route
  try {
    route = execSync(`oc get route search-api-automation -n ${namespace} -o jsonpath='{.spec.host}'`, {
      stdio: [],
    }).toString()
  } catch (e) {
    execSync(
      `oc create route passthrough search-api-automation --service=search-search-api --insecure-policy=Redirect -n ${namespace}`
    )
    await sleep(5000)
    console.log('Created route search-api-automation.')
    route = execSync(`oc get route search-api-automation -n ${namespace} -o jsonpath='{.spec.host}'`)
  }
  return `https://${route}`
}

async function getSearchIndexerRoute() {
  const namespace = resolveAcmNamespace()
  let route
  try {
    route = execSync(`oc get route search-indexer-automation -n ${namespace} -o jsonpath='{.spec.host}'`, {
      stdio: [],
    }).toString()
  } catch (e) {
    execSync(
      `oc create route passthrough search-indexer-automation --service=search-indexer --insecure-policy=Redirect -n ${namespace}`
    )
    await sleep(5000)
    console.log('Created route search-indexer-automation.')
    route = execSync(`oc get route search-indexer-automation -n ${namespace} -o jsonpath='{.spec.host}'`)
  }
  createIndexerRouteNetworkPolicy(namespace)

  return `https://${route}`
}

function deleteIndexerRoute() {
  const namespace = resolveAcmNamespace()
  execSync(`oc delete route search-indexer-automation -n ${namespace}`)
  execSync(`oc delete networkpolicy search-indexer-automation-route-access -n ${namespace}`)
}

function createIndexerRouteNetworkPolicy() {
  const namespace = resolveAcmNamespace()
  try {
    execSync(`oc get networkpolicy search-indexer-automation-route-access -n ${namespace}`, {
      stdio: [],
    })
  } catch (e) {
    // console.log('Creating network policy search-indexer-automation-route-access.')
    execSync(`oc apply -f - <<'EOF'
apiVersion: networking.k8s.io/v1
kind: NetworkPolicy
metadata:
  name: search-indexer-automation-route-access
  namespace: ${namespace}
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
  }
}

/**
 * Get the current authorization token for the target cluster environment.
 * @returns {string} The cluster environment authorization token.
 */
function getKubeadminToken() {
  return execSync('oc whoami -t').toString().replace('\n', '')
}

/**
 * Gets the token and other information required to impersonate a user (service account).
 * @param string username - Service account name.
 * @param string namespace - Namespace of the service account.
 * @returns {name, namespace, fullName, token} - Object with information to impersonate user.
 */
async function getUserContext({ usr, ns }) {
  let t
  try {
    t = execSync(`oc create token ${usr} -n ${ns}`)
  } catch (e) {
    const ocVersion = execSync(`oc version`).toString()
    console.warn(`Failed to create token for service account. This test requires oc version 4.11.0 or later.
    The oc version in the current environment is:
    ${ocVersion}
    Original error: ${e}
    Falling back to using deprecated command 'oc serviceaccounts get-token ${usr} -n ${ns}`)

    t = execSync(`oc serviceaccounts get-token ${usr} -n ${ns}`)
  }
  return {
    fullName: `system:serviceaccount:${ns}:${usr}`,
    name: usr,
    namespace: ns,
    token: t,
  }
}

/**
 * Get the local cluster name for the target cluster environment.
 * @returns {string} The local cluster name.
 */
let localClusterName
function getLocalClusterName() {
  if (localClusterName) {
    return localClusterName
  }
  localClusterName = execSync("oc get managedcluster -l local-cluster -o jsonpath='{.items[0].metadata.name}'")
    .toString()
    .trim()
  if (!localClusterName) throw new Error('Unable to resolve the local cluster name')
  return localClusterName
}

/**
 * Return the route to access the Thanos querier API in the target cluster.
 * @returns {string} The route to the Thanos querier API.
 */
let thanosRoute
async function getThanosQuerierRoute() {
  if (thanosRoute) {
    return `https://${thanosRoute}`
  }
  thanosRoute = execSync(`oc get route thanos-querier -n openshift-monitoring -o jsonpath='{.spec.host}'`, {
    stdio: [],
  }).toString()
  return `https://${thanosRoute}`
}

/**
 * Resolve the ACM namespace from env or the MultiClusterHub resource.
 * Falls back to 'open-cluster-management' if MCH is not found.
 * @returns {string} The ACM namespace.
 */
function resolveAcmNamespace() {
  if (process.env.ACM_NAMESPACE) {
    return process.env.ACM_NAMESPACE
  }
  if (process.env.CYPRESS_ACM_NAMESPACE) {
    return process.env.CYPRESS_ACM_NAMESPACE
  }
  try {
    return (
      execSync("oc get mch -A -o jsonpath='{.items[0].metadata.namespace}'", {
        stdio: ['pipe', 'pipe', 'ignore'],
      })
        .toString()
        .trim() || 'open-cluster-management'
    )
  } catch (_) {
    return 'open-cluster-management'
  }
}

/**
 * Retrieve the OpenShift service CA certificate so callers can verify TLS
 * connections to services that use `service.beta.openshift.io/serving-cert-secret-name`.
 *
 * The service-ca controller injects the CA bundle into every namespace as
 * `configmap/openshift-service-ca.crt`, key `service-ca.crt`.
 *
 * Tries the ACM namespace first (the most reliable source since the Search API
 * runs there), then falls back to `default`. Returns `undefined` when neither
 * is readable so the caller can fall back gracefully.
 *
 * @returns {Buffer|undefined} PEM-encoded CA certificate, or undefined.
 */
function getServiceCA() {
  const acmNamespace = resolveAcmNamespace()
  for (const ns of [acmNamespace, 'default']) {
    try {
      const pem = execSync(
        `oc get configmap openshift-service-ca.crt -n ${ns} -o jsonpath='{.data.service-ca\\.crt}'`,
        { stdio: ['pipe', 'pipe', 'ignore'] }
      )
        .toString()
        .trim()
      if (pem) {
        // The value is already PEM — return as Buffer.
        return Buffer.from(pem)
      }
    } catch (_) {
      // Try next namespace.
    }
  }
  console.warn('[clusterAccess] Could not retrieve service CA; TLS verification may be incomplete.')
  return undefined
}

exports.deleteResource = deleteResource
exports.getServiceCA = getServiceCA
exports.getKubeConfig = getKubeConfig
exports.getUserContext = getUserContext
exports.getResource = getResource
exports.getSearchApiRoute = getSearchApiRoute
exports.getSearchIndexerRoute = getSearchIndexerRoute
exports.deleteIndexerRoute = deleteIndexerRoute
exports.getKubeadminToken = getKubeadminToken
exports.getLocalClusterName = getLocalClusterName
exports.getThanosQuerierRoute = getThanosQuerierRoute
exports.resolveAcmNamespace = resolveAcmNamespace
