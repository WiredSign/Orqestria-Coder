/**
 * A stand-in for valkey-server: it reads the port, password and data folder from the config file
 * it is given, answers AUTH, PING, SET and GET over RESP, keeps what was SET in its data folder,
 * and says it is ready the way Valkey does.
 */
export const FAKE = `#!${process.execPath}
const fs = process.getBuiltinModule('node:fs');
const net = process.getBuiltinModule('node:net');
const path = process.getBuiltinModule('node:path');
const conf = Object.fromEntries(fs.readFileSync(process.argv[2], 'utf8').split('\\n').filter(Boolean).map((l) => { const i = l.indexOf(' '); return [l.slice(0, i), l.slice(i + 1)]; }));
const file = path.join(conf.dir, 'data.json');
let data = {}; try { data = JSON.parse(fs.readFileSync(file, 'utf8')); } catch {}
const reply = (args, s) => {
  const [cmd, ...rest] = args; const c = cmd.toUpperCase();
  if (c === 'AUTH') { s.authed = rest[0] === conf.requirepass; return s.authed ? '+OK' : '-WRONGPASS invalid password'; }
  if (!s.authed) return '-NOAUTH Authentication required.';
  if (c === 'PING') return '+PONG';
  if (c === 'SET') { data[rest[0]] = rest[1]; fs.writeFileSync(file, JSON.stringify(data)); return '+OK'; }
  if (c === 'GET') { const v = data[rest[0]]; return v === undefined ? '$-1' : '$' + v.length + '\\r\\n' + v; }
  return '-ERR unknown';
};
const server = net.createServer((sock) => {
  let buf = ''; const state = {};
  sock.on('data', (chunk) => {
    buf += chunk;
    for (;;) {
      const m = /^\\*(\\d+)\\r\\n/.exec(buf); if (!m) return;
      let at = m[0].length; const args = [];
      for (let i = 0; i < Number(m[1]); i++) {
        const b = /^\\$(\\d+)\\r\\n/.exec(buf.slice(at)); if (!b) return;
        at += b[0].length; const n = Number(b[1]); if (buf.length < at + n + 2) return;
        args.push(buf.slice(at, at + n)); at += n + 2;
      }
      buf = buf.slice(at);
      sock.write(reply(args, state) + '\\r\\n');
    }
  });
});
server.listen(Number(conf.port), conf.bind, () => console.log('* Ready to accept connections tcp'));
process.on('SIGTERM', () => { console.log('shutting down'); process.exit(0); });
`;
