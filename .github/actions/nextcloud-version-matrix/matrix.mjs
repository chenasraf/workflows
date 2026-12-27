// Builds the Nextcloud server / PHP test matrices for an app from its appinfo/info.xml.
//
// Produces the same outputs as icewind1991/nextcloud-version-matrix (MIT, (c) 2020 Mykhailo
// Kaskun), whose logic this follows. It exists because that action reads GitHub anonymously with
// no retry: when many jobs start together, a rate-limited response crashes it, and a rate-limited
// branch check is silently taken to mean "no stable branch", which picks master's PHP range.
// Here every GitHub read is authenticated and retried, and only a 404 counts as "does not exist".

import { execFileSync } from 'node:child_process'
import { appendFileSync, readFileSync } from 'node:fs'

const API = 'https://api.github.com'
const TOKEN = process.env.GITHUB_TOKEN || ''
const ATTEMPTS = 5

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

/** GET a GitHub API path. Returns null on 404; retries rate limits, 5xx and network errors. */
async function gh(path, accept = 'application/vnd.github+json') {
  const headers = { Accept: accept, 'User-Agent': 'nextcloud-version-matrix', 'X-GitHub-Api-Version': '2022-11-28' }
  if (TOKEN) headers.Authorization = `Bearer ${TOKEN}`

  for (let attempt = 1; ; attempt++) {
    let res
    let reason
    try {
      res = await fetch(`${API}${path}`, { headers })
      if (res.status === 404) return null
      if (res.ok) return res
      const rateLimited = res.status === 429 || (res.status === 403 && res.headers.get('x-ratelimit-remaining') === '0')
      if (!rateLimited && res.status < 500) {
        throw new Error(`GET ${path}: HTTP ${res.status} ${await res.text()}`)
      }
      reason = `HTTP ${res.status}`
    } catch (error) {
      if (error.message.startsWith(`GET ${path}:`)) throw error
      reason = error.message
    }
    if (attempt >= ATTEMPTS) throw new Error(`GET ${path}: gave up after ${ATTEMPTS} attempts (${reason})`)

    const retryAfter = Number(res?.headers.get('retry-after'))
    const reset = Number(res?.headers.get('x-ratelimit-reset'))
    let wait = 2 ** attempt * 1000
    if (retryAfter > 0) wait = retryAfter * 1000
    else if (reset > 0) wait = Math.max(wait, reset * 1000 - Date.now() + 1000)
    wait = Math.min(wait, 120_000)
    console.log(`::warning::GET ${path} failed (${reason}), retry ${attempt}/${ATTEMPTS - 1} in ${Math.round(wait / 1000)}s`)
    await sleep(wait)
  }
}

async function branchFor(version) {
  return (await gh(`/repos/nextcloud/server/branches/stable${version}`)) ? `stable${version}` : 'master'
}

/** "80300" -> 8.3 */
function parseVersionId(raw) {
  const [, major, minor] = raw.match(/^(\d\d)(\d)/)
  return parseInt(major, 10) / 10 + parseInt(minor, 10) / 10
}

async function supportedPhp(branch) {
  const res = await gh(`/repos/nextcloud/server/contents/lib/versioncheck.php?ref=${branch}`, 'application/vnd.github.raw')
  if (!res) throw new Error(`lib/versioncheck.php not found on nextcloud/server ${branch}`)
  const code = await res.text()
  const min = code.match(/PHP_VERSION_ID < (\d+)/)
  const max = code.match(/PHP_VERSION_ID >= (\d+)/)
  if (!min || !max) throw new Error(`Could not read the PHP range from nextcloud/server ${branch} lib/versioncheck.php`)
  return { min: parseVersionId(min[1]), max: parseFloat((parseVersionId(max[1]) - 0.1).toFixed(1)) }
}

async function isPhpReleased(version) {
  return (await gh(`/repos/php/php-src/git/ref/tags/php-${version.toFixed(1)}.0`)) !== null
}

function distroHasPhp(version) {
  try {
    return execFileSync('apt-cache', ['policy', `php${version}`], { encoding: 'utf8' }).includes('Candidate')
  } catch {
    return false
  }
}

function cartesianProduct(input) {
  return Object.entries(input).reduce(
    (rows, [key, values]) => rows.flatMap((row) => values.map((value) => ({ ...row, [key]: value }))),
    [{}],
  )
}

