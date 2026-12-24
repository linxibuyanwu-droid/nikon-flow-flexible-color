'use strict';
const os = require('node:os');

const VIRTUAL_NAME_RE = /(vEthernet|WSL|Hyper-V|VMware|VirtualBox|vbox|Docker|Tailscale|WireGuard|ZeroTier|Loopback|Npcap|Bluetooth|Radmin|Clash|Mihomo|TUN\b|TAP\b|VPN|Virtual|本地连接\*|Local Area Connection\*)/i;
const PHYSICAL_LAN_NAME_RE = /(WLAN|Wi-?Fi|Wireless|无线|以太网|Ethernet)/i;

function isVirtualAddress(address) {
 if (typeof address !== 'string') return true;
 if (address.startsWith('169.254.')) return true; // 链路本地地址
 if (address.startsWith('198.18.') || address.startsWith('198.19.')) return true; // 常见代理 TUN 网段
 if (address.startsWith('192.168.56.')) return true; // VirtualBox Host-Only 默认网段
 if (address.startsWith('192.168.137.')) return true; // Windows 移动热点 / ICS 虚拟共享网段
 const parts = address.split('.').map(Number);
 if (parts.length !== 4 || parts.some(n => !Number.isInteger(n) || n < 0 || n > 255)) return true;
 // CGNAT 100.64.0.0/10（常见 Tailscale / 运营商内网）降权处理
 if (parts[0] === 100 && parts[1] >= 64 && parts[1] <= 127) return true;
 return false;
}

function isPrivateLan(address) {
 const parts = String(address || '').split('.').map(Number);
 if (parts.length !== 4) return false;
 if (parts[0] === 192 && parts[1] === 168) return true;
 if (parts[0] === 10) return true;
 if (parts[0] === 172 && parts[1] >= 16 && parts[1] <= 31) return true;
 return false;
}

function isVirtualInterface(name, address) {
 return VIRTUAL_NAME_RE.test(String(name || '')) || isVirtualAddress(address);
}

function scoreInterface(name, address) {
 let score = 0;
 const virtual = isVirtualInterface(name, address);
 if (!virtual) score += 100;
 if (PHYSICAL_LAN_NAME_RE.test(String(name || ''))) score += 30;
 if (address.startsWith('192.168.')) score += 20;
 else if (isPrivateLan(address)) score += 10;
 if (isVirtualAddress(address)) score -= 60;
 return score;
}

function rankLanInterfaces(interfaces = os.networkInterfaces()) {
 const rows = [];
 const seen = new Set();
 for (const [name, list] of Object.entries(interfaces || {})) {
  for (const item of list || []) {
   const isV4 = item && (item.family === 'IPv4' || item.family === 4);
   if (!isV4 || item.internal || !item.address || seen.has(item.address)) continue;
   seen.add(item.address);
   const virtual = isVirtualInterface(name, item.address);
   rows.push({
    name,
    address: item.address,
    virtual,
    score: scoreInterface(name, item.address),
    label: `${item.address} (${name}${virtual ? ' · 虚拟/降权' : ''})`
   });
  }
 }
 rows.sort((a, b) => b.score - a.score || a.address.localeCompare(b.address));
 return rows.map(({ score: _, ...row }) => row);
}

module.exports = { rankLanInterfaces, isVirtualInterface };
