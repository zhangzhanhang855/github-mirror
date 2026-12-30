const express = require('express');
const { createProxyMiddleware } = require('http-proxy-middleware');
const path = require('path');
const zlib = require('zlib');

const app = express();
const PORT = process.env.PORT || 3000;

// 目标 GitHub 站点配置（自动拆分为域名和默认路径，避免拼接成 /用户名/用户名/repo）
const TARGET_URL = process.env.TARGET_URL || 'https://github.com/zhangzhanhang855';
const parsedTarget = new URL(TARGET_URL);
const TARGET_ORIGIN = parsedTarget.origin;
const TARGET_HOST = parsedTarget.host;
const DEFAULT_PATH = process.env.DEFAULT_PATH || parsedTarget.pathname || '/';
const HTTP_SCHEME = 'http' + '://';
const HTTPS_SCHEME = 'https' + '://';

// Render 等云平台位于反向代理之后，开启 trust proxy 以正确识别协议与真实域名
app.set('trust proxy', true);

function getProxyOrigin(req) {
  const proto = String(req.headers['x-forwarded-proto'] || req.protocol || 'http').split(',')[0].trim();
  const host = req.headers['x-forwarded-host'] || req.headers.host;
  return `${proto}://${host}`;
}

function getProxyHost(req) {
  return req.headers['x-forwarded-host'] || req.headers.host;
}

function rewriteTargetOrigin(text, proxyOrigin, proxyHost) {
  const escapedHost = TARGET_HOST.replace(/\./g, '\\.');
  const escapedProxyOrigin = proxyOrigin.replace(/\//g, '\\/');
  return text
    .replace(new RegExp(`https?:\\/\\/${escapedHost}`, 'gi'), proxyOrigin)
    .replace(new RegExp(`https?:\\\\\\/\\\\\\/${escapedHost}`, 'gi'), escapedProxyOrigin)
    .replace(new RegExp(`\\/\\/${escapedHost}\\/`, 'gi'), `//${proxyHost}/`);
}

// 保留原来的悬浮导航条视图在 /__viewer（不抢占 / 根路径）
app.use('/__viewer', express.static(path.join(__dirname, 'public')));

// 兼容旧的 /proxy/* 链接，自动 302 重定向到去掉 /proxy 的干净路径
app.use('/proxy', (req, res) => {
  const cleanPath = req.originalUrl.replace(/^\/proxy/, '');
  const redirectTo = cleanPath && cleanPath !== '/' ? cleanPath : DEFAULT_PATH;
  res.redirect(302, redirectTo);
});

// 访问根路径 / 时跳转到默认主页（地址栏无 /proxy）
app.get('/', (req, res) => {
  res.redirect(302, DEFAULT_PATH);
});

// 全局反向代理：接管所有路径（如 /zhangzhanhang855/repo、/assets/* 等），彻底杜绝 Cannot GET
const githubProxy = createProxyMiddleware({
  target: TARGET_ORIGIN,
  changeOrigin: true,
  secure: true,
  ws: true,
  followRedirects: false, // 由 onProxyRes 改写 Location，防止跳回 github.com
  selfHandleResponse: true,
  cookieDomainRewrite: '',
  onProxyReq(proxyReq, req) {
    proxyReq.setHeader(
      'User-Agent',
      req.headers['user-agent'] ||
        'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36'
    );

    if (req.headers.origin) {
      proxyReq.setHeader('Origin', TARGET_ORIGIN);
    }
    if (req.headers.referer) {
      const proxyOrigin = getProxyOrigin(req);
      proxyReq.setHeader('Referer', req.headers.referer.split(proxyOrigin).join(TARGET_ORIGIN));
    }
  },
  onProxyRes(proxyRes, req, res) {
    const proxyOrigin = getProxyOrigin(req);
    const proxyHost = getProxyHost(req);
    const isHttps = proxyOrigin.startsWith(HTTPS_SCHEME);
    const headers = { ...proxyRes.headers };

    // 移除阻止 iframe 嵌入和跨域的安全响应头
    delete headers['x-frame-options'];
    delete headers['content-security-policy'];
    delete headers['content-security-policy-report-only'];
    delete headers['strict-transport-security'];

    // 改写重定向 Location，确保跳转仍停留在当前镜像域名内
    if (headers.location) {
      headers.location = rewriteTargetOrigin(headers.location, proxyOrigin, proxyHost);
    }

    // 改写 Set-Cookie（去掉 Domain；本地 http 调试时去掉 Secure）
    if (Array.isArray(headers['set-cookie'])) {
      headers['set-cookie'] = headers['set-cookie'].map((cookie) => {
        let updated = cookie.replace(/;\s*domain=[^;]+/gi, '');
        if (!isHttps) {
          updated = updated.replace(/;\s*secure/gi, '');
        }
        return updated;
      });
    }

    const contentType = String(headers['content-type'] || '').toLowerCase();
    const isHtml = contentType.includes('text/html');
    const isRedirect = [301, 302, 303, 307, 308].includes(proxyRes.statusCode);

    // 非 HTML 内容（JS、CSS、图片、ZIP、Git 协议流等）直接透传，避免破坏二进制数据
    if (!isHtml || isRedirect || req.method === 'HEAD') {
      res.writeHead(proxyRes.statusCode || 200, headers);
      proxyRes.pipe(res);
      return;
    }

    // HTML 内容：按压缩格式解压 -> 替换页面内硬编码的 github.com 链接 -> 输出
    const encoding = String(headers['content-encoding'] || '').toLowerCase();
    const chunks = [];

    proxyRes.on('data', (chunk) => chunks.push(chunk));
    proxyRes.on('end', () => {
      const rawBuffer = Buffer.concat(chunks);

      const finish = (err, decodedBuffer) => {
        if (err) {
          res.writeHead(proxyRes.statusCode || 200, headers);
          res.end(rawBuffer);
          return;
        }

        const html = rewriteTargetOrigin(decodedBuffer.toString('utf8'), proxyOrigin, proxyHost);
        const output = Buffer.from(html, 'utf8');
        delete headers['content-encoding'];
        delete headers['transfer-encoding'];
        headers['content-length'] = Buffer.byteLength(output);

        res.writeHead(proxyRes.statusCode || 200, headers);
        res.end(output);
      };

      if (encoding === 'gzip') {
        zlib.gunzip(rawBuffer, finish);
      } else if (encoding === 'br') {
        zlib.brotliDecompress(rawBuffer, finish);
      } else if (encoding === 'deflate') {
        zlib.inflate(rawBuffer, finish);
      } else {
        finish(null, rawBuffer);
      }
    });

    proxyRes.on('error', (err) => {
      if (!res.headersSent) {
        res.writeHead(502, { 'Content-Type': 'text/plain; charset=utf-8' });
      }
      res.end(`代理响应读取失败: ${err.message}`);
    });
  },
  onError(err, req, res) {
    if (!res.headersSent) {
      res.writeHead(502, { 'Content-Type': 'text/plain; charset=utf-8' });
    }
    res.end(`反向代理请求失败: ${err.message}`);
  },
});

app.use('/', githubProxy);

app.listen(PORT, () => {
  console.log(`GitHub 反向代理已启动: ${HTTP_SCHEME}localhost:${PORT}`);
  console.log(`默认跳转路径: ${DEFAULT_PATH}`);
});
