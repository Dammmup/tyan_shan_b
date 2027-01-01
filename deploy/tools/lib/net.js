'use strict';
/** Which address of this computer do the tablets use? */
const dgram = require('node:dgram');
const net = require('node:net');
const os = require('node:os');

const VIRTUAL =
  /vethernet|virtualbox|vmware|hyper-v|wsl|docker|tailscale|zerotier|loopback|radmin|hamachi|vpn/i;

function interfaces() {
  const out = [];
  for (const [name, list] of Object.entries(os.networkInterfaces())) {
    for (const a of list ?? []) {
      if (a.family !== 'IPv4' || a.internal || a.address.startsWith('169.254.'))
        continue;
      out.push({
        name,
        address: a.address,
        mac: a.mac,
        virtual: VIRTUAL.test(name),
      });
    }
  }
  return out;
}

/** The address used for the route to the router. Nothing is sent. */
function routedAddress() {
  return new Promise((resolve) => {
    const s = dgram.createSocket('udp4');
    let finished = false;
    const done = (v) => {
      if (finished) return;
      finished = true;
      s.close();
      resolve(v);
    };
    s.on('error', () => done(null));
    s.connect(53, '192.0.2.1', (err) => done(err ? null : s.address().address));
  });
}

/** Best guess at the cafe network card: { name, address, mac } or null. */
async function lanAddress() {
  const list = interfaces();
  const routed = await routedAddress();
  return (
    list.find((i) => i.address === routed && !i.virtual) ||
    list.find(
      (i) =>
        !i.virtual &&
        /^(192\.168|10|172\.(1[6-9]|2\d|3[01]))\./.test(i.address),
    ) ||
    list.find((i) => i.address === routed) ||
    null
  );
}

/** Can this port be used on every address of the computer? */
function portFree(port, host = '0.0.0.0') {
  return new Promise((resolve) => {
    const s = net.createServer();
    s.once('error', () => resolve(false));
    s.listen({ port, host, exclusive: true }, () =>
      s.close(() => resolve(true)),
    );
  });
}

async function firstFree(ports, host) {
  for (const p of ports) if (await portFree(p, host)) return p;
  throw new Error(`Заняты все порты: ${ports.join(', ')}`);
}

const siteUrl = (address, port) =>
  `http://${address}${port === 80 ? '' : `:${port}`}`;

module.exports = { firstFree, interfaces, lanAddress, portFree, siteUrl };
