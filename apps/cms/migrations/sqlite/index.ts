import * as migration_20261128_224002_baseline_v1_m1 from './20261128_224002_baseline_v1_m1';
import * as migration_20261129_080407_users_admin_skin from './20261129_080407_users_admin_skin';
import * as migration_20261202_145237_m2c_host from './20261202_145237_m2c_host';

export const migrations = [
  {
    up: migration_20261128_224002_baseline_v1_m1.up,
    down: migration_20261128_224002_baseline_v1_m1.down,
    name: '20261128_224002_baseline_v1_m1',
  },
  {
    up: migration_20261129_080407_users_admin_skin.up,
    down: migration_20261129_080407_users_admin_skin.down,
    name: '20261129_080407_users_admin_skin',
  },
  {
    up: migration_20261202_145237_m2c_host.up,
    down: migration_20261202_145237_m2c_host.down,
    name: '20261202_145237_m2c_host'
  },
];
