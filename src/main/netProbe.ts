/**
 * 网络回来了没有（`netOffline.ts` 的等网络用）—— 单独一个文件：它要 `node:https`，而 `netOffline.ts` 渲染端也 import（`isUnsentReport`）。
 */
import https from 'node:https';

/**
 * kiro-cli 那边要连的端点（登录用的 OIDC、模型服务）：任何一个**给了 HTTP 响应**（403 也算）就是通了 ——
 * 断网时连 DNS 都解析不了，根本拿不到响应。
 */
export const KIRO_NET_PROBE_URLS = [
  'https://oidc.us-east-1.amazonaws.com/',
  'https://q.us-east-1.amazonaws.com/',
  'https://oidc.ap-northeast-1.amazonaws.com/',
];

export function probeHttpsReachable(urls: string[] = KIRO_NET_PROBE_URLS, timeoutMs = 8_000): Promise<boolean> {
  return new Promise((resolve) => {
    let left = urls.length;
    let done = false;
    const finish = (ok: boolean) => {
      if (done) return;
      if (ok) { done = true; resolve(true); return; }
      left -= 1;
      if (left <= 0) { done = true; resolve(false); }
    };
    if (!urls.length) { resolve(false); return; }
    for (const url of urls) {
      try {
        const req = https.request(url, { method: 'HEAD', timeout: timeoutMs }, (res) => { res.resume(); finish(true); });
        req.on('timeout', () => { req.destroy(new Error('timeout')); });
        req.on('error', () => finish(false));
        req.end();
      } catch { finish(false); }
    }
  });
}
