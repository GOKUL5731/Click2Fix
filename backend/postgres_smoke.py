"""Create a disposable, password-protected loopback cluster for backend integration."""
import os
from pathlib import Path
import secrets
import socket
import subprocess
import tempfile

ROOT = Path(__file__).resolve().parent
PORTABLE = ROOT.parents[1] / ".checks/postgresql/node_modules/@embedded-postgres/windows-x64/native/bin"
BIN = Path(os.environ.get("PG_BIN", PORTABLE if PORTABLE.is_dir() else "C:/Program Files/PostgreSQL/18/bin"))


def check():
    with tempfile.TemporaryDirectory(prefix="click2fix-pg-") as folder:
        temp = Path(folder)
        data = temp / "pg"
        password = secrets.token_hex(24)
        pwfile = temp / "pw"
        pwfile.write_text(password, encoding="ascii")
        with socket.socket() as sock:
            sock.bind(("127.0.0.1", 0))
            port = sock.getsockname()[1]
        subprocess.run([BIN/"initdb.exe", "-D", data, "-U", "click2fix_fixture",
                        "-A", "scram-sha-256", "--pwfile", pwfile, "-E", "UTF8",
                        "--locale=C"], check=True)
        ctl = [BIN/"pg_ctl.exe", "-D", data, "-w"]
        subprocess.run([*ctl, "-l", temp/"postgres.log", "-o", f"-h 127.0.0.1 -p {port}", "start"], check=True)
        try:
            env = dict(os.environ, NODE_ENV="test", JWT_SECRET=secrets.token_hex(32),
                       UPLOAD_DIR=str(temp/"uploads"), REDIS_URL="redis://127.0.0.1:1",
                       TWILIO_ACCOUNT_SID="", TWILIO_AUTH_TOKEN="", FIREBASE_PROJECT_ID="",
                       DATABASE_URL=f"postgresql://click2fix_fixture:{password}@127.0.0.1:{port}/postgres")
            subprocess.run(["node", "test/postgres-smoke.cjs"], cwd=ROOT, env=env, check=True, timeout=90)
        finally:
            subprocess.run([*ctl, "-m", "fast", "stop"], check=True)


if __name__ == "__main__":
    check()