const canonical = (value) =>
  JSON.stringify(value, (_, v) => (v && typeof v === 'object' && !Array.isArray(v) ? Object.fromEntries(Object.entries(v).sort()) : v))

const unique = (items) => items.filter((item, index) => items.findIndex((other) => canonical(other) === canonical(item)) === index)

function readAppVersions(filename) {
  const xml = readFileSync(filename, 'utf8')
  const tag = xml.match(/<dependencies\b[\s\S]*?(<nextcloud\b[^>]*>)/)?.[1]
  const attr = (name) => tag?.match(new RegExp(`${name}\\s*=\\s*["'](\\d+)`))?.[1]
  const min = attr('min-version')
  const max = attr('max-version')
  if (!min || !max) throw new Error(`No <nextcloud min-version max-version> dependency found in ${filename}`)
  return { min: parseInt(min, 10), max: parseInt(max, 10) }
}

function setOutput(name, value) {
  const text = typeof value === 'string' ? value : JSON.stringify(value)
  if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, `${name}=${text}\n`)
  else console.log(`${name}=${text}`)
}

const filename = process.env.INPUT_FILENAME || 'appinfo/info.xml'
const matrixInput = JSON.parse(process.env.INPUT_MATRIX || '{}')

const app = readAppVersions(filename)
console.log(`App supports from ${app.min} till ${app.max}`)
const versions = Array.from({ length: app.max - app.min + 1 }, (_, i) => app.min + i)

const versionData = await Promise.all(
  versions.map(async (version) => {
    const branch = await branchFor(version)
    const php = await supportedPhp(branch)
    return { phpMin: php.min, phpMax: php.max, branch }
  }),
)

const serverMatrix = cartesianProduct({ 'server-versions': versionData.map((d) => d.branch), ...matrixInput }).map((row) => ({
  ...row,
  'php-versions': versionData.find((d) => d.branch === row['server-versions']).phpMax.toFixed(1),
}))

const branches = unique(versionData.map((d) => d.branch))
const phpMin = Math.min(...versionData.map((d) => d.phpMin))
const phpMax = Math.max(...versionData.map((d) => d.phpMax))

const php = []
for (let version = phpMin; version <= phpMax; version += 0.1) {
  version = parseFloat(version.toFixed(1))
  if (await isPhpReleased(version)) {
    php.push(version.toFixed(1))
  } else {
    // No further minors in this major: jump to the next one.
    version = Math.ceil(version) - 0.1
  }
}

let availablePhp = phpMax.toFixed(1)
for (const version of php) {
  if (distroHasPhp(version)) availablePhp = version
}

const phpMatrix = cartesianProduct({ 'php-versions': php, ...matrixInput }).map((row) => ({
  ...row,
  'server-versions': versionData.findLast((d) => d.phpMin <= row['php-versions'] && d.phpMax >= row['php-versions']).branch,
}))

const fullMatrix = cartesianProduct({ 'server-versions': versionData.map((d) => d.branch), 'php-versions': php, ...matrixInput }).filter(
  (row) => {
    const data = versionData.find((d) => d.branch === row['server-versions'])
    return data.phpMin <= row['php-versions'] && data.phpMax >= row['php-versions']
  },
)

console.log(`App supports from php ${phpMin.toFixed(1)} till php ${phpMax.toFixed(1)}`)

// Highest first: the order icewind1991/nextcloud-version-matrix has always emitted.
setOutput('versions', [...versions].reverse())
setOutput('branches', branches)
setOutput('ocp-branches', branches.map((b) => `dev-${b}`))
setOutput('php-versions', php)
setOutput('php-min-list', [php[0]])
setOutput('php-max-list', [php[php.length - 1]])
setOutput('php-available-list', [availablePhp])
setOutput('branches-min-list', [branches[0]])
setOutput('branches-max-list', [branches[branches.length - 1]])
setOutput('php-min', php[0])
setOutput('php-max', php[php.length - 1])
setOutput('php-available', availablePhp)
setOutput('branches-min', branches[0])
setOutput('branches-max', branches[branches.length - 1])
setOutput('matrix', { include: serverMatrix })
setOutput('sparse-matrix', { include: unique(phpMatrix.concat(serverMatrix)) })
setOutput('full-matrix', { include: fullMatrix })
setOutput('ocp-matrix', {
  include: serverMatrix.map(({ 'server-versions': branch, ...row }) => ({ ...row, 'ocp-version': `dev-${branch}` })),
})
