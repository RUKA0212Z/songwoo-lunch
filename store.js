// 예약, PIN, 알림 구독을 Postgres 에 저장한다. DATABASE_URL 이 없으면 아무것도 하지 않는다(메모리만).
// 상태 전체를 한 줄에 담는다. 바뀐 게 있을 때만 쓴다.
const { Pool } = require('pg');

const url = process.env.DATABASE_URL || '';
const pool = url ? new Pool({ connectionString: url, max: 1, connectionTimeoutMillis: 10000 }) : null;
if (pool) pool.on('error', (e) => console.error('[db]', e.message)); // 쉬던 연결이 끊겨도 서버는 계속 돈다

let last = '';

async function load() {
  await pool.query('CREATE TABLE IF NOT EXISTS app_state (id int PRIMARY KEY, data text NOT NULL, updated_at timestamptz NOT NULL DEFAULT now())');
  const { rows } = await pool.query('SELECT data FROM app_state WHERE id = 1');
  if (!rows.length) return null;
  last = rows[0].data;
  return JSON.parse(last);
}

// getState 가 주는 내용이 바뀌었으면 저장한다
function autoSave(getState, everyMs) {
  let busy = false;
  setInterval(async () => {
    if (busy) return;
    busy = true;
    try {
      const data = JSON.stringify(getState());
      if (data !== last) {
        await pool.query(
          'INSERT INTO app_state (id, data) VALUES (1, $1) ON CONFLICT (id) DO UPDATE SET data = $1, updated_at = now()', [data]);
        last = data;
      }
    } catch (e) { console.error('[db 저장 실패]', e.message); }
    busy = false;
  }, everyMs);
}

module.exports = { enabled: !!pool, load, autoSave };
