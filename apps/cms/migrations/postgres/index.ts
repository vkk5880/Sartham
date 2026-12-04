import * as migration_20261129_002153_baseline_v1_m1 from './20261129_002153_baseline_v1_m1';
import * as migration_20261129_080437_users_admin_skin from './20261129_080437_users_admin_skin';
import * as migration_20261202_145254_m2c_host from './20261202_145254_m2c_host';
import * as migration_20261202_182009_m3_m4_schemas_and_door1 from './20261202_182009_m3_m4_schemas_and_door1';
import * as migration_20261202_185124_m4_door1_collections from './20261202_185124_m4_door1_collections';
import * as migration_20261203_000001_custom_schemas_singular_label from './20261203_000001_custom_schemas_singular_label';
import * as migration_20261203_100001_v2_ai_settings from './20261203_100001_v2_ai_settings';
import * as migration_20261203_200001_v2_redirects from './20261203_200001_v2_redirects';
import * as migration_20261204_100001_site_settings_admin_visibility from './20261204_100001_site_settings_admin_visibility';
import * as migration_20261204_200001_custom_schemas_localized from './20261204_200001_custom_schemas_localized';
import * as migration_20261205_100001_v2_m8_perf_indexes_and_fts from './20261205_100001_v2_m8_perf_indexes_and_fts';
import * as migration_20261206_100001_mcp_api_keys from './20261206_100001_mcp_api_keys';

export const migrations = [
  {
    up: migration_20261129_002153_baseline_v1_m1.up,
    down: migration_20261129_002153_baseline_v1_m1.down,
    name: '20261129_002153_baseline_v1_m1',
  },
  {
    up: migration_20261129_080437_users_admin_skin.up,
    down: migration_20261129_080437_users_admin_skin.down,
    name: '20261129_080437_users_admin_skin',
  },
  {
    up: migration_20261202_145254_m2c_host.up,
    down: migration_20261202_145254_m2c_host.down,
    name: '20261202_145254_m2c_host',
  },
  {
    up: migration_20261202_182009_m3_m4_schemas_and_door1.up,
    down: migration_20261202_182009_m3_m4_schemas_and_door1.down,
    name: '20261202_182009_m3_m4_schemas_and_door1',
  },
  {
    up: migration_20261202_185124_m4_door1_collections.up,
    down: migration_20261202_185124_m4_door1_collections.down,
    name: '20261202_185124_m4_door1_collections'
  },
  {
    up: migration_20261203_000001_custom_schemas_singular_label.up,
    down: migration_20261203_000001_custom_schemas_singular_label.down,
    name: '20261203_000001_custom_schemas_singular_label',
  },
  {
    up: migration_20261203_100001_v2_ai_settings.up,
    down: migration_20261203_100001_v2_ai_settings.down,
    name: '20261203_100001_v2_ai_settings',
  },
  {
    up: migration_20261203_200001_v2_redirects.up,
    down: migration_20261203_200001_v2_redirects.down,
    name: '20261203_200001_v2_redirects',
  },
  {
    up: migration_20261204_100001_site_settings_admin_visibility.up,
    down: migration_20261204_100001_site_settings_admin_visibility.down,
    name: '20261204_100001_site_settings_admin_visibility',
  },
  {
    up: migration_20261204_200001_custom_schemas_localized.up,
    down: migration_20261204_200001_custom_schemas_localized.down,
    name: '20261204_200001_custom_schemas_localized',
  },
  {
    up: migration_20261205_100001_v2_m8_perf_indexes_and_fts.up,
    down: migration_20261205_100001_v2_m8_perf_indexes_and_fts.down,
    name: '20261205_100001_v2_m8_perf_indexes_and_fts',
  },
  {
    up: migration_20261206_100001_mcp_api_keys.up,
    down: migration_20261206_100001_mcp_api_keys.down,
    name: '20261206_100001_mcp_api_keys',
  },
];
