import bcrypt from 'bcryptjs';
import { randomInt } from 'node:crypto';
import jwt, { type Secret, type SignOptions } from 'jsonwebtoken';
import { z } from 'zod';
import { config } from '../config';
import { query, redis } from '../database/client';
import type { ActorRole, AuthTokenPayload } from '../models/types';
import { httpError } from '../middleware/error';
import { verifyFirebaseIdToken } from './firebase-auth.service';
import { sendOtpSms, sendTwilioVerifyOtp, checkTwilioVerifyOtp } from './sms.service';

const otpMemoryStore = new Map<string, { otp: string; expiresAt: number; attempts: number }>();

// ── Schemas ──────────────────────────────────────────────────────────

export const registerSchema = z.object({
  role: z.enum(['user', 'worker']).default('user'),
  name: z.string().min(2).max(120).optional(),
  phone: z.string().min(8).max(20).optional(),
  email: z.preprocess((val) => (val === '' || val === null || val === undefined ? undefined : val), z.string().email().optional()),
  password: z.string().min(8).optional(),
  category: z.string().max(80).optional(),
  experience: z.number().int().min(0).max(60).optional(),
  skills: z.array(z.string()).optional(),
});

export const loginSchema = z.object({
  role: z.enum(['user', 'worker', 'admin']).default('user'),
  phone: z.string().min(8).max(20).optional(),
  email: z.string().email().optional(),
  password: z.string().optional(),
  deviceId: z.string().max(180).optional()
});

export const verifyOtpSchema = z.object({
  role: z.enum(['user', 'worker']).default('user'),
  phone: z.string().min(8).max(20),
  otp: z.string().length(6),
  deviceId: z.string().max(180).optional()
});

export const requestUploadOtpSchema = z.object({
  phone: z.string().min(8).max(20),
});

export const verifyUploadOtpSchema = z.object({
  phone: z.string().min(8).max(20),
  otp: z.string().length(6),
});

export const firebaseLoginSchema = z.object({
  role: z.enum(['user', 'worker']).default('user'),
  idToken: z.string().min(20).optional(),
  firebaseToken: z.string().min(20).optional(),
  phone: z.string().min(8).max(20).optional(),
  email: z.string().email().optional(),
  name: z.string().min(2).max(120).optional(),
  category: z.string().max(80).optional(),
  experience: z.number().int().min(0).max(60).optional(),
  deviceId: z.string().max(180).optional()
}).refine(data => data.idToken || data.firebaseToken, {
  message: "Either idToken or firebaseToken must be provided"
});

export const checkUserSchema = z.object({
  phone: z.string().min(8).max(20).optional(),
  email: z.string().email().optional(),
}).refine(data => data.phone || data.email, {
  message: "Either phone or email must be provided"
});

export const googleLoginSchema = firebaseLoginSchema;

export const forgotPasswordSchema = z.object({
  email: z.string().email(),
  role: z.enum(['user','worker']),
  phone: z.string().min(8).max(20),
  otp: z.string().regex(/^\d{6}$/).optional(),
  password: z.string().min(12).refine(v => Buffer.byteLength(v) <= 72).optional(),
}).refine(input => Boolean(input.otp) === Boolean(input.password), {
  message: 'Provide the verification code and new password together'
});

type RegisterInput = z.infer<typeof registerSchema>;
type LoginInput = z.infer<typeof loginSchema>;
type VerifyOtpInput = z.infer<typeof verifyOtpSchema>;
type FirebaseLoginInput = z.infer<typeof firebaseLoginSchema>;
type GoogleLoginInput = z.infer<typeof googleLoginSchema>;

// ── OTP helpers ──────────────────────────────────────────────────────

function otpKey(role: string, phone: string) {
  return `otp:${role}:${phone}`;
}

function createOtp() {
  if (config.nodeEnv !== 'production') {
    return '123456';
  }
  return randomInt(100000, 1000000).toString();
}

function requireProductionVerification() {
  if (config.nodeEnv === 'production' && (!config.twilioEnabled || !config.twilioVerifyServiceSid)) {
    throw httpError(503, 'Phone verification unavailable');
  }
}

