// answer-dump.js —— 打印 werift 生成的 offer/answer SDP（诊断用）
// 目的：检查 answer 的 a=setup / a=mid / a=sctp-port / m=application 是否符合浏览器（Chrome）要求。
// 用法：node tools/answer-dump.js
const { RTCPeerConnection } = require('werift');

function sctpSection(sdp) {
  const lines = sdp.split(/\r?\n/);
  const out = [];
  let inApp = false;
  for (const l of lines) {
    if (/^m=/.test(l)) inApp = /m=application/.test(l);
    if (inApp) out.push(l);
    else if (/^a=(group|ice-|fingerprint|setup)/.test(l)) out.push(l);
  }
  return out.join('\n');
}

(async () => {
  const a = new RTCPeerConnection({ iceServers: [] });
  a.createDataChannel('webtorrent');
  const offer = await a.createOffer();
  await a.setLocalDescription(offer);
  const offerSdp = a.localDescription.sdp;

  const b = new RTCPeerConnection({ iceServers: [] });
  b.ondatachannel = () => {};
  await b.setRemoteDescription({ type: 'offer', sdp: offerSdp });
  const ans = await b.createAnswer();
  await b.setLocalDescription(ans);
  const ansSdp = b.localDescription.sdp;

  console.log('===== OFFER 关键行 =====');
  console.log(sctpSection(offerSdp));
  console.log('\n===== ANSWER 关键行 =====');
  console.log(sctpSection(ansSdp));
  console.log('\n===== ANSWER m= 行 =====');
  console.log(ansSdp.split(/\r?\n/).filter((l) => /^m=/.test(l)).join('\n'));
  console.log('\n===== ANSWER 校验 =====');
  const checks = {
    'm=application 存在': /m=application/.test(ansSdp),
    'a=mid 存在': /^a=mid:/m.test(ansSdp),
    'a=sctp-port 存在': /^a=sctp-port:/m.test(ansSdp),
    'a=max-message-size 存在': /^a=max-message-size:/m.test(ansSdp),
    'a=setup 值为 active 或 passive（answer 里不能是 actpass）': /^a=setup:(active|passive)\s*$/m.test(ansSdp),
    'a=ice-ufrag 与 offer 不同': (ansSdp.match(/^a=ice-ufrag:(\S+)/m) || [])[1] !== (offerSdp.match(/^a=ice-ufrag:(\S+)/m) || [])[1],
    '候选数 > 0': (ansSdp.match(/^a=candidate:/gm) || []).length > 0,
  };
  for (const [k, v] of Object.entries(checks)) console.log(`  ${v ? '✓' : '✗'} ${k}`);
  try { a.close(); } catch (e) {}
  try { b.close(); } catch (e) {}
  process.exit(0);
})();
