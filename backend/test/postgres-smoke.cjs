// Launched by postgres_smoke.py with an isolated database and synthetic users.
const assert = require('node:assert/strict');
const {once} = require('node:events');
const {pool,redis} = require('../dist/database/client');
const {createApp} = require('../dist/app');
const {readFileSync} = require('node:fs');

async function run() {
  assert.equal(process.env.NODE_ENV, 'test');
  assert.equal(new URL(process.env.DATABASE_URL).hostname, '127.0.0.1');
  assert.equal((await pool.query('SELECT current_user AS name')).rows[0].name, 'click2fix_fixture');
  const schema = readFileSync('../database/schema.sql','utf8');
  await pool.query(schema);
  const server = createApp().listen(0,'127.0.0.1');
  await once(server,'listening');
  const root = 'http://127.0.0.1:' + server.address().port;
  const post = (route, body) => fetch(root+'/api/auth/'+route,{
    method:'POST', headers:{'content-type':'application/json'},body:JSON.stringify(body)
  });
  try {
    assert.equal((await fetch(root+'/health')).status,200);
    for (const role of ['user','worker']) {
      const account = {role, email:role+'@example.test',phone:role==='worker'?'9000000001':'9000000002',password:'Test-fixture-2026'};
      const registration = await post('register',account);
      assert.equal(registration.status,201);
      assert.equal((await registration.json()).verificationRequired,true);
      const login = await post('login',account);
      assert.equal(login.status,200);
      const {token} = await login.json();
      const me = await fetch(root+'/api/auth/me',{headers:{authorization:'Bearer '+token}});
      assert.equal(me.status,200);
      const {user} = await me.json();
      assert.equal(user.role,role);
      assert.equal(user.email,account.email);
      assert.ok(!('password_hash' in user));
      if (role === 'worker') {
        const duplicate = await post('register',account);
        assert.equal(duplicate.status,409);
      }
    }
    const auth = require('../dist/services/auth.service');
    const account = {role:'user', phone:'9000000002', email:'user@example.test'};
    await auth.forgotPassword(account);
    const reset = {...account, password:'Updated-fixture-2026', otp:'123456'};
    await assert.rejects(auth.forgotPassword({...reset,otp:'000000'}), {statusCode:401});
    await auth.forgotPassword(reset);
    await assert.rejects(auth.forgotPassword(reset), {statusCode:401});
    await assert.rejects(auth.login({...account,password:'Test-fixture-2026'}), {statusCode:401});
    assert.ok((await auth.login(reset)).token);
    console.log('PostgreSQL registration, login, profiles, password reset and replay rejection passed');
  } finally {
    server.close();
  }
}
run().catch(err=>{console.error(err);process.exitCode=1}).finally(async()=>{redis.disconnect();await pool.end()});
