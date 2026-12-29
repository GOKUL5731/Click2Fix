const test = require('node:test');
const assert = require('node:assert/strict');
const jwt = require('jsonwebtoken');
const { randomUUID } = require('node:crypto');
process.env.NODE_ENV = 'test';
process.env.JWT_SECRET = randomUUID();
process.env.UPLOAD_DIR = require('node:os').tmpdir() + '/click2fix-test-' + randomUUID();
const { verifySession } = require('../dist/middleware/auth');
const { canPublish } = require('../dist/sockets');
const { createApp } = require('../dist/app');
const { config } = require('../dist/config');
const { requestUploadOtp } = require('../dist/services/auth.service');
const user = {role:'user', sub:'u'};
const worker = {role:'worker', sub:'w'};
const row = {user_id:'u', worker_id:'w', tracking_enabled:true, booking_status:'confirmed'};

test('production never falls back to a development phone code', async () => {
  const original = {nodeEnv:config.nodeEnv, twilioEnabled:config.twilioEnabled};
  try {
    Object.assign(config,{nodeEnv:'production',twilioEnabled:false});
    await assert.rejects(requestUploadOtp('test'), {statusCode:503});
  } finally {
    Object.assign(config, original);
  }
});

test('sessions require actor identity, expiry and the correct purpose', () => {
  const sign = claims => jwt.sign(claims, process.env.JWT_SECRET, {expiresIn:60});
  assert.equal(verifySession(sign(user)).sub, 'u');
  assert.throws(() => verifySession(sign({purpose:'upload'})));
  assert.throws(() => verifySession(sign({...user,purpose:'upload'})));
  assert.throws(() => verifySession(jwt.sign(user, process.env.JWT_SECRET)));
});

test('booking messages respect membership and persisted state', () => {
  assert.ok(canPublish(user, 'booking.join', row, {}));
  assert.ok(!canPublish({...user,sub:'other'}, 'booking.join', row, {}));
  const point = {latitude:10,longitude:80};
  assert.ok(canPublish(worker,'location.updated',row,point));
  assert.ok(!canPublish(user,'location.updated',row,point));
  assert.ok(!canPublish(worker,'location.updated',{...row,tracking_enabled:false},point));
  assert.ok(!canPublish(worker,'booking.status_changed',row,{status:'completed'}));
});

test('HTTP liveness, input validation and access control', async t => {
  const server = createApp().listen(0,'127.0.0.1');
  await require('node:events').once(server,'listening');
  t.after(() => server.close());
  const base = 'http://127.0.0.1:' + server.address().port;
  assert.equal((await fetch(base+'/live')).status,200);
  assert.equal((await fetch(base+'/api/issues/my')).status,401);
  assert.equal((await fetch(base+'/api/auth/google-login', {
    method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({role:'user'})
  })).status,400);
  assert.equal((await fetch(base+'/api/issues',{method:'POST',headers:{'content-type':'application/json'},body:'{'})).status,400);
  assert.equal((await fetch(base+'/missing')).status,404);
});
