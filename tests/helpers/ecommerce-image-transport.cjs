// Test child only. Do not contact an external server or depend on a live CDN.
const { Readable } = require('node:stream');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const dns = require('node:dns'), lookup = dns.lookup;
dns.lookup = function (host, options, cb) {
  if (!host.endsWith('.test')) return lookup.apply(this, arguments);
  const address = host === 'private.test' ? '192.168.1.2' : '93.184.216.34';
  process.nextTick(cb, null, [{ address, family: 4 }]);
};
const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64');
require('node:https').get = (url, options, receive) => {
  const req = new EventEmitter();
  if (!['cdn.test','private.test'].includes(url.hostname)) throw Error('unexpected host');
  options.lookup(url.hostname, {}, (err, ip) => {
    if (err || ip !== '93.184.216.34') return req.emit('error', err || Error('unsafe'));
    const file = url.pathname.slice(1);
    fs.appendFileSync(process.env.TEST_IMAGE_LOG, file + '\n');
    const headers = {};
    let data = [png], statusCode = 200;
    if (file === 'denied') statusCode = 403;
    if (file === 'oversize') headers['content-length'] = 819201;
    if (file === 'stream') data = [Buffer.alloc(819200), Buffer.alloc(1)];
    if (file === 'html') data = [Buffer.from('<html>')];
    if (file === 'redirect') { statusCode = 302; headers.location = 'https://private.test/hidden'; }
    if (file === 'next') { statusCode = 301; headers.location = '/ok'; }
    const send = () => receive(Object.assign(Readable.from(data), { statusCode, headers }));
    if (file === 'poll') setTimeout(send, 4350);
    else if (file === 'slow') setTimeout(send, 250);
    else send();
  });
  return req;
};
