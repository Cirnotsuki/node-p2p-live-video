// upnp-wan.mjs —— 通过 UPnP IGD 让路由器自己上报 WAN 口 IP
// 用途：判断是否被运营商 CGNAT。把结果和 STUN srflx 对比：
//   相同 → 路由器直接持有公网 IP（没有 CGNAT）
//   不同 → 路由器 WAN 口拿到的是运营商内网地址 ⇒ 家宽在 CGNAT 后面，入站打洞基本不可能
// 用法：node tools/upnp-wan.mjs
import dgram from 'node:dgram';
import http from 'node:http';

const SSDP_ADDR = '239.255.255.250';
const SSDP_PORT = 1900;
const ST = 'urn:schemas-upnp-org:device:InternetGatewayDevice:1';

const msg = Buffer.from(
	[
		'M-SEARCH * HTTP/1.1',
		`HOST: ${SSDP_ADDR}:${SSDP_PORT}`,
		'MAN: "ssdp:discover"',
		'MX: 2',
		`ST: ${ST}`,
		'',
		'',
	].join('\r\n'),
);

function discover(timeoutMs = 3000) {
	return new Promise((resolve) => {
		const sock = dgram.createSocket('udp4');
		const found = new Map();
		sock.on('message', (buf, rinfo) => {
			const text = buf.toString('utf8');
			const loc = /LOCATION:\s*(\S+)/i.exec(text);
			if (loc) found.set(loc[1], rinfo.address);
		});
		sock.bind(() => {
			sock.send(msg, SSDP_PORT, SSDP_ADDR);
			sock.send(msg, SSDP_PORT, SSDP_ADDR);
		});
		setTimeout(() => {
			try {
				sock.close();
			} catch (e) {
				/* ignore */
			}
			resolve([...found.keys()]);
		}, timeoutMs);
	});
}

function get(url) {
	return new Promise((resolve, reject) => {
		http
			.get(url, (res) => {
				let data = '';
				res.setEncoding('utf8');
				res.on('data', (c) => (data += c));
				res.on('end', () => resolve(data));
			})
			.on('error', reject);
	});
}

function post(controlUrl, serviceType, action, body) {
	return new Promise((resolve, reject) => {
		const envelope =
			`<?xml version="1.0"?><s:Envelope xmlns:s="http://schemas.xmlsoap.org/soap/envelope/" s:encodingStyle="http://schemas.xmlsoap.org/soap/encoding/">` +
			`<s:Body><u:${action} xmlns:u="${serviceType}"><NewRemoteHost></NewRemoteHost>${body}</u:${action}></s:Body></s:Envelope>`;
		const u = new URL(controlUrl);
		const req = http.request(
			{ hostname: u.hostname, port: u.port || 80, path: u.pathname + u.search, method: 'POST', headers: { 'content-type': 'text/xml; charset="utf-8"', soapaction: `"${serviceType}#${action}"`, 'content-length': Buffer.byteLength(envelope) } },
			(res) => {
				let data = '';
				res.setEncoding('utf8');
				res.on('data', (c) => (data += c));
				res.on('end', () => resolve(data));
			},
		);
		req.on('error', reject);
		req.end(envelope);
	});
}

(async () => {
	const locs = await discover();
	if (!locs.length) {
		console.log('没有发现 UPnP 网关（路由器可能关闭了 UPnP），无法用这个方法判断 CGNAT');
		process.exit(1);
	}
	for (const loc of locs) {
		console.log(`网关描述文件：${loc}`);
		let xml;
		try {
			xml = await get(loc);
		} catch (e) {
			console.log(`  取描述失败：${e.message}`);
			continue;
		}
		const base = new URL(loc);
		// 找 WANIPConnection / WANPPPConnection 的控制地址
		const services = [...xml.matchAll(/<service>([\s\S]*?)<\/service>/g)].map((m) => m[1]);
		for (const s of services) {
			const type = /<serviceType>([^<]+)<\/serviceType>/.exec(s)?.[1] || '';
			if (!/WAN(IP|PPP)Connection/.test(type)) continue;
			const ctrl = /<controlURL>([^<]+)<\/controlURL>/.exec(s)?.[1] || '';
			const controlUrl = new URL(ctrl, base).href;
			try {
				const res = await post(controlUrl, type, 'GetExternalIPAddress', '');
				const ip = /<NewExternalIPAddress>([^<]*)</.exec(res)?.[1];
				console.log(`  路由器上报 WAN IP = ${ip || '（空）'}  [${type.split(':').pop()}]`);
			} catch (e) {
				console.log(`  SOAP 失败：${e.message}`);
			}
		}
	}
	process.exit(0);
})();