async function storeOtp(role: string, phone: string, otp: string) {
  const key = otpKey(role, phone);
  otpMemoryStore.set(key, { otp, expiresAt: Date.now() + config.otpTtlSeconds * 1000, attempts: 0 });

  try {
    await redis.set(key, otp, 'EX', config.otpTtlSeconds);
  } catch {
    // Local development can run without Redis.
  }
}

async function readOtp(role: string, phone: string) {
  const key = otpKey(role, phone);

  try {
    const value = await redis.get(key);
    if (value) return value;
  } catch {
    // Fall through to memory store.
  }

  const item = otpMemoryStore.get(key);
  if (!item || item.expiresAt < Date.now()) return null;

  // Check attempt limit
  if (item.attempts >= config.otpMaxAttempts) {
    return null;
  }

  return item.otp;
}

async function incrementOtpAttempts(role: string, phone: string) {
  const key = otpKey(role, phone);
  const item = otpMemoryStore.get(key);
  if (item) {
    item.attempts += 1;
  }
}

async function clearOtp(role: string, phone: string) {
  const key = otpKey(role, phone);
  otpMemoryStore.delete(key);
  try {
    await redis.del(key);
  } catch {
    // Ignore cleanup failure.
  }
}

function signToken(payload: AuthTokenPayload) {
  const options: SignOptions = { expiresIn: config.jwtExpiresIn as SignOptions['expiresIn'] };
  return jwt.sign(payload, config.jwtSecret as Secret, options);
}

// ── Auth flows ──────────────────────────────────────────────────────

export async function checkUser(input: { phone?: string; email?: string }) {
  if (input.phone) {
    const userRes = await query('SELECT id FROM users WHERE phone = $1', [input.phone]);
    if (userRes.rows.length > 0) return { exists: true, role: 'user' };
    
    const workerRes = await query('SELECT id FROM workers WHERE phone = $1', [input.phone]);
    if (workerRes.rows.length > 0) return { exists: true, role: 'worker' };
  }
  
  if (input.email) {
    const userRes = await query('SELECT id FROM users WHERE email = $1', [input.email]);
    if (userRes.rows.length > 0) return { exists: true, role: 'user' };
    
    const workerRes = await query('SELECT id FROM workers WHERE email = $1', [input.email]);
    if (workerRes.rows.length > 0) return { exists: true, role: 'worker' };
  }
  
  return { exists: false };
}

function phoneKey(phone: string) {
  const value = phone.replace(/[ -]/g, '');
  if (!/^(?:[+]91)?[0-9]{10}$/.test(value)) throw httpError(400, 'Enter a valid Indian mobile number');
  return value.slice(-10);
}

async function requestLoginCode(role: string, phone: string) {
  requireProductionVerification();
  if (config.twilioEnabled && config.twilioVerifyServiceSid) {
    const delivery = await sendTwilioVerifyOtp('+91' + phone);
    if (!delivery.delivered) throw httpError(503, 'Phone verification unavailable');
  } else {
    await storeOtp(role, phone, createOtp());
  }
  return { verificationRequired: true };
}

export async function register(input: RegisterInput) {
  if (!input.phone) throw httpError(400, 'Phone is required');
  const phone = phoneKey(input.phone);
  const email = input.email?.toLowerCase() ?? null;
  const hash = input.password ? await bcrypt.hash(input.password, 12) : null;
  const result = input.role === 'worker'
    ? await query('INSERT INTO workers (name, phone, category, experience, email, password_hash) VALUES ($1,$2,$3,$4,$5,$6) ON CONFLICT DO NOTHING RETURNING id',
      [input.name ?? 'Worker', phone, input.category ?? null, input.experience ?? 0, email, hash])
    : await query('INSERT INTO users (name, phone, email, password_hash) VALUES ($1,$2,$3,$4) ON CONFLICT DO NOTHING RETURNING id',
      [input.name ?? null, phone, email, hash]);
  if (!result.rowCount) throw httpError(409, 'Account already exists');
  return requestLoginCode(input.role, phone);
}

