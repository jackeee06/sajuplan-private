"""회수 자동 상계 — settlement_recovery_offset 테이블 + settlement_monthly.recovery_offset 컬럼 (멱등).

[2026-12-08 사장님 결정] 중복지급 회수 대상은 따로 청구하지 않고, 매달 실지급액에서 회수 잔액이 0 이 될 때까지
자동 차감(상계)한다. 상담사 수익금(earning_balance)은 건드리지 않고 회수 장부에서만 줄인다.

  settlement_recovery_offset : 어느 정산(settlement_id)에서 어느 회수건(recovery_id)을 얼마 상계했는지
                               UNIQUE(recovery_id, settlement_id) → 같은 정산이 두 번 상계 못 함
  settlement_monthly.recovery_offset : 그 정산에서 상계된 합계(실제 송금액 = final_payout_amount - recovery_offset)
  남은 회수액 = settlement_recovery.amount - SUM(offset.amount)
"""
import os, sys, paramiko
for _s in (sys.stdout, sys.stderr):
    try: _s.reconfigure(encoding='utf-8', errors='replace')
    except Exception: pass

pw = os.environ.get('SSHPASS')
if not pw:
    envf = os.path.join(os.path.dirname(__file__), '..', '.env.local')
    for line in open(envf, encoding='utf-8'):
        if line.startswith('SSHPASS='):
            pw = line.split('=', 1)[1].strip().strip('"\''); break
c = paramiko.SSHClient(); c.set_missing_host_key_policy(paramiko.AutoAddPolicy())
c.connect('104.64.128.103', 22, 'root', pw, allow_agent=False, look_for_keys=False, timeout=20)
_, o, _ = c.exec_command('grep "^DATABASE_URL=" /data/wwwroot/api.sajumoon.co.kr/.env | head -1')
dburl = o.read().decode().strip().split('=', 1)[1].strip("'\"")
psql = '/usr/bin/psql'

ddl = """
CREATE TABLE IF NOT EXISTS settlement_recovery_offset (
  id            serial PRIMARY KEY,
  recovery_id   integer NOT NULL REFERENCES settlement_recovery(id),
  settlement_id bigint  NOT NULL REFERENCES settlement_monthly(id),
  member_id     integer NOT NULL REFERENCES member(id),
  amount        integer NOT NULL CHECK (amount > 0),
  created_at    timestamptz NOT NULL DEFAULT now(),
  UNIQUE (recovery_id, settlement_id)
);
CREATE INDEX IF NOT EXISTS idx_recovery_offset_recovery ON settlement_recovery_offset (recovery_id);
CREATE INDEX IF NOT EXISTS idx_recovery_offset_settlement ON settlement_recovery_offset (settlement_id);
ALTER TABLE settlement_monthly ADD COLUMN IF NOT EXISTS recovery_offset integer NOT NULL DEFAULT 0;
"""


def run(label, sql):
    _, o, e = c.exec_command(f'{psql} "{dburl}" -v ON_ERROR_STOP=1 -c "{sql}"')
    out = o.read().decode(); err = e.read().decode()
    print(f"--- {label} ---"); print(out.strip() or "(ok)")
    if err.strip(): sys.stderr.write(err)


run("DDL", ddl.replace('"', '\\"'))
run("확인", "SELECT column_name, data_type FROM information_schema.columns "
            "WHERE table_name='settlement_recovery_offset' OR (table_name='settlement_monthly' AND column_name='recovery_offset') "
            "ORDER BY table_name, ordinal_position")
c.close()
