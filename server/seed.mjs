// 自托管首次灌数：通过真实导入路由把两省官方 CSV 灌入本地 PostgreSQL。
// 用法（服务器上）：APP_ORIGIN=https://local.fixture node server/seed.mjs
// 幂等：重复运行 inserted 为 0（确定性主键 + insertIfAbsent）。
// 管理员账号 localadmin 仅用于导入，灌完后由运维改密或删除（见迁移部署说明）。
import { db, handle, pool } from './eduai-api.mjs';
import { seedLocal } from '../dev/seed-local.mjs';

for (const dir of ['db/import/filled/henan', 'db/import/filled/hebei']) {
  console.log(`== ${dir}`);
  await seedLocal(handle, db, dir);
}
for (const table of ['universities', 'admission_scores', 'enrollment_plans', 'majors']) {
  const res = await pool.query(`SELECT count(*)::bigint AS c FROM app.${table}`);
  console.log(`count ${table}: ${res.rows[0].c}`);
}
await pool.end();