export async function login(input: LoginInput) {
  if (input.role === 'admin') {
    if (!input.email || !input.password) {
      throw httpError(400, 'Admin login requires email and password');
    }

    const result = await query<{ id: string; email: string; password_hash: string }>(
      'SELECT id, email, password_hash FROM admin_users WHERE email = $1 AND is_active = TRUE',
      [input.email]
    );
    const admin = result.rows[0];
    if (!admin || !(await bcrypt.compare(input.password, admin.password_hash))) {
      throw httpError(401, 'Invalid admin credentials');
    }

    const token = signToken({ sub: admin.id, role: 'admin', email: admin.email, deviceId: input.deviceId });
    return { token, role: 'admin' };
  }

  if (input.phone && !input.email) return requestLoginCode(input.role, phoneKey(input.phone));
  if (!input.email || !input.password) {
    throw httpError(400, 'Email and password are required');
  }

  const table = input.role === 'worker' ? 'workers' : 'users';
  const result = await query<{ id: string; email: string; password_hash: string; phone: string; name: string }>(
    `SELECT id, email, password_hash, phone, name FROM ${table} WHERE email = $1 AND ${input.role === 'worker' ? 'NOT is_blacklisted' : 'is_active'}`,
    [input.email.toLowerCase()]
  );
  
  const account = result.rows[0];
  if (!account || !account.password_hash || !(await bcrypt.compare(input.password, account.password_hash))) {
    throw httpError(401, 'Invalid email or password');
  }

  const token = signToken({
    sub: account.id,
    role: input.role,
    phone: account.phone,
    email: account.email,
    deviceId: input.deviceId
  });

  return { 
    token, 
    user: {
      id: account.id,
      email: account.email,
      name: account.name,
      phone: account.phone,
      role: input.role
    }
  };
}

export async function verifyOtp(input: VerifyOtpInput) {
  input = {...input, phone:phoneKey(input.phone)};
  requireProductionVerification();
  if (config.twilioEnabled && config.twilioVerifyServiceSid) {
    const result = await checkTwilioVerifyOtp('+91' + input.phone, input.otp);
    if (!result.valid) throw httpError(401, 'Invalid or expired OTP');
  } else {
    const expectedOtp = await readOtp(input.role, input.phone);
    if (!expectedOtp || expectedOtp !== input.otp) {
      await incrementOtpAttempts(input.role, input.phone);
      throw httpError(401, 'Invalid or expired OTP');
    }
  }

  const table = input.role === 'worker' ? 'workers' : 'users';
  const result = await query<{ id: string; phone: string }>(`SELECT id, phone FROM ${table} WHERE phone = $1 AND ${input.role === 'worker' ? 'NOT is_blacklisted' : 'is_active'}`, [
    input.phone
  ]);
  const account = result.rows[0];

  if (!account) {
    throw httpError(404, `${input.role} not found`);
  }

  await clearOtp(input.role, input.phone);

  const token = signToken({
    sub: account.id,
    role: input.role,
    phone: account.phone,
    deviceId: input.deviceId
  });

  return { token, role: input.role, accountId: account.id };
}

// ── Upload OTP (for image upload verification) ──────────────────────

export async function requestUploadOtp(phone: string) {
  requireProductionVerification();
  if (config.twilioEnabled && config.twilioVerifyServiceSid) {
    const delivery = await sendTwilioVerifyOtp(phone);
    if (!delivery.delivered) throw httpError(503, 'Phone verification unavailable');
    return { message: 'Upload verification OTP sent' };
  }

  const otp = createOtp();
  await storeOtp('upload', phone, otp);
  await sendOtpSms(phone, otp);

  return {
    message: 'Upload verification OTP sent',
    devOtp: config.nodeEnv === 'production' ? undefined : otp
  };
}

export async function verifyUploadOtp(phone: string, otp: string) {
  requireProductionVerification();
  if (config.twilioEnabled && config.twilioVerifyServiceSid) {
    const result = await checkTwilioVerifyOtp(phone, otp);
    if (!result.valid) throw httpError(401, 'Invalid or expired upload OTP');
  } else {
    const expectedOtp = await readOtp('upload', phone);
    if (!expectedOtp || expectedOtp !== otp) {
      await incrementOtpAttempts('upload', phone);
      throw httpError(401, 'Invalid or expired upload OTP');
    }
  }

  await clearOtp('upload', phone);

  // Return a one-time upload token valid for 10 minutes
  const uploadToken = jwt.sign(
    { phone, purpose: 'upload', iat: Math.floor(Date.now() / 1000) },
    config.jwtSecret as Secret,
    { expiresIn: '10m' }
  );

  return { verified: true, uploadToken };
}

