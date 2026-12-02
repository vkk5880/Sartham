import * as migration_20261129_002153_baseline_v1_m1 from './20261129_002153_baseline_v1_m1';
import * as migration_20261129_080437_users_admin_skin from './20261129_080437_users_admin_skin';

export const migrations = [
  {
    up: migration_20261129_002153_baseline_v1_m1.up,
    down: migration_20261129_002153_baseline_v1_m1.down,
    name: '20261129_002153_baseline_v1_m1'
  },
  {
    up: migration_20261129_080437_users_admin_skin.up,
    down: migration_20261129_080437_users_admin_skin.down,
    name: '20261129_080437_users_admin_skin'
  },
];
