/**
 * 测试辅助：用 node:http 起临时端口的可编程 mock 服务。
 *
 * startMockServer(handler) → { port, url, requests, close() }
 *   - handler(req, res, helpers) 可按请求路径 / 次数返回剧本；
 *   - helpers = { readBody, sendJson, delay }；
 *   - 每个 req 会 push 进 requests（{ method, url, headers, body }）供断言。
 * 另提供 getClosedPort()（拒连场景）与 delay()。
 */
import http from 'node:http'
import net from 'node:net'

export const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

/** 读取请求体为 utf8 字符串。 */
export function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = []
    req.on('data', (c) => chunks.push(c))
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')))
    req.on('error', reject)
  })
}

/** 以 JSON 回应。 */
export function sendJson(res, status, obj) {
  const body = JSON.stringify(obj)
  res.writeHead(status, { 'content-type': 'application/json' })
  res.end(body)
}

/**
 * 起一个监听 127.0.0.1 随机端口的 mock 服务。
 * handler(req, res, helpers)；所有请求自动记录到 requests。
 */
export function startMockServer(handler) {
  const requests = []
  const helpers = { readBody, sendJson, delay }
  const server = http.createServer(async (req, res) => {
    const body = await readBody(req)
    requests.push({ method: req.method, url: req.url, headers: req.headers, body })
    await handler(req, res, helpers)
  })
  return new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const port = server.address().port
      resolve({
        port,
        url: `http://127.0.0.1:${port}`,
        requests,
        close: () => new Promise((res) => {
          // 立即清掉残留 keep-alive / 半开连接（abort 超时场景），让 close 不空等。
          if (typeof server.closeAllConnections === 'function') server.closeAllConnections()
          server.close(() => res())
        }),
      })
    })
  })
}

/** 拿一个当前无人监听的端口（用于 ECONNREFUSED 拒连场景）。 */
export async function getClosedPort() {
  const server = net.createServer()
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const port = server.address().port
  await new Promise((resolve) => server.close(resolve))
  return port
}