// ── Firebase login ──────────────────────────────────────────────────

/** Stable 20-char "phone" for DB unique constraint when user signs in with email/Google only. */
function firebaseSyntheticPhone(uid: string): string {
  const compact = uid.replace(/-/g, '');
  return ('f' + compact).slice(0, 20);
}

export async function firebaseLogin(input: FirebaseLoginInput) {
  const tokenToUse = input.firebaseToken || input.idToken;
  if (!tokenToUse) {
    throw httpError(400, 'Firebase token is required');
  }
  const identity = await verifyFirebaseIdToken(tokenToUse);
  const email = identity.emailVerified ? identity.email?.trim().toLowerCase() : undefined;
  if (!email && !identity.phone) throw httpError(403, 'Verify your email or mobile number first');
  const phone = identity.phone ? phoneKey(identity.phone) : firebaseSyntheticPhone(identity.uid);
  const table = input.role === 'worker' ? 'workers' : 'users';
  const enabled = input.role === 'worker' ? 'NOT workers.is_blacklisted' : 'users.is_active';
  const name = identity.name ?? input.name ?? (input.role === 'worker' ? 'Worker' : 'User');
  const result = await query<{ id: string; email: string; name: string }>(
    `INSERT INTO ${table} (name, phone, email, firebase_uid, profile_image)
     VALUES ($1, $2, $3, $4, $5)
     ON CONFLICT (firebase_uid) DO UPDATE SET profile_image = EXCLUDED.profile_image
     WHERE ${enabled}
     RETURNING id, email, name`,
    [name, phone, email ?? null, identity.uid, identity.picture ?? null]
  ).catch(err => {
    if (err.code === '23505') throw httpError(409, 'Account already exists. Use the original sign-in method.');
    throw err;
  });
  const account = result.rows[0];
  if (!account) throw httpError(403, 'Account unavailable');
  const token = signToken({ sub:account.id, role:input.role, email:account.email, firebaseUid:identity.uid });
  return {token, user:{...account, role:input.role}};
}

export async function logout() {
  return { message: 'Logged out. Client should discard access and refresh tokens.' };
}

export async function googleLogin(input: GoogleLoginInput) {
  return firebaseLogin(input);
}

export async function forgotPassword(input: z.infer<typeof forgotPasswordSchema>) {
  const phone = phoneKey(input.phone);
  const role = input.role;
  const table = role === 'worker' ? 'workers' : 'users';
  const active = role === 'worker' ? 'NOT is_blacklisted' : 'is_active';
  const match = `phone = $1 AND email = $2 AND ${active} AND password_hash IS NOT NULL`;
  const args = [phone, input.email.toLowerCase()];
  requireProductionVerification();
  if (!input.otp || !input.password) {
    const found = await query(`SELECT id FROM ${table} WHERE ${match}`, args);
    if (found.rows.length) await requestLoginCode(role, phone);
    return {message: 'If the details match, a code will be sent to your mobile.'};
  }
  const account = await verifyOtp({role, phone, otp: input.otp});
  const hash = await bcrypt.hash(input.password, 12);
  const updated = await query(`UPDATE ${table} SET password_hash = $3 WHERE ${match} AND id = $4 RETURNING id`,
    [...args, hash, account.accountId]);
  if (!updated.rows.length) throw httpError(400, 'Account details do not match');
  return {message: 'Password changed. Sign in with your new password.'};
}

export async function getMe(userId: string, role: string) {
  const statement = role === 'admin'
    ? 'SELECT id, email, name, is_active FROM admin_users WHERE id = $1 AND is_active'
    : role === 'worker'
    ? 'SELECT id, email, name, phone, NOT is_blacklisted AS is_active, profile_image FROM workers WHERE id = $1 AND NOT is_blacklisted'
    : 'SELECT id, email, name, phone, is_active, profile_image FROM users WHERE id = $1 AND is_active';
  const account = (await query(statement, [userId])).rows[0];
  if (!account) throw httpError(404, 'Account unavailable');
  return { user: {...account, role} };
}
