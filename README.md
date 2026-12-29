# Click2Fix

A customer reports a service issue and a worker can manage the job. The Flutter clients use an Express API backed by PostgreSQL. A separate Python service provides pricing and classification endpoints.

[Authentication](backend/src/services/auth.service.ts) · [Schema](database/schema.sql) · [Integration test](backend/test/postgres-smoke.cjs)

## Run locally

Use Node.js, PostgreSQL, Flutter and Python. Run these checks from the repository root. Set PG_BIN to a folder containing initdb and pg_ctl for the disposable PostgreSQL test. Use your own Firebase configuration and GOOGLE_SERVER_CLIENT_ID for Google sign-in.

```powershell
cd backend
npm ci
npm test
python postgres_smoke.py
cd ..
flutter pub get
flutter test
flutter build web
```

## Evaluation and limits

The PostgreSQL test covers customer and worker registration, login, profile retrieval and password reset with a test code. Twilio Verify, Firebase delivery and payments need separate live validation. The primary Flutter client is in lib.
