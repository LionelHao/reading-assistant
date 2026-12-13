import { isIP } from 'node:net';
import ipaddr from 'ipaddr.js';

/** 检查 IP 是否属于公网单播范围，同时识别 IPv4 映射的 IPv6 地址。 */
export function isPublicIp(ip) {
  return ipaddr.process(ip).range() === 'unicast';
}

/** 解析公开 HTTP(S) 链接，并移除与网页抓取无关的片段标识。 */
export function publicWebUrl(value) {
  if (typeof value !== 'string' || value.length > 4096) throw new Error('请输入有效的网页链接。');
  let url;
  try {
    url = new URL(value.trim());
  } catch {
    throw new Error('请输入以 https:// 或 http:// 开头的网页链接。');
  }
  const hostname = url.hostname.replace(/^\[|\]$/g, '').replace(/\.$/, '');
  if (
    !['http:', 'https:'].includes(url.protocol) ||
    url.username ||
    url.password ||
    (!isIP(hostname) && (!hostname.includes('.') || /\.(?:localhost|local|internal)$/.test(hostname))) ||
    (isIP(hostname) && !isPublicIp(hostname))
  ) {
    throw new Error('只能读取公开的 HTTP 或 HTTPS 网页。');
  }
  url.hash = '';
  return url;
}
